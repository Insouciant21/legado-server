package io.legado.server

import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode
import org.jsoup.parser.Parser
import org.jsoup.select.NodeTraversor
import org.jsoup.select.NodeVisitor
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.IdentityHashMap
import java.util.LinkedHashMap
import java.util.UUID
import java.util.concurrent.Semaphore
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipInputStream

data class ParsedBook(
    val title: String,
    val author: String? = null,
    val intro: String? = null,
    val coverBytes: ByteArray? = null,
    val coverContentType: String? = null,
    val chapters: List<ParsedChapter>,
    val pageCount: Int? = null,
)

data class ParsedChapter(
    val title: String,
    val content: String,
)

object LocalBookParser {

    const val LOC_BOOK_SOURCE_ID = "loc_book"

    // 中文小说章节识别核心正则
    private val CHAPTER_TITLE_REGEX = Regex(
        """^(?:第[0-9一二三四五六七八九十百千万零两]+[章回节卷集幕计篇部]|Chapter\s+[0-9]+|引子|序言|序章|楔子|尾声|后记|番外|终章)(?:[^\r\n]{0,40})$""",
        RegexOption.IGNORE_CASE
    )

    fun parse(filename: String, bytes: ByteArray): ParsedBook {
        val ext = LocalBookFormats.normalizeExtension(filename)
        return when (ext) {
            "epub" -> parseEpub(filename, bytes)
            "txt" -> parseTxt(filename, bytes)
            "mobi", "azw", "azw3", "umd", "pdf", "cbz", "cbr" -> {
                val temp = Files.createTempFile("legado-parse-", ".$ext")
                try {
                    Files.write(temp, bytes)
                    parseFile(filename, temp)
                } finally {
                    Files.deleteIfExists(temp)
                }
            }
            else -> {
                // 自动探测是否为 zip/epub 结构
                if (bytes.size >= 4 && bytes[0] == 0x50.toByte() && bytes[1] == 0x4B.toByte()) {
                    runCatching { parseEpub(filename, bytes) }.getOrElse { parseTxt(filename, bytes) }
                } else {
                    parseTxt(filename, bytes)
                }
            }
        }
    }

    /** 限制高内存电子书解析并发（独立于 16 路异步任务队列），防止多本大 EPUB/MOBI/UMD 同时展开打爆堆内存。 */
    private val heavyParseSemaphore = Semaphore(4, true)
    private const val MAX_EPUB_CACHE_RESIDENT_BYTES = 16L * 1024 * 1024

    /**
     * 基于磁盘文件的解析入口：大文件（EPUB/MOBI/AZW3/PDF/CBZ/CBR）无需整文件读入内存。
     */
    fun parseFile(filename: String, file: Path): ParsedBook {
        val ext = LocalBookFormats.normalizeExtension(filename)
            ?: LocalBookFormats.normalizeExtension(file.fileName.toString())
            ?: throw IllegalArgumentException("不支持的格式（仅支持 ${LocalBookFormats.SUPPORTED_FORMATS_LABEL}）：$filename")
        heavyParseSemaphore.acquire()
        return try {
            when (ext) {
                "epub" -> parseEpubFile(filename, file)
                "txt" -> {
                    val size = Files.size(file)
                    require(size <= LocalBookFormats.MAX_TEXT_BYTES) {
                        "TXT 文件超过 ${LocalBookFormats.MAX_TEXT_BYTES / 1024 / 1024} MiB 上限"
                    }
                    parseTxt(filename, Files.readAllBytes(file))
                }
                "mobi", "azw", "azw3" -> LocalBookExtendedParsers.parseMobi(filename, file)
                "umd" -> LocalBookExtendedParsers.parseUmd(filename, file)
                "pdf" -> LocalBookExtendedParsers.parsePdf(filename, file)
                "cbz", "cbr" -> LocalBookExtendedParsers.parseComicArchive(filename, file, ext)
                else -> throw IllegalArgumentException("不支持的格式（仅支持 ${LocalBookFormats.SUPPORTED_FORMATS_LABEL}）：$filename")
            }
        } finally {
            heavyParseSemaphore.release()
        }
    }

    /**
     * 是否为受支持的本地书格式（委托给 [LocalBookFormats]）。
     */
    fun isSupported(filename: String): Boolean = LocalBookFormats.isSupported(filename)

    /** 支持格式的提示文案，供前端与服务端共用同一份描述。 */
    const val SUPPORTED_FORMATS = LocalBookFormats.SUPPORTED_FORMATS_LABEL

