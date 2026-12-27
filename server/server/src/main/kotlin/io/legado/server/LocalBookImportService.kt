package io.legado.server

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.util.Collections
import java.util.LinkedHashMap
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.withLock

class LocalReplaceConflictException(message: String) : IllegalStateException(message)

/**
 * 本地电子书流式落盘、安全校验、并发串行化、内容寻址原件与异步导入服务。
 *
 * 关键保证：
 * 1. 所有上传先流式落盘到 `local_books/.staging/`，边写边算 SHA-256 与魔数校验，按格式限制单文件体积，
 *    且对单次请求限制文件数量与累计字节预算；请求中断/取消时立即回收已创建临时文件。
 * 2. 落盘原件采用内容寻址命名 `<bookId>-<sha256>.<ext>`：替换时不覆盖、不改名旧文件，先写新版本文件
 *    再提交数据库；数据库事务失败只需删除本次新建文件，旧原件与旧封面毫发无损，并发读也绝不串读版本。
 * 3. 所有写入（同步上传 / 异步导入 / WebDAV 导入 / 重新解析 / 单删 / 批删）通过共享 `localLock` 串行化。
 * 4. 启动清理仅基于数据库已提交记录回收未引用的孤儿原件与 `.staging` 临时文件，绝不按 mtime 误删有效原件。
 */