    /**
     * TXT 文本自动探测编码与分章
     */
    fun parseTxt(filename: String, bytes: ByteArray): ParsedBook {
        val (detectedTitle, detectedAuthor) = extractTitleAndAuthorFromFilename(filename)
        val text = decodeText(bytes)

        val lines = text.lines()
        val chapters = mutableListOf<ParsedChapter>()

        var currentTitle: String? = null
        val currentContent = StringBuilder()

        for (line in lines) {
            val trimmed = line.trim()
            if (trimmed.isNotEmpty() && CHAPTER_TITLE_REGEX.matches(trimmed)) {
                if (currentTitle != null) {
                    chapters.add(ParsedChapter(currentTitle, currentContent.toString().trim()))
                    currentContent.clear()
                } else if (currentContent.isNotBlank()) {
                    // 第一章之前的内容作为前言/引子
                    chapters.add(ParsedChapter("前言", currentContent.toString().trim()))
                    currentContent.clear()
                }
                currentTitle = trimmed
            } else {
                if (currentContent.isNotEmpty()) {
                    currentContent.append("\n")
                }
                currentContent.append(line)
            }
        }

        if (currentTitle != null) {
            chapters.add(ParsedChapter(currentTitle, currentContent.toString().trim()))
        } else if (currentContent.isNotBlank()) {
            val remaining = currentContent.toString().trim()
            if (chapters.isEmpty()) {
                // 全书无章节匹配，按字数智能分页切分
                chapters.addAll(paginateText(remaining))
            } else {
                chapters.add(ParsedChapter("尾声", remaining))
            }
        }

        val finalChapters = if (chapters.isEmpty()) {
            listOf(ParsedChapter("正文", text.trim()))
        } else chapters

        val coverSvg = generateSvgCover(detectedTitle, detectedAuthor)

        return ParsedBook(
            title = detectedTitle,
            author = detectedAuthor,
            intro = if (finalChapters.firstOrNull()?.title == "前言") finalChapters.first().content.take(300) else null,
            coverBytes = coverSvg.toByteArray(StandardCharsets.UTF_8),
            coverContentType = "image/svg+xml",
            chapters = finalChapters,
        )
    }

    /**
     * 基于随机访问 ZipFile 解析 EPUB（按需读取元数据/封面/目录/正文，不把插图全量解压进内存，防 Zip Bomb）。
     */
    fun parseEpubFile(filename: String, file: Path): ParsedBook {
        ZipFile(file.toFile()).use { zip ->
            val indexByPath = LinkedHashMap<String, ZipEntry>()
            val indexByLower = LinkedHashMap<String, ZipEntry>()
            var entryCount = 0
            var totalDeclaredExpanded = 0L
            val enumeration = zip.entries()
            while (enumeration.hasMoreElements()) {
                val entry = enumeration.nextElement()
                entryCount++
                require(entryCount <= LocalBookFormats.MAX_ZIP_ENTRIES) {
                    "EPUB 条目数量超出安全限制（${LocalBookFormats.MAX_ZIP_ENTRIES}）"
                }
                if (!entry.isDirectory) {
                    val declaredSize = entry.size
                    if (declaredSize > 0L) {
                        require(declaredSize <= LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES) {
                            "EPUB 单文件体积超出安全限制（${LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES / 1024 / 1024} MiB）"
                        }
                        totalDeclaredExpanded += declaredSize
                        require(totalDeclaredExpanded <= LocalBookFormats.MAX_ZIP_EXPANDED_BYTES) {
                            "EPUB 解压体积超出安全限制（${LocalBookFormats.MAX_ZIP_EXPANDED_BYTES / 1024 / 1024} MiB）"
                        }
                    }
                    val norm = normalizeZipPath(entry.name)
                    indexByPath[norm] = entry
                    indexByLower.putIfAbsent(norm.lowercase(), entry)
                }
            }
            var totalExpanded = 0L
            val countedEntries = hashSetOf<String>()
            var cacheResidentBytes = 0L
            // 仅保留最多 16 MiB 的有界 LRU 字节缓存，避免整本 512 MiB EPUB 原始字节常驻内存叠加 DOM 与章节字符串
            val entryCache = LinkedHashMap<String, ByteArray>(16, 0.75f, true)
            val reader: (String) -> ByteArray? = { targetPath ->
                val norm = normalizeZipPath(targetPath)
                val entry = indexByPath[norm] ?: indexByLower[norm.lowercase()]
                if (entry == null) {
                    null
                } else {
                    entryCache[entry.name] ?: zip.getInputStream(entry).use { input ->
                        val bytes = LocalBookExtendedParsers.readBoundedBytes(input, LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES)
                        if (countedEntries.add(entry.name)) {
                            totalExpanded += bytes.size
                            require(totalExpanded <= LocalBookFormats.MAX_ZIP_EXPANDED_BYTES) {
                                "EPUB 解压体积超出安全限制（${LocalBookFormats.MAX_ZIP_EXPANDED_BYTES / 1024 / 1024} MiB）"
                            }
                        }
                        if (bytes.size.toLong() <= MAX_EPUB_CACHE_RESIDENT_BYTES) {
                            while (cacheResidentBytes + bytes.size.toLong() > MAX_EPUB_CACHE_RESIDENT_BYTES && entryCache.isNotEmpty()) {
                                val eldestKey = entryCache.keys.first()
                                val removed = entryCache.remove(eldestKey)
                                if (removed != null) cacheResidentBytes -= removed.size.toLong()
                            }
                            entryCache[entry.name] = bytes
                            cacheResidentBytes += bytes.size.toLong()
                        }
                        bytes
                    }
                }
            }
            return parseEpubEntries(filename, reader)
        }
    }

    /**
     * EPUB 规范解压与元数据、目录、正文提取（带 Zip Bomb 安全限制）
     */
    fun parseEpub(filename: String, bytes: ByteArray): ParsedBook {
        val entries = mutableMapOf<String, ByteArray>()
        var entryCount = 0
        var totalExpanded = 0L
        ZipInputStream(ByteArrayInputStream(bytes)).use { zis ->
            var entry: ZipEntry? = zis.nextEntry
            while (entry != null) {
                entryCount++
                require(entryCount <= LocalBookFormats.MAX_ZIP_ENTRIES) {
                    "EPUB 条目数量超出安全限制（${LocalBookFormats.MAX_ZIP_ENTRIES}）"
                }
                if (!entry.isDirectory) {
                    val name = normalizeZipPath(entry.name)
                    val data = LocalBookExtendedParsers.readBoundedBytes(zis, LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES)
                    totalExpanded += data.size
                    require(totalExpanded <= LocalBookFormats.MAX_ZIP_EXPANDED_BYTES) {
                        "EPUB 解压体积超出安全限制（${LocalBookFormats.MAX_ZIP_EXPANDED_BYTES / 1024 / 1024} MiB）"
                    }
                    entries[name] = data
                }
                entry = zis.nextEntry
            }
        }
        return parseEpubEntries(filename) { path -> findZipEntry(entries, path) }
    }