class LocalBookImportService(
    private val localBooksDirectory: Path,
    private val coverCache: CoverCache,
    private val database: Database,
    private val log: (String) -> Unit = { message -> LoggerFactory.getLogger(LocalBookImportService::class.java).info(message) },
) {
    private val supervisor = SupervisorJob()
    private val scope = CoroutineScope(supervisor + Dispatchers.IO)
    private val jobs = ConcurrentHashMap<String, JobEntry>()
    private val runningJobs = ConcurrentHashMap<String, Job>()
    private val activeStagedFiles = ConcurrentHashMap.newKeySet<Path>()
    private val activeJobCount = AtomicInteger(0)
    private val localLock = ReentrantReadWriteLock(true)
    private val started = AtomicBoolean(false)
    private val stopping = AtomicBoolean(false)
    private val verifiedLocalFiles: MutableMap<Path, VerifiedFileMeta> = Collections.synchronizedMap(
        object : LinkedHashMap<Path, VerifiedFileMeta>(64, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Path, VerifiedFileMeta>?): Boolean =
                size > MAX_VERIFIED_FILE_CACHE
        },
    )

    private data class VerifiedFileMeta(
        val size: Long,
        val mtimeMillis: Long,
        val fileKey: Any?,
        val sha256: String,
    )

    sealed class OpenedFileIntegrity {
        data class Verified(val sha256: String) : OpenedFileIntegrity()
        data class NeedsHash(val size: Long, val mtimeMillis: Long, val fileKey: Any?) : OpenedFileIntegrity()
        object Corrupted : OpenedFileIntegrity()
    }

    private data class JobEntry(
        val createdAt: Long,
        @Volatile var status: LocalBookImportJobStatus,
    )

    data class StagedLocalFile(
        val originalFilename: String,
        val ext: String,
        val tempFile: Path,
        val sizeBytes: Long,
        val sha256: String,
        val headerBytes: ByteArray,
        private val onCleanup: (() -> Unit)? = null,
    ) {
        fun cleanup() {
            try {
                runCatching { Files.deleteIfExists(tempFile) }
            } finally {
                onCleanup?.invoke()
            }
        }
    }

    sealed class StageResult {
        data class Ok(val staged: StagedLocalFile) : StageResult()
        data class Failed(val item: LocalBookImportItem) : StageResult()
    }

    /** 协调所有本地原件写操作（上传/WebDAV/重解析/单删/批删），保证磁盘与 SQLite 一致。 */
    fun <T> withLocalLock(block: () -> T): T = localLock.writeLock().withLock(block)

    /** 本地原件并发读锁：多个下载/漫画读请求并发执行，同时阻止并发替换在打开句柄前删除目标文件。 */
    fun <T> withLocalReadLock(block: () -> T): T = localLock.readLock().withLock(block)

    /**
     * 在读锁内对已打开的 `openedChannel` 做元数据与缓存身份核验：
     * - 校验句柄实际大小与数据库 `expectedSize` 一致；
     * - 仅当缓存的 `(size, mtime, fileKey)` 全部与当前读锁内打开的实例完全匹配时才命中缓存；
     * - 缓存未命中返回 [OpenedFileIntegrity.NeedsHash]，交由锁外直接散列已打开句柄，绝不凭路径元数据认可旧句柄。
     */
    fun lookupVerifiedFileInReadLock(
        file: Path,
        expectedSha256: String?,
        expectedSize: Long?,
        openedChannel: FileChannel,
    ): OpenedFileIntegrity {
        val normalized = file.toAbsolutePath().normalize()
        val actualSize = runCatching { openedChannel.size() }.getOrNull() ?: return OpenedFileIntegrity.Corrupted
        if (actualSize <= 0L) return OpenedFileIntegrity.Corrupted
        if (expectedSize != null && expectedSize > 0L && actualSize != expectedSize) {
            verifiedLocalFiles.remove(normalized)
            return OpenedFileIntegrity.Corrupted
        }
        val attrs = runCatching {
            Files.readAttributes(normalized, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        }.getOrNull() ?: return OpenedFileIntegrity.NeedsHash(actualSize, -1L, null)
        val mtimeMillis = attrs.lastModifiedTime().toMillis()
        val fileKey = attrs.fileKey()
        val cached = verifiedLocalFiles[normalized]
        if (cached != null &&
            cached.size == actualSize &&
            cached.mtimeMillis == mtimeMillis &&
            cached.fileKey != null &&
            cached.fileKey == fileKey
        ) {
            val normExpected = expectedSha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            if (normExpected != null && cached.sha256 != normExpected) {
                verifiedLocalFiles.remove(normalized)
                return OpenedFileIntegrity.Corrupted
            }
            return OpenedFileIntegrity.Verified(cached.sha256)
        }
        return OpenedFileIntegrity.NeedsHash(actualSize, mtimeMillis, fileKey)
    }

    /**
     * 读锁外直接对已打开的 `openedChannel` 散列校验（即使路径已被并发替换或删除也能准确验证当前句柄内容）；
     * 写回缓存前重新进入读锁确认路径仍指向同一个文件实例 `(size, mtime, fileKey)`，杜绝混用新旧文件缓存。
     */
    fun verifyOpenedChannelOutsideLock(
        file: Path,
        openedChannel: FileChannel,
        expectedSha256: String?,
        expectedSize: Long?,
        snapshot: OpenedFileIntegrity.NeedsHash,
    ): String? {
        val actualSize = runCatching { openedChannel.size() }.getOrNull() ?: return null
        if (actualSize <= 0L || actualSize != snapshot.size) return null
        if (expectedSize != null && expectedSize > 0L && actualSize != expectedSize) return null
        val computed = runCatching { computeChannelSha256(openedChannel) }.getOrNull() ?: return null
        val normExpected = expectedSha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        if (normExpected != null && computed != normExpected) {
            return null
        }
        if (snapshot.fileKey != null && snapshot.mtimeMillis >= 0L) {
            val normalized = file.toAbsolutePath().normalize()
            withLocalReadLock {
                val currentAttrs = runCatching {
                    Files.readAttributes(normalized, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
                }.getOrNull()
                if (currentAttrs != null &&
                    currentAttrs.size() == snapshot.size &&
                    currentAttrs.lastModifiedTime().toMillis() == snapshot.mtimeMillis &&
                    currentAttrs.fileKey() == snapshot.fileKey
                ) {
                    verifiedLocalFiles[normalized] = VerifiedFileMeta(
                        snapshot.size,
                        snapshot.mtimeMillis,
                        snapshot.fileKey,
                        computed,
                    )
                }
            }
        }
        return computed
    }

    /**
     * 在读锁内校验磁盘原件完整性（用于漫画归档读取等全程持读锁的路径）：
     * 校验大小与 `(size, mtime, fileKey)` 缓存，首次或元数据变化时重算 SHA-256。
     */
    fun verifyLocalFileIntegrity(
        file: Path,
        expectedSha256: String?,
        expectedSize: Long?,
    ): String? {
        val normalized = file.toAbsolutePath().normalize()
        val attrs = runCatching {
            Files.readAttributes(normalized, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        }.getOrNull() ?: return null
        val actualSize = attrs.size()
        if (actualSize <= 0L) return null
        if (expectedSize != null && expectedSize > 0L && actualSize != expectedSize) {
            verifiedLocalFiles.remove(normalized)
            return null
        }
        val mtimeMillis = attrs.lastModifiedTime().toMillis()
        val fileKey = attrs.fileKey()
        val cached = verifiedLocalFiles[normalized]
        val actualSha = if (cached != null &&
            cached.size == actualSize &&
            cached.mtimeMillis == mtimeMillis &&
            cached.fileKey != null &&
            cached.fileKey == fileKey
        ) {
            cached.sha256
        } else {
            val computed = runCatching { computeFileSha256(normalized) }.getOrNull() ?: return null
            if (fileKey != null) {
                verifiedLocalFiles[normalized] = VerifiedFileMeta(actualSize, mtimeMillis, fileKey, computed)
            }
            computed
        }
        val normExpected = expectedSha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        if (normExpected != null && actualSha != normExpected) {
            verifiedLocalFiles.remove(normalized)
            return null
        }
        return actualSha
    }

    private fun computeChannelSha256(channel: FileChannel): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteBuffer.allocate(64 * 1024)
        var pos = 0L
        while (true) {
            buf.clear()
            val n = channel.read(buf, pos)
            if (n <= 0) break
            buf.flip()
            digest.update(buf)
            pos += n.toLong()
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    /** 统一幂等回收整批暂存结果与任何额外临时路径，并同步注销 `activeStagedFiles`。 */
    fun cleanupStagedResults(
        results: Collection<StageResult>,
        extraTempFiles: Collection<Path> = emptyList(),
    ) {
        for (result in results) {
            if (result is StageResult.Ok) {
                result.staged.cleanup()
            }
        }
        for (path in extraTempFiles) {
            val normalized = path.toAbsolutePath().normalize()
            runCatching { Files.deleteIfExists(normalized) }
            activeStagedFiles.remove(normalized)
        }
    }

    /** 删除指定本地书在 `local_books/` 下的全部原件（调用方应在 `withLocalLock` 内或紧随 DB 删除调用）。 */
    fun deleteLocalBookFiles(bookId: String) {
        if (!LocalBookFormats.isValidBookId(bookId)) return
        val root = localBooksDirectory.toAbsolutePath().normalize()
        if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) return
        runCatching {
            Files.list(root).use { stream ->
                stream.filter { path ->
                    val name = path.fileName.toString()
                    LocalBookFormats.isLocalBookFileForId(name, bookId) &&
                        Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                }.forEach { path ->
                    verifiedLocalFiles.remove(path.toAbsolutePath().normalize())
                    Files.deleteIfExists(path)
                }
            }
        }
    }

    /**
     * 启动维护：先同步清理上次异常退出遗留的 `.staging` 与孤儿文件（在接收任何 HTTP 上传前完成，消除启动竞态），
     * 再后台异步回填历史本地书元数据（锁外算哈希）。
     */
    fun start() {
        if (!started.compareAndSet(false, true)) return
        runCatching { cleanupStagingAndOrphans() }
        scope.launch {
            delay(3_000L)
            runCatching { backfillLegacyLocalMetadata() }
        }
    }

    /** 优雅关闭：停止接收新任务，取消并等待在飞任务收尾，仅清理无归属的 `.staging/` 孤儿文件。 */
    fun stop() {
        stopping.set(true)
        runningJobs.values.forEach { it.cancel() }
        runBlocking {
            withTimeoutOrNull(5_000L) {
                runningJobs.values.forEach { job -> runCatching { job.join() } }
            }
        }
        scope.cancel()
        runCatching {
            withLocalLock { cleanupUnownedStagingFiles() }
        }
    }

    private fun cleanupUnownedStagingFiles() {
        val stagingDir = localBooksDirectory.resolve(".staging")
        if (!Files.isDirectory(stagingDir, LinkOption.NOFOLLOW_LINKS)) return
        runCatching {
            Files.list(stagingDir).use { stream ->
                stream.forEach { file ->
                    val normalized = file.toAbsolutePath().normalize()
                    if (normalized !in activeStagedFiles && Files.isRegularFile(normalized, LinkOption.NOFOLLOW_LINKS)) {
                        runCatching { Files.deleteIfExists(normalized) }
                    }
                }
            }
        }
    }

    private fun cleanupStagingAndOrphans() {
        withLocalLock {
            cleanupUnownedStagingFiles()
            val root = localBooksDirectory.toAbsolutePath().normalize()
            if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) return@withLocalLock
            val liveLocalBooks = database.listBookshelf()
                .filter { it.sourceId == LocalBookParser.LOC_BOOK_SOURCE_ID && it.bookUrl.startsWith("local://") }
            val liveById = liveLocalBooks.mapNotNull { item ->
                LocalBookFormats.extractBookId(item.bookUrl)?.let { it to item }
            }.toMap()
            runCatching {
                Files.list(root).use { stream ->
                    stream.forEach { path ->
                        if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) return@forEach
                        val name = path.fileName.toString()
                        // 历史异常遗留的 .tmp 文件可直接清理；绝不删除仍在 book_shelf 中被引用的文件
                        if (name.endsWith(".tmp")) {
                            runCatching { Files.deleteIfExists(path) }
                            return@forEach
                        }
                        // 对内容寻址文件 <bookId>-<64hex>.<ext>：若对应 bookId 已不在书架、或已提交另一个 SHA，则安全回收
                        val match = VERSIONED_FILENAME_REGEX.matchEntire(name) ?: return@forEach
                        val bookId = match.groupValues[1]
                        val fileSha = match.groupValues[2].lowercase()
                        val committed = liveById[bookId]
                        if (committed == null || (committed.localFileSha256 != null && committed.localFileSha256.lowercase() != fileSha)) {
                            runCatching { Files.deleteIfExists(path) }
                        }
                    }
                }
            }
        }
    }

    private fun backfillLegacyLocalMetadata() {
        val candidates = database.listBookshelf().filter { item ->
            item.sourceId == LocalBookParser.LOC_BOOK_SOURCE_ID &&
                item.bookUrl.startsWith("local://") &&
                (item.localFileSha256.isNullOrBlank() || item.localFileExt.isNullOrBlank() || item.localDeliveryMode.isNullOrBlank())
        }
        if (candidates.isEmpty()) return
        var updated = 0
        for (item in candidates) {
            if (stopping.get()) break
            val bookId = LocalBookFormats.extractBookId(item.bookUrl) ?: continue
            val file = LocalBookFormats.findLocalBookFile(localBooksDirectory, bookId, item.localFileExt, item.localFileSha256) ?: continue
            val ext = LocalBookFormats.normalizeExtension(item.localFileExt ?: file.fileName.toString()) ?: continue
            // 哈希计算在 DB 写锁之外执行，避免阻塞书架写操作
            val fileSize = runCatching { Files.size(file) }.getOrNull() ?: continue
            val sha = runCatching { computeFileSha256(file) }.getOrNull() ?: continue
            val ok = withLocalLock {
                val currentFile = LocalBookFormats.findLocalBookFile(localBooksDirectory, bookId, ext, item.localFileSha256)
                if (currentFile == null || runCatching { Files.size(currentFile) }.getOrNull() != fileSize) {
                    false
                } else {
                    database.backfillLocalFileMetadata(bookId, sha, ext, fileSize)
                }
            }
            if (ok) updated++
        }
        if (updated > 0) {
            log("backfilled local book metadata for $updated legacy local book(s)")
        }
    }

    /**
     * 将输入流边校验边写入临时文件，返回 SHA-256、真实大小与头部魔数字节。
     * `onTempFileCreated` 在创建临时文件后立即回调，确保协程在任意边界取消时都能回收临时文件。
     */
    fun stageStream(
        originalFilename: String,
        input: InputStream,
        remainingBatchBytes: Long = MAX_BATCH_STAGING_BYTES,
        onTempFileCreated: ((Path) -> Unit)? = null,
    ): StageResult {
        val basename = originalFilename.replace('\\', '/').substringAfterLast('/').ifBlank { "book.txt" }
        val ext = LocalBookFormats.normalizeExtension(basename)
            ?: return StageResult.Failed(
                LocalBookImportItem(
                    filename = basename,
                    success = false,
                    status = "failed",
                    error = "不支持的格式（仅支持 ${LocalBookFormats.SUPPORTED_FORMATS_LABEL}）：$basename",
                ),
            )
        val maxBytes = LocalBookFormats.maxBytesFor(ext).coerceAtMost(remainingBatchBytes.coerceAtLeast(0L))
        if (maxBytes <= 0L) {
            return StageResult.Failed(
                LocalBookImportItem(
                    filename = basename,
                    success = false,
                    status = "failed",
                    fileExt = ext,
                    error = "本次批量上传总大小超过 ${MAX_BATCH_STAGING_BYTES / 1024 / 1024} MiB 限制",
                ),
            )
        }
        val stagingDir = localBooksDirectory.resolve(".staging")
        Files.createDirectories(stagingDir)
        val tempFile = Files.createTempFile(stagingDir, "upload-", ".$ext.tmp")
        val normalizedTemp = tempFile.toAbsolutePath().normalize()
        activeStagedFiles.add(normalizedTemp)
        onTempFileCreated?.invoke(tempFile)
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            val headerBuf = ByteArray(4096)
            var headerLen = 0
            var totalBytes = 0L
            val buf = ByteArray(64 * 1024)

            Files.newOutputStream(tempFile).use { out ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    totalBytes += read
                    if (totalBytes > maxBytes) {
                        val formatLimit = LocalBookFormats.maxBytesFor(ext)
                        if (totalBytes > formatLimit) {
                            error("文件超过 ${formatLimit / 1024 / 1024} MiB 上限（${ext.uppercase()}）")
                        } else {
                            error("本次批量上传总大小超过 ${MAX_BATCH_STAGING_BYTES / 1024 / 1024} MiB 限制")
                        }
                    }
                    out.write(buf, 0, read)
                    digest.update(buf, 0, read)
                    if (headerLen < headerBuf.size) {
                        val copyLen = read.coerceAtMost(headerBuf.size - headerLen)
                        System.arraycopy(buf, 0, headerBuf, headerLen, copyLen)
                        headerLen += copyLen
                    }
                }
            }

            if (totalBytes == 0L) {
                Files.deleteIfExists(tempFile)
                activeStagedFiles.remove(normalizedTemp)
                return StageResult.Failed(
                    LocalBookImportItem(
                        filename = basename,
                        success = false,
                        status = "failed",
                        fileExt = ext,
                        fileSize = 0L,
                        error = "文件内容为空",
                    ),
                )
            }

            val actualHeader = headerBuf.copyOf(headerLen)
            val magicError = LocalBookFormats.validateMagicBytes(ext, actualHeader, totalBytes)
            if (magicError != null) {
                Files.deleteIfExists(tempFile)
                activeStagedFiles.remove(normalizedTemp)
                return StageResult.Failed(
                    LocalBookImportItem(
                        filename = basename,
                        success = false,
                        status = "failed",
                        fileExt = ext,
                        fileSize = totalBytes,
                        error = magicError,
                    ),
                )
            }

            val sha256 = digest.digest().joinToString("") { "%02x".format(it) }
            StageResult.Ok(
                StagedLocalFile(
                    originalFilename = basename,
                    ext = ext,
                    tempFile = tempFile,
                    sizeBytes = totalBytes,
                    sha256 = sha256,
                    headerBytes = actualHeader,
                    onCleanup = { activeStagedFiles.remove(normalizedTemp) },
                ),
            )
        } catch (error: Exception) {
            runCatching { Files.deleteIfExists(tempFile) }
            activeStagedFiles.remove(normalizedTemp)
            StageResult.Failed(
                LocalBookImportItem(
                    filename = basename,
                    success = false,
                    status = "failed",
                    fileExt = ext,
                    error = error.message ?: "上传接收失败",
                ),
            )
        } catch (t: Throwable) {
            runCatching { Files.deleteIfExists(tempFile) }
            activeStagedFiles.remove(normalizedTemp)
            throw t
        }
    }

    /**
     * 对磁盘上已有文件（如 WebDAV 目录）执行相同的流式 staging 与校验。
     */
    fun stageExistingFile(filename: String, sourcePath: Path): StageResult {
        return try {
            Files.newInputStream(sourcePath).use { input ->
                stageStream(filename, input)
            }
        } catch (error: Exception) {
            StageResult.Failed(
                LocalBookImportItem(
                    filename = filename,
                    success = false,
                    status = "failed",
                    error = error.message ?: "读取文件失败",
                ),
            )
        }
    }

    /**
     * 导入单个已落盘校验的临时文件：
     * 1. 严格校验 `replaceBookUrl`（只允许 `replace` + 单文件），
     * 2. 在锁外完成耗时解析，
     * 3. 在 `localLock` 内判定去重/目标、按内容哈希落盘新封面（不覆盖旧封面路径）与内容寻址原件 `<bookId>-<sha256>.<ext>`，
     * 4. 提交 SQLite 事务（显式替换要求行存在，防止复活已删除的书）；失败仅删新建文件、绝不动旧文件，
     * 5. 仅在 DB 提交成功后归位新封面并清理该书旧版本原件。
     */
    fun importStagedFile(
        staged: StagedLocalFile,
        requestedDeliveryMode: String? = null,
        duplicateAction: String = LocalBookFormats.DUPLICATE_SKIP,
        replaceBookUrl: String? = null,
        isSingleFileBatch: Boolean = true,
        checkCancelled: () -> Unit = {},
        expectedReplaceSha256: String? = null,
    ): LocalBookImportItem {
        val action = LocalBookFormats.normalizeDuplicateAction(duplicateAction)
        val deliveryMode = LocalBookFormats.resolveDeliveryMode(staged.ext, requestedDeliveryMode)
        val cleanReplaceUrl = replaceBookUrl?.trim()?.takeIf { it.isNotEmpty() }
        val cleanExpectedReplaceSha = expectedReplaceSha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

        return try {
            checkCancelled()
            if (stopping.get()) throw CancellationException("服务正在关闭")
            if (cleanReplaceUrl != null) {
                if (action != LocalBookFormats.DUPLICATE_REPLACE) {
                    return failedItem(staged, deliveryMode, "指定替换目标时必须使用 duplicateAction=replace")
                }
                if (!isSingleFileBatch) {
                    return failedItem(staged, deliveryMode, "批量导入不允许指定单个替换目标，请逐个替换")
                }
                if (LocalBookFormats.extractBookId(cleanReplaceUrl) == null) {
                    return failedItem(staged, deliveryMode, "无效的替换目标书籍标识")
                }
            }

            if (cleanReplaceUrl == null && action == LocalBookFormats.DUPLICATE_SKIP) {
                val quickDup = database.findLocalBookBySha256(staged.sha256)
                if (quickDup != null) {
                    return duplicateItem(staged, quickDup, deliveryMode)
                }
            }

            val parsed = LocalBookParser.parseFile(staged.originalFilename, staged.tempFile)
            checkCancelled()
            if (stopping.get()) throw CancellationException("服务正在关闭")

            withLocalLock {
                checkCancelled()
                if (stopping.get()) throw CancellationException("服务正在关闭")
                val replaceTarget: BookshelfItem? = when {
                    cleanReplaceUrl != null -> {
                        val target = database.getBookshelf(LocalBookParser.LOC_BOOK_SOURCE_ID, cleanReplaceUrl)
                            ?: return@withLocalLock failedItem(staged, deliveryMode, "目标本地书籍不存在或已被删除，无法替换")
                        if (cleanExpectedReplaceSha != null) {
                            val currentSha = target.localFileSha256?.trim()?.lowercase()
                            if (currentSha == null || currentSha != cleanExpectedReplaceSha) {
                                throw LocalReplaceConflictException("目标书籍已被其他操作更新，请刷新书架后再确认替换")
                            }
                        }
                        target
                    }
                    action == LocalBookFormats.DUPLICATE_SKIP -> {
                        val dup = database.findLocalBookBySha256(staged.sha256)
                        if (dup != null) return@withLocalLock duplicateItem(staged, dup, deliveryMode)
                        null
                    }
                    action == LocalBookFormats.DUPLICATE_REPLACE -> {
                        database.findLocalBookBySha256(staged.sha256)
                    }
                    else -> null
                }

                val replacing = replaceTarget != null
                val bookId = replaceTarget?.let { LocalBookFormats.extractBookId(it.bookUrl) }
                    ?: UUID.randomUUID().toString().replace("-", "")

                // 替换且目标已有封面时严格保留用户现有封面（含手动上传封面），避免被自动生成的 SVG 或新书封面覆盖并删除
                val preserveExistingCover = replacing && !replaceTarget?.coverKey.isNullOrBlank()
                val savedCover = if (preserveExistingCover) null else saveCoverByContentHash(parsed)

                // 内容寻址目标路径：<bookId>-<sha256>.<ext>，不覆盖旧版本文件；
                // 若同 SHA 目标已存在但长度或哈希异常（磁盘截断/损坏），使用本次已校验的暂存文件原子修复。
                Files.createDirectories(localBooksDirectory)
                val targetName = LocalBookFormats.localBookFilename(bookId, staged.ext, staged.sha256)
                val targetPath = localBooksDirectory.resolve(targetName)
                val existedBefore = Files.isRegularFile(targetPath, LinkOption.NOFOLLOW_LINKS)
                val existingValid = existedBefore && runCatching {
                    Files.size(targetPath) == staged.sizeBytes && computeFileSha256(targetPath) == staged.sha256
                }.getOrDefault(false)
                var createdNewTarget = false

                try {
                    if (!existingValid) {
                        moveAtomicallyOrReplace(staged.tempFile, targetPath)
                        createdNewTarget = !existedBefore
                    }
                    runCatching {
                        val normTarget = targetPath.toAbsolutePath().normalize()
                        val attrs = Files.readAttributes(normTarget, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
                        if (attrs.fileKey() != null && attrs.size() == staged.sizeBytes) {
                            verifiedLocalFiles[normTarget] = VerifiedFileMeta(
                                staged.sizeBytes,
                                attrs.lastModifiedTime().toMillis(),
                                attrs.fileKey(),
                                staged.sha256,
                            )
                        }
                    }

                    val item = database.importLocalBook(
                        bookId = bookId,
                        parsed = parsed,
                        coverKey = savedCover?.first,
                        fileSha256 = staged.sha256,
                        fileExt = staged.ext,
                        fileSize = staged.sizeBytes,
                        deliveryMode = deliveryMode,
                        preserveUserMetadata = replacing,
                        coverContentType = savedCover?.second,
                        requireExisting = cleanReplaceUrl != null,
                    )

                    // DB 提交成功后：清理不再被引用的旧封面，再归位新封面，并清理同书旧版本原件（不同 SHA 或旧命名 <bookId>.<ext>）
                    val previousCoverKey = replaceTarget?.coverKey?.takeIf { it.isNotBlank() }
                    if (previousCoverKey != null && previousCoverKey != item.coverKey) {
                        runCatching {
                            if (database.coverOwners(previousCoverKey).isEmpty()) {
                                coverCache.delete(previousCoverKey)
                            }
                        }
                    }
                    if (savedCover != null) {
                        runCatching {
                            coverCache.adopt(
                                savedCover.first,
                                CoverBookRef(item.name, LocalBookParser.LOC_BOOK_SOURCE_ID, item.bookUrl),
                            )
                        }
                    }
                    if (replacing) {
                        runCatching {
                            Files.list(localBooksDirectory).use { stream ->
                                stream.filter { path ->
                                    val name = path.fileName.toString()
                                    Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) &&
                                        LocalBookFormats.isLocalBookFileForId(name, bookId) &&
                                        name != targetName
                                }.forEach { path ->
                    verifiedLocalFiles.remove(path.toAbsolutePath().normalize())
                    Files.deleteIfExists(path)
                }
                            }
                        }
                    }

                    LocalBookImportItem(
                        filename = staged.originalFilename,
                        success = true,
                        status = if (replacing) "replaced" else "imported",
                        bookUrl = item.bookUrl,
                        name = item.name,
                        author = item.author,
                        totalChapters = item.totalChapters,
                        sha256 = staged.sha256,
                        fileExt = staged.ext,
                        fileSize = staged.sizeBytes,
                        deliveryMode = item.localDeliveryMode ?: deliveryMode,
                    )
                } catch (commitError: Throwable) {
                    if (createdNewTarget) {
                        runCatching { Files.deleteIfExists(targetPath) }
                    }
                    throw commitError
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (conflict: LocalReplaceConflictException) {
            throw conflict
        } catch (error: Exception) {
            failedItem(staged, deliveryMode, error.message ?: "解析失败")
        } finally {
            staged.cleanup()
        }
    }

    /** 以内容哈希保存封面（不传 CoverBookRef 以免提交前覆盖旧书封面文件），返回 `(key, actualDetectedMime)`。 */
    private fun saveCoverByContentHash(parsed: ParsedBook): Pair<String, String>? {
        val rawBytes = parsed.coverBytes?.takeIf { it.isNotEmpty() }
        if (rawBytes != null) {
            val mime = parsed.coverContentType?.takeIf { it.isNotBlank() }
                ?: LocalBookExtendedParsers.detectImageMime(rawBytes)
                ?: "image/jpeg"
            val saved = runCatching {
                coverCache.saveCoverBytesWithType(rawBytes, mime, book = null)
            }.getOrNull()
            if (saved != null) return saved
        }
        val fallbackSvg = LocalBookParser.generateSvgCover(parsed.title, parsed.author)
            .toByteArray(StandardCharsets.UTF_8)
        return runCatching {
            coverCache.saveCoverBytesWithType(fallbackSvg, "image/svg+xml", book = null)
        }.getOrNull()
    }

    private fun moveAtomicallyOrReplace(source: Path, target: Path) {
        try {
            Files.move(source, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (_: Exception) {
            Files.move(source, target, StandardCopyOption.REPLACE_EXISTING)
        }
    }

    private fun duplicateItem(staged: StagedLocalFile, existing: BookshelfItem, deliveryMode: String): LocalBookImportItem =
        LocalBookImportItem(
            filename = staged.originalFilename,
            success = false,
            status = "duplicate",
            bookUrl = existing.bookUrl,
            name = existing.name,
            author = existing.author,
            totalChapters = existing.totalChapters,
            sha256 = staged.sha256,
            fileExt = staged.ext,
            fileSize = staged.sizeBytes,
            deliveryMode = existing.localDeliveryMode ?: deliveryMode,
            existingBookUrl = existing.bookUrl,
            existingName = existing.name,
            existingSha256 = existing.localFileSha256 ?: staged.sha256,
            error = "书架中已存在相同文件：《${existing.name}》",
        )

    private fun failedItem(staged: StagedLocalFile, deliveryMode: String, message: String): LocalBookImportItem =
        LocalBookImportItem(
            filename = staged.originalFilename,
            success = false,
            status = "failed",
            sha256 = staged.sha256,
            fileExt = staged.ext,
            fileSize = staged.sizeBytes,
            deliveryMode = deliveryMode,
            error = message,
        )

    private fun tryAcquireJobPermit(): Boolean {
        while (true) {
            if (stopping.get()) return false
            val current = activeJobCount.get()
            if (current >= MAX_ACTIVE_JOBS) return false
            if (activeJobCount.compareAndSet(current, current + 1)) return true
        }
    }

    /**
     * 提交异步解析任务：使用原子 CAS 许可限制活动任务数，支持取消检查与优雅关闭。
     */
    fun startAsyncJob(
        stagedItems: List<StageResult>,
        requestedDeliveryMode: String? = null,
        duplicateAction: String = LocalBookFormats.DUPLICATE_SKIP,
        replaceBookUrl: String? = null,
        expectedReplaceSha256: String? = null,
    ): LocalBookImportJobStatus? {
        pruneOldJobs()
        if (stopping.get()) {
            cleanupStagedResults(stagedItems)
            return null
        }
        val jobId = "import_" + UUID.randomUUID().toString().replace("-", "").take(16)
        if (stagedItems.isEmpty()) {
            val done = LocalBookImportJobStatus(jobId = jobId, state = "completed", total = 0)
            jobs[jobId] = JobEntry(System.currentTimeMillis(), done)
            return done
        }
        if (!tryAcquireJobPermit()) {
            cleanupStagedResults(stagedItems)
            return null
        }

        val initial = LocalBookImportJobStatus(
            jobId = jobId,
            state = "queued",
            total = stagedItems.size,
        )
        val entry = JobEntry(System.currentTimeMillis(), initial)
        jobs[jobId] = entry

        val isSingleFile = stagedItems.size == 1
        // 延迟启动：先登记 runningJobs 与完成钩子再 start()，消除快速完成或启动前取消时的竞态与许可泄漏
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val results = mutableListOf<LocalBookImportItem>()
            var imported = 0
            var duplicated = 0
            var replaced = 0
            var failed = 0
            entry.status = entry.status.copy(state = "processing")
            try {
                for (stageResult in stagedItems) {
                    ensureActive()
                    if (stopping.get()) throw CancellationException("服务正在关闭")
                    val item = when (stageResult) {
                        is StageResult.Failed -> stageResult.item
                        is StageResult.Ok -> try {
                            importStagedFile(
                                staged = stageResult.staged,
                                requestedDeliveryMode = requestedDeliveryMode,
                                duplicateAction = duplicateAction,
                                replaceBookUrl = replaceBookUrl,
                                isSingleFileBatch = isSingleFile,
                                checkCancelled = { ensureActive() },
                                expectedReplaceSha256 = expectedReplaceSha256,
                            )
                        } catch (conflict: LocalReplaceConflictException) {
                            failedItem(
                                stageResult.staged,
                                LocalBookFormats.resolveDeliveryMode(stageResult.staged.ext, requestedDeliveryMode),
                                conflict.message ?: "目标书籍版本已变更，请刷新后重试",
                            )
                        }
                    }
                    results.add(item)
                    when (item.status) {
                        "imported" -> imported++
                        "replaced" -> replaced++
                        "duplicate" -> duplicated++
                        else -> failed++
                    }
                    entry.status = LocalBookImportJobStatus(
                        jobId = jobId,
                        state = "processing",
                        total = stagedItems.size,
                        processed = results.size,
                        imported = imported,
                        duplicated = duplicated,
                        replaced = replaced,
                        failed = failed,
                        results = results.toList(),
                    )
                }
                entry.status = LocalBookImportJobStatus(
                    jobId = jobId,
                    state = "completed",
                    total = stagedItems.size,
                    processed = results.size,
                    imported = imported,
                    duplicated = duplicated,
                    replaced = replaced,
                    failed = failed,
                    results = results.toList(),
                )
            } catch (error: CancellationException) {
                entry.status = entry.status.copy(state = "failed", error = "任务已取消")
                throw error
            } catch (error: Exception) {
                entry.status = entry.status.copy(
                    state = "failed",
                    error = error.message ?: "后台导入任务异常",
                )
            }
        }
        runningJobs[jobId] = job
        job.invokeOnCompletion { cause ->
            if (cause != null && entry.status.state != "completed" && entry.status.state != "failed") {
                val errorMessage = if (cause is CancellationException) {
                    "任务已取消"
                } else {
                    cause.message?.takeIf { it.isNotBlank() }
                        ?: "后台导入任务异常终止（${cause.javaClass.simpleName}）"
                }
                entry.status = entry.status.copy(state = "failed", error = errorMessage)
            }
            stagedItems.forEach { if (it is StageResult.Ok) it.staged.cleanup() }
            runningJobs.remove(jobId, job)
            activeJobCount.decrementAndGet()
        }
        job.start()
        return initial
    }

    fun jobStatus(jobId: String): LocalBookImportJobStatus? {
        pruneOldJobs()
        return jobs[jobId]?.status
    }

    private fun pruneOldJobs() {
        val cutoff = System.currentTimeMillis() - 60L * 60 * 1000 // 1 小时
        jobs.entries.removeIf { (_, entry) ->
            entry.createdAt < cutoff && (entry.status.state == "completed" || entry.status.state == "failed")
        }
        if (jobs.size > MAX_RETAINED_JOBS) {
            jobs.entries
                .filter { it.value.status.state == "completed" || it.value.status.state == "failed" }
                .sortedBy { it.value.createdAt }
                .take(jobs.size - MAX_RETAINED_JOBS)
                .forEach { jobs.remove(it.key) }
        }
    }

    companion object {
        const val MAX_FILES_PER_REQUEST = 50
        const val MAX_BATCH_STAGING_BYTES = 512L * 1024 * 1024 // 单次请求累计暂存上限 512 MiB
        const val MAX_ACTIVE_JOBS = 16
        const val MAX_RETAINED_JOBS = 64
        private const val MAX_VERIFIED_FILE_CACHE = 256

        private val VERSIONED_FILENAME_REGEX = Regex("^([A-Za-z0-9_-]{1,64})-([0-9a-f]{64})\\.[a-z0-9]{1,8}$")

        fun computeFileSha256(path: Path): String = LocalBookFormats.computeFileSha256(path)

        fun summarize(results: List<LocalBookImportItem>): LocalBookImportResponse {
            val imported = results.count { it.status == "imported" }
            val replaced = results.count { it.status == "replaced" }
            val duplicated = results.count { it.status == "duplicate" }
            val failed = results.count { it.status == "failed" }
            return LocalBookImportResponse(
                total = results.size,
                imported = imported + replaced,
                failed = failed,
                results = results,
                duplicated = duplicated,
                replaced = replaced,
            )
        }
    }
}