    private fun parseEpubEntries(filename: String, readEntry: (String) -> ByteArray?): ParsedBook {
        // 1. 定位 container.xml
        val containerXmlBytes = readEntry("META-INF/container.xml")
            ?: throw IllegalArgumentException("无效的 EPUB 文件：缺少 META-INF/container.xml")

        val containerDoc = Jsoup.parse(String(containerXmlBytes, StandardCharsets.UTF_8), "", Parser.xmlParser())
        val rootfile = containerDoc.select("rootfiles > rootfile").firstOrNull()
            ?: containerDoc.select("rootfile").firstOrNull()
            ?: throw IllegalArgumentException("无效的 EPUB 文件：未找到 rootfile")

        val opfPath = normalizeZipPath(rootfile.attr("full-path"))
        val opfBytes = readEntry(opfPath)
            ?: throw IllegalArgumentException("未找到 OPF 描述文件：$opfPath")

        val opfBaseDir = if (opfPath.contains('/')) opfPath.substringBeforeLast('/') + "/" else ""
        val opfDoc = Jsoup.parse(String(opfBytes, StandardCharsets.UTF_8), "", Parser.xmlParser())

        // 2. 提取元数据
        val (fileTitle, fileAuthor) = extractTitleAndAuthorFromFilename(filename)
        val title = opfDoc.select("metadata > dc|title, metadata > title").firstOrNull()?.text()?.trim()
            ?.ifBlank { null } ?: fileTitle
        val author = opfDoc.select("metadata > dc|creator, metadata > creator").firstOrNull()?.text()?.trim()
            ?.ifBlank { null } ?: fileAuthor
        val intro = opfDoc.select("metadata > dc|description, metadata > description").firstOrNull()?.text()?.trim()
            ?.ifBlank { null }

        // 3. Manifest 映射 (id -> href, media-type, properties)
        data class ManifestItem(val id: String, val href: String, val mediaType: String, val properties: String)
        val manifest = mutableMapOf<String, ManifestItem>()
        for (item in opfDoc.select("manifest > item")) {
            val id = item.attr("id")
            val rawHref = item.attr("href")
            val href = try { URLDecoder.decode(rawHref, "UTF-8") } catch (_: Throwable) { rawHref }
            val fullHref = normalizeZipPath(opfBaseDir + href)
            val mediaType = item.attr("media-type")
            val properties = item.attr("properties")
            manifest[id] = ManifestItem(id, fullHref, mediaType, properties)
        }

        // 4. 提取封面
        var coverBytes: ByteArray? = null
        var coverContentType: String? = null

        // 查找 meta cover 属性
        val coverMetaId = opfDoc.select("metadata > meta[name=cover]").attr("content").ifBlank { null }
        val coverItem = (coverMetaId?.let { manifest[it] })
            ?: manifest.values.firstOrNull { it.properties.contains("cover-image") }
            ?: manifest.values.firstOrNull { it.id.equals("cover", ignoreCase = true) && it.mediaType.startsWith("image/") }
            ?: manifest.values.firstOrNull { it.href.contains("cover", ignoreCase = true) && it.mediaType.startsWith("image/") }

        if (coverItem != null) {
            val imgData = readEntry(coverItem.href)
            if (imgData != null && imgData.isNotEmpty()) {
                coverBytes = imgData
                coverContentType = coverItem.mediaType.ifBlank { LocalBookExtendedParsers.detectImageMime(imgData) ?: "image/jpeg" }
            }
        }

        if (coverBytes == null) {
            val coverSvg = generateSvgCover(title, author)
            coverBytes = coverSvg.toByteArray(StandardCharsets.UTF_8)
            coverContentType = "image/svg+xml"
        }

        // 5. 提取目录 (NCX 或 Nav 或 Spine)
        // 所有提取路径共用同一正文预算；支持同一 XHTML 文件内多个 #anchor 目录项，保留首锚点前序言文本，
        // 预先构建锚点索引避免 O(N^2)，并在某个文件的全部目录项提取完毕后立即释放临时切分缓存。
        data class EpubTocItem(val label: String, val path: String, val fragment: String?)
        data class SplitDocumentResult(
            val preambleTitle: String,
            val preambleText: String?,
            val slices: Map<Int, String>,
        )

        var totalExtractedBytes = 0L
        fun appendBoundedChapter(target: MutableList<ParsedChapter>, label: String, text: String) {
            val cleaned = text.trim()
            if (cleaned.isEmpty()) return
            totalExtractedBytes += cleaned.length.toLong() * 2L
            require(totalExtractedBytes <= LocalBookFormats.MAX_TEXT_BYTES) {
                "EPUB 提取正文超出安全大小限制（${LocalBookFormats.MAX_TEXT_BYTES / 1024 / 1024} MiB）"
            }
            target.add(ParsedChapter(label, cleaned))
        }

        fun decodeHrefPathAndFragment(baseDir: String, rawHref: String): Pair<String, String?>? {
            val trimmed = rawHref.trim()
            if (trimmed.isEmpty()) return null
            val rawPath = trimmed.substringBefore('#')
            if (rawPath.isBlank()) return null
            val decodedPath = try { URLDecoder.decode(rawPath, "UTF-8") } catch (_: Throwable) { rawPath }
            val rawFrag = trimmed.substringAfter('#', "").takeIf { it.isNotEmpty() }
            val decodedFrag = rawFrag?.let { try { URLDecoder.decode(it, "UTF-8") } catch (_: Throwable) { it } }
            return normalizeZipPath(baseDir + decodedPath) to decodedFrag
        }

        fun extractChaptersFromToc(tocItems: List<EpubTocItem>): List<ParsedChapter> {
            if (tocItems.isEmpty()) return emptyList()
            val result = mutableListOf<ParsedChapter>()

            // 去重完全相同的 (path, fragment) 条目并预先记录每条在同文件内的 O(1) 序号
            val deduped = mutableListOf<Pair<EpubTocItem, Int>>()
            val seenTargets = hashSetOf<Pair<String, String?>>()
            val itemsByPath = HashMap<String, MutableList<EpubTocItem>>()
            for (item in tocItems) {
                if (seenTargets.add(item.path to item.fragment)) {
                    val list = itemsByPath.getOrPut(item.path) { mutableListOf() }
                    val indexInPath = list.size
                    list.add(item)
                    deduped.add(item to indexInPath)
                }
            }

            val remainingByPath = itemsByPath.mapValuesTo(HashMap()) { it.value.size }
            val extractedWholePaths = hashSetOf<String>()
            val preambleEmittedPaths = hashSetOf<String>()
            val splitCacheByPath = HashMap<String, SplitDocumentResult>()
            val blockTags = setOf("p", "div", "br", "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "blockquote", "section", "article")

            for ((item, indexInPath) in deduped) {
                val samePathItems = itemsByPath[item.path].orEmpty()
                val hasDistinctFragments = samePathItems.size > 1 && samePathItems.any { !it.fragment.isNullOrBlank() }
                if (!hasDistinctFragments) {
                    if (extractedWholePaths.add(item.path)) {
                        val htmlBytes = readEntry(item.path)
                        if (htmlBytes != null) {
                            val content = extractHtmlContent(htmlBytes)
                            if (content.isNotBlank()) {
                                appendBoundedChapter(result, item.label, content)
                            }
                        }
                    }
                    continue
                }

                // 同一 XHTML 有多个锚点：一次性 O(N) 构建 id/name 索引并单遍切分
                val splitResult = splitCacheByPath.getOrPut(item.path) {
                    val htmlBytes = readEntry(item.path)
                        ?: return@getOrPut SplitDocumentResult("卷首", null, emptyMap())
                    val doc = Jsoup.parse(String(htmlBytes, StandardCharsets.UTF_8))
                    val docHeading = doc.select("h1, h2, title").firstOrNull()?.text()?.trim()?.take(40)?.ifBlank { null } ?: "卷首"
                    doc.select("script, style, title").remove()
                    val body = doc.body()
                    val idMap = HashMap<String, Element>()
                    val nameMap = HashMap<String, Element>()
                    NodeTraversor.traverse(object : NodeVisitor {
                        override fun head(node: Node, depth: Int) {
                            if (node is Element) {
                                val idVal = node.id()
                                if (idVal.isNotEmpty()) idMap.putIfAbsent(idVal, node)
                                val nameVal = node.attr("name")
                                if (nameVal.isNotEmpty()) nameMap.putIfAbsent(nameVal, node)
                            }
                        }

                        override fun tail(node: Node, depth: Int) = Unit
                    }, body)

                    val anchorToIdx = IdentityHashMap<Element, Int>()
                    var defaultBucket = -1
                    samePathItems.forEachIndexed { idx, entry ->
                        val frag = entry.fragment
                        if (frag.isNullOrBlank()) {
                            if (defaultBucket == -1) defaultBucket = idx
                        } else {
                            val targetEl = idMap[frag] ?: nameMap[frag]
                            if (targetEl != null && !anchorToIdx.containsKey(targetEl)) {
                                anchorToIdx[targetEl] = idx
                            }
                        }
                    }
                    if (anchorToIdx.isEmpty()) {
                        val full = htmlToText(doc)
                        return@getOrPut SplitDocumentResult(
                            docHeading,
                            null,
                            if (full.isNotBlank()) mapOf(0 to full) else emptyMap(),
                        )
                    }
                    val preambleBuilder = StringBuilder()
                    val builders = Array(samePathItems.size) { StringBuilder() }
                    var activeBucket = defaultBucket
                    NodeTraversor.traverse(object : NodeVisitor {
                        override fun head(node: Node, depth: Int) {
                            if (node is Element) {
                                anchorToIdx[node]?.let { activeBucket = it }
                                if (node.normalName() == "br") {
                                    if (activeBucket >= 0) builders[activeBucket].append('\n')
                                    else preambleBuilder.append('\n')
                                }
                            } else if (node is TextNode) {
                                val t = node.text()
                                if (t.isNotEmpty()) {
                                    if (activeBucket >= 0) builders[activeBucket].append(t)
                                    else preambleBuilder.append(t)
                                }
                            }
                        }

                        override fun tail(node: Node, depth: Int) {
                            if (node is Element && node.normalName() in blockTags) {
                                val sb = if (activeBucket >= 0) builders[activeBucket] else preambleBuilder
                                if (sb.isNotEmpty() && sb.last() != '\n') sb.append('\n')
                            }
                        }
                    }, body)

                    fun normalizeLines(sb: StringBuilder): String =
                        sb.toString().lines().map { it.trim() }.filter { it.isNotEmpty() }.joinToString("\n\n")

                    val preambleText = if (defaultBucket == -1) normalizeLines(preambleBuilder).ifEmpty { null } else null
                    val slices = buildMap {
                        for (idx in builders.indices) {
                            val text = normalizeLines(builders[idx])
                            if (text.isNotEmpty()) put(idx, text)
                        }
                    }
                    SplitDocumentResult(docHeading, preambleText, slices)
                }

                if (splitResult.preambleText != null && preambleEmittedPaths.add(item.path)) {
                    appendBoundedChapter(result, splitResult.preambleTitle, splitResult.preambleText)
                }
                val slice = splitResult.slices[indexInPath]
                if (!slice.isNullOrBlank()) {
                    appendBoundedChapter(result, item.label, slice)
                }

                // 该 XHTML 的全部目录项已消费完毕，立即释放切分缓存降低内存峰值
                val left = (remainingByPath[item.path] ?: 1) - 1
                if (left <= 0) {
                    remainingByPath.remove(item.path)
                    splitCacheByPath.remove(item.path)
                } else {
                    remainingByPath[item.path] = left
                }
            }
            return result
        }

        val chapters = mutableListOf<ParsedChapter>()

        // 尝试 NCX 目录
        val spineTocId = opfDoc.select("spine").attr("toc").ifBlank { null }
        val ncxItem = (spineTocId?.let { manifest[it] })
            ?: manifest.values.firstOrNull { it.mediaType == "application/x-dtbncx+xml" || it.href.endsWith(".ncx", ignoreCase = true) }

        if (ncxItem != null) {
            val ncxBytes = readEntry(ncxItem.href)
            if (ncxBytes != null) {
                val ncxBaseDir = if (ncxItem.href.contains('/')) ncxItem.href.substringBeforeLast('/') + "/" else ""
                val ncxDoc = Jsoup.parse(String(ncxBytes, StandardCharsets.UTF_8), "", Parser.xmlParser())
                val navPoints = ncxDoc.select("navPoint")
                val tocItems = navPoints.mapNotNull { np ->
                    val label = np.select("navLabel > text").firstOrNull()?.text()?.trim()?.ifBlank { null } ?: "章节"
                    val rawSrc = np.select("content").firstOrNull()?.attr("src").orEmpty()
                    val (path, frag) = decodeHrefPathAndFragment(ncxBaseDir, rawSrc) ?: return@mapNotNull null
                    EpubTocItem(label, path, frag)
                }
                chapters.addAll(extractChaptersFromToc(tocItems))
            }
        }

        // 若 NCX 解析为空，尝试 EPUB 3 Nav：严格优先限定 epub:type="toc" 导航，避免误把 page-list/landmarks 当章节
        if (chapters.isEmpty()) {
            val navItem = manifest.values.firstOrNull { it.properties.contains("nav") }
            if (navItem != null) {
                val navBytes = readEntry(navItem.href)
                if (navBytes != null) {
                    val navBaseDir = if (navItem.href.contains('/')) navItem.href.substringBeforeLast('/') + "/" else ""
                    val navDoc = Jsoup.parse(String(navBytes, StandardCharsets.UTF_8))
                    val tocNavLinks = navDoc.select("nav").filter { nav ->
                        val epubType = (nav.attr("epub:type") + " " + nav.attr("type")).lowercase()
                        epubType.split(Regex("\\s+")).any { it == "toc" }
                    }.flatMap { it.select("a") }
                    val links = if (tocNavLinks.isNotEmpty()) {
                        tocNavLinks
                    } else {
                        navDoc.select("nav").filterNot { nav ->
                            val epubType = (nav.attr("epub:type") + " " + nav.attr("type")).lowercase()
                            val tokens = epubType.split(Regex("\\s+")).toSet()
                            "page-list" in tokens || "landmarks" in tokens || "loi" in tokens || "lot" in tokens
                        }.flatMap { it.select("a") }
                    }
                    val tocItems = links.mapNotNull { a ->
                        val label = a.text().trim().ifBlank { "章节" }
                        val rawHref = a.attr("href")
                        val (path, frag) = decodeHrefPathAndFragment(navBaseDir, rawHref) ?: return@mapNotNull null
                        EpubTocItem(label, path, frag)
                    }
                    chapters.addAll(extractChaptersFromToc(tocItems))
                }
            }
        }

        // 若仍为空，按 Spine 线性顺序读取（去重重复路径并共用全书正文预算）
        if (chapters.isEmpty()) {
            val itemrefs = opfDoc.select("spine > itemref")
            val seenSpinePaths = hashSetOf<String>()
            var idx = 1
            for (itemref in itemrefs) {
                val idref = itemref.attr("idref")
                val item = manifest[idref] ?: continue
                if (!seenSpinePaths.add(item.href)) continue
                val htmlBytes = readEntry(item.href) ?: continue
                val (extractedTitle, content) = extractHtmlTitleAndContent(htmlBytes, idx)
                if (content.isNotBlank()) {
                    appendBoundedChapter(chapters, extractedTitle, content)
                    idx++
                }
            }
        }

        val finalChapters = if (chapters.isEmpty()) {
            listOf(ParsedChapter("正文", "本书正文内容解析为空或为纯图片。"))
        } else chapters

        return ParsedBook(
            title = title,
            author = author,
            intro = intro,
            coverBytes = coverBytes,
            coverContentType = coverContentType,
            chapters = finalChapters,
        )
    }

    private fun findZipEntry(entries: Map<String, ByteArray>, path: String): ByteArray? {
        val norm = normalizeZipPath(path)
        return entries[norm] ?: entries.entries.firstOrNull { it.key.equals(norm, ignoreCase = true) }?.value
    }

    private fun extractHtmlContent(bytes: ByteArray): String {
        val html = String(bytes, StandardCharsets.UTF_8)
        val doc = Jsoup.parse(html)
        return htmlToText(doc)
    }

    private fun extractHtmlTitleAndContent(bytes: ByteArray, defaultIndex: Int): Pair<String, String> {
        val html = String(bytes, StandardCharsets.UTF_8)
        val doc = Jsoup.parse(html)
        val titleCandidate = doc.select("h1, h2, title").firstOrNull()?.text()?.trim()
        val title = if (!titleCandidate.isNullOrBlank() && titleCandidate.length <= 40) {
            titleCandidate
        } else {
            "第 $defaultIndex 章"
        }
        return title to htmlToText(doc)
    }

    /**
     * HTML 转纯文本，**保留段落边界**。
     *
     * 历史实现是 `select(...).prepend("\n\n")` 再取 `Element.text()`，这是错的：
     * Jsoup 的 `text()` 会把所有空白字符（含 `\n`）归一化成空格，插进去的换行会被全部吃掉，
     * 结果是整章正文被压成**一行**、阅读页完全没有分段。
     *
     * 正确做法：块级元素边界改用**非空白占位符**（字面量 `\n` 两个字符）标记，
     * 它能活过 `text()` 的空白归一化，取完文本后再统一换回真正的换行。
     */
    internal fun htmlToText(doc: Document): String {
        doc.select("script, style, link, meta, head, title").remove()
        doc.select("br").append("\\n")
        doc.select("p, div, h1, h2, h3, h4, h5, h6, tr, li, blockquote, section, article").prepend("\\n")
        val raw = doc.body()?.text() ?: doc.text()
        return cleanText(raw.replace("\\n", "\n"))
    }

    internal fun paginateTextPublic(text: String, chunkSize: Int = 4000): List<ParsedChapter> = paginateText(text, chunkSize)

    private fun cleanText(text: String): String {
        return text.lines()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .joinToString("\n\n")
    }

    private fun paginateText(text: String, chunkSize: Int = 4000): List<ParsedChapter> {
        if (text.length <= chunkSize) {
            return listOf(ParsedChapter("正文", text))
        }
        val chapters = mutableListOf<ParsedChapter>()
        var start = 0
        var page = 1
        while (start < text.length) {
            var end = (start + chunkSize).coerceAtMost(text.length)
            if (end < text.length) {
                // 尝试在自然换行处切分
                val newlineIdx = text.lastIndexOf('\n', end)
                if (newlineIdx > start + chunkSize / 2) {
                    end = newlineIdx + 1
                }
            }
            val chunk = text.substring(start, end).trim()
            if (chunk.isNotEmpty()) {
                chapters.add(ParsedChapter("第 $page 节", chunk))
                page++
            }
            start = end
        }
        return chapters
    }

    /**
     * 智能编码探测：UTF-8, UTF-8 BOM, UTF-16, GB18030/GBK
     */
    fun decodeText(bytes: ByteArray): String {
        if (bytes.isEmpty()) return ""

        // 1. 检查 BOM
        if (bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte()) {
            return String(bytes, 3, bytes.size - 3, StandardCharsets.UTF_8)
        }
        if (bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte()) {
            return String(bytes, 2, bytes.size - 2, StandardCharsets.UTF_16BE)
        }
        if (bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte()) {
            return String(bytes, 2, bytes.size - 2, StandardCharsets.UTF_16LE)
        }

        // 2. 尝试严格 UTF-8 解码
        try {
            val decoder = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
            val charBuffer = decoder.decode(ByteBuffer.wrap(bytes))
            return charBuffer.toString()
        } catch (_: Throwable) {
            // UTF-8 严格解码失败
        }

        // 3. 尝试 GB18030 (向下兼容 GBK, GB2312)
        try {
            val gbkCharset = Charset.forName("GB18030")
            val decoder = gbkCharset.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
            val charBuffer = decoder.decode(ByteBuffer.wrap(bytes))
            return charBuffer.toString()
        } catch (_: Throwable) {
            // GB18030 严格解码失败
        }

        // 4. 容错回退
        return String(bytes, StandardCharsets.UTF_8)
    }

    /**
     * 从文件名中提取书名与作者
     */
    fun extractTitleAndAuthorFromFilename(filename: String): Pair<String, String?> {
        val cleanName = filename.substringBeforeLast('.').trim()
        val authorRegexes = listOf(
            Regex("""(?:作者|著)[:：\s]+([^\s_\(\)\[\]《》【】]+)"""),
            Regex("""[《【\[](.+?)[》】\]]\s*(?:作者|著)?[:：\s]*([^\s_\(\)\[\]《》【】]+)"""),
            Regex("""^(.+?)[_—\-\s]+(?:作者|著)?[:：\s]*([^\s_\(\)\[\]《》【】]+)$"""),
            Regex("""^(.+?)\s*\(([^\(\)]+)\)$"""),
        )

        for (regex in authorRegexes) {
            val match = regex.find(cleanName)
            if (match != null) {
                val groups = match.groupValues
                if (groups.size == 3) {
                    val title = sanitizeTitle(groups[1])
                    val author = groups[2].trim()
                    if (title.isNotBlank() && author.isNotBlank()) {
                        return title to author
                    }
                } else if (groups.size == 2) {
                    val author = groups[1].trim()
                    val title = sanitizeTitle(cleanName.replace(match.value, ""))
                    if (title.isNotBlank() && author.isNotBlank()) {
                        return title to author
                    }
                }
            }
        }

        return sanitizeTitle(cleanName) to null
    }

    private fun sanitizeTitle(raw: String): String {
        return raw.replace(Regex("""^[《【\[(]+"""), "")
            .replace(Regex("""[》】\])]+$"""), "")
            .trim()
            .ifBlank { "未知书籍" }
    }

    private fun normalizeZipPath(path: String): String {
        val parts = path.replace('\\', '/').split('/')
        val stack = mutableListOf<String>()
        for (part in parts) {
            if (part == "." || part.isEmpty()) continue
            if (part == "..") {
                if (stack.isNotEmpty()) stack.removeAt(stack.size - 1)
            } else {
                stack.add(part)
            }
        }
        return stack.joinToString("/")
    }

    private fun escapeSvg(text: String): String =
        text.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&apos;")

    /**
     * 生成优雅纯 SVG 艺术字封面
     */
    fun generateSvgCover(title: String, author: String?, badge: String? = null): String {
        val displayTitle = escapeSvg(if (title.length > 8) title.take(7) + "…" else title)
        val displayAuthor = escapeSvg(author?.take(10) ?: "本地导入")
        val displayBadge = escapeSvg(badge?.take(16) ?: "本地")
        val badgeWidth = (displayBadge.length * 10 + 24).coerceIn(48, 160)
        val bgGradients = listOf(
            "#1e293b" to "#0f172a",
            "#1e3a8a" to "#172554",
            "#14532d" to "#052e16",
            "#701a75" to "#4a044e",
            "#7c2d12" to "#431407"
        )
        val hash = (title.hashCode().toLong() and 0xffffffffL).toInt()
        val (c1, c2) = bgGradients[Math.abs(hash) % bgGradients.size]

        return """
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 420" width="300" height="420">
              <defs>
                <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" style="stop-color:$c1;stop-opacity:1" />
                  <stop offset="100%" style="stop-color:$c2;stop-opacity:1" />
                </linearGradient>
              </defs>
              <rect width="300" height="420" rx="12" fill="url(#grad)" />
              <rect x="16" y="16" width="268" height="388" rx="8" fill="none" stroke="rgba(255,255,255,0.15)" stroke-width="2" />
              <g fill="#38bdf8" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="600">
                <rect x="24" y="24" width="$badgeWidth" height="20" rx="4" fill="rgba(56,189,248,0.15)" />
                <text x="${24 + badgeWidth / 2}" y="38" text-anchor="middle">$displayBadge</text>
              </g>
              <text x="150" y="190" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif" font-size="24" font-weight="bold" text-anchor="middle">$displayTitle</text>
              <line x1="80" y1="220" x2="220" y2="220" stroke="rgba(255,255,255,0.2)" stroke-width="1.5" />
              <text x="150" y="255" fill="rgba(255,255,255,0.7)" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif" font-size="14" text-anchor="middle">$displayAuthor</text>
            </svg>
        """.trimIndent()
    }
}
