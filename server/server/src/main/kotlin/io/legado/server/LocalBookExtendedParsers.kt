package io.legado.server

import com.github.junrar.Archive
import io.legado.server.mobi.KF6Book
import io.legado.server.mobi.KF8Book
import io.legado.server.mobi.MobiReader
import io.legado.server.mobi.entities.TOC
import org.jsoup.Jsoup
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.Collections
import java.util.IdentityHashMap
import java.util.LinkedHashMap
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Semaphore
import java.util.zip.Inflater
import java.util.zip.ZipFile

/**
 * 扩展本地电子书解析器：
 * - MOBI / AZW / AZW3（基于工作区 Android Legado `lib/mobi` 纯 JVM 移植）
 * - UMD（纯 JVM 解析 UMD 二进制块、目录、zlib 压缩 UTF-16LE 正文与封面）
 * - PDF（纯 JVM 元数据与页数解析，原文件直传 KOReader + 浏览器原生预览）
 * - CBZ / CBR（ZIP / RAR 漫画归档自然排序图片清单 + 封面提取 + 按页读取）
 */
object LocalBookExtendedParsers {
    private val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "webp", "gif", "bmp")
    private const val MAX_UMD_EXPANDED_BYTES = LocalBookFormats.MAX_TEXT_BYTES
    private const val MAX_UMD_CHAPTERS = 50_000
    private const val MAX_UMD_TITLE_TOTAL_BYTES = 4L * 1024 * 1024
    private const val MAX_TOC_FLATTEN_DEPTH = 32
    private const val MAX_COMIC_INDEX_CACHE = 32
    private val comicExtractSemaphore = Semaphore(4, true)
    private val inFlightComicIndex = ConcurrentHashMap<String, CompletableFuture<List<String>>>()
    private val comicIndexCache: MutableMap<String, List<String>> = Collections.synchronizedMap(
        object : LinkedHashMap<String, List<String>>(32, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, List<String>>?): Boolean =
                size > MAX_COMIC_INDEX_CACHE
        },
    )

    /** 写入期硬限字节数的内存输出流，防止 RAR/zlib 在校验前就把堆打爆。 */
    private class BoundedByteArrayOutputStream(
        private val maxBytes: Long,
        private val label: String,
    ) : OutputStream() {
        private val delegate = ByteArrayOutputStream()
        private var written = 0L

        override fun write(b: Int) {
            written += 1L
            if (written > maxBytes) {
                throw IllegalArgumentException("${label}超出安全大小限制（${maxBytes / 1024 / 1024} MiB）")
            }
            delegate.write(b)
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            if (len <= 0) return
            written += len.toLong()
            if (written > maxBytes) {
                throw IllegalArgumentException("${label}超出安全大小限制（${maxBytes / 1024 / 1024} MiB）")
            }
            delegate.write(b, off, len)
        }

        fun size(): Long = written

        fun toByteArray(): ByteArray = delegate.toByteArray()
    }

    fun parseMobi(filename: String, file: Path): ParsedBook {
        val (fileTitle, fileAuthor) = LocalBookParser.extractTitleAndAuthorFromFilename(filename)
        val mobiBook = MobiReader().readMobi(file.toFile())
        try {
            val metadata = mobiBook.metadata
            val title = metadata.title.trim().ifBlank { fileTitle }
            val author = metadata.author.firstOrNull()?.trim()?.ifBlank { null } ?: fileAuthor
            val intro = metadata.description.trim().ifBlank { null }?.let { raw ->
                LocalBookParser.htmlToText(Jsoup.parse(raw)).take(500).ifBlank { null }
            }

            val rawCover = runCatching { mobiBook.getCover() }.getOrNull()?.takeIf { it.isNotEmpty() }
            val coverBytes: ByteArray
            val coverContentType: String
            if (rawCover != null) {
                coverBytes = rawCover
                coverContentType = detectImageMime(rawCover) ?: "image/jpeg"
            } else {
                coverBytes = LocalBookParser.generateSvgCover(title, author).toByteArray(StandardCharsets.UTF_8)
                coverContentType = "image/svg+xml"
            }

            val chapters = when (mobiBook) {
                is KF8Book -> extractKf8Chapters(mobiBook)
                is KF6Book -> extractKf6Chapters(mobiBook)
                else -> emptyList()
            }
            val finalChapters = if (chapters.isEmpty()) {
                listOf(ParsedChapter("正文", "本书正文解析为空或以图片排版为主，建议在 Kindle 上使用原文件阅读。"))
            } else {
                chapters
            }

            return ParsedBook(
                title = title,
                author = author,
                intro = intro,
                coverBytes = coverBytes,
                coverContentType = coverContentType,
                chapters = finalChapters,
            )
        } finally {
            runCatching { mobiBook.close() }
        }
    }

    private data class FlatTocRef(val label: String, val href: String, val isVolume: Boolean)

    private fun flattenToc(toc: List<TOC>?): List<FlatTocRef> {
        if (toc.isNullOrEmpty()) return emptyList()
        val result = mutableListOf<FlatTocRef>()
        val visited = Collections.newSetFromMap(IdentityHashMap<TOC, Boolean>())
        fun visit(item: TOC, depth: Int) {
            if (depth > MAX_TOC_FLATTEN_DEPTH || !visited.add(item)) return
            val label = item.label.trim().ifBlank { "章节" }
            val href = item.href.trim()
            val isVolume = !item.subitems.isNullOrEmpty()
            result.add(FlatTocRef(label, href, isVolume))
            item.subitems?.forEach { visit(it, depth + 1) }
        }
        toc.forEach { visit(it, 0) }
        return result
    }

    private fun extractKf6Chapters(book: KF6Book): List<ParsedChapter> {
        val chapters = mutableListOf<ParsedChapter>()
        val flatToc = flattenToc(book.toc)

        var totalChars = 0L
        fun appendChapter(title: String, text: String) {
            totalChars += text.length.toLong() * 2L
            require(totalChars <= LocalBookFormats.MAX_TEXT_BYTES) {
                "MOBI 解析正文超出安全大小限制（${LocalBookFormats.MAX_TEXT_BYTES / 1024 / 1024} MiB）"
            }
            chapters.add(ParsedChapter(title, text))
        }

        if (flatToc.isNotEmpty()) {
            // 完整校验所有 NCX filepos 偏移都在 [0, totalBytes] 内；任一偏移不可信则整体降级到线性 section 提取，
            // 同时仍传播正文读取/解压本身的真实异常。
            val totalBytes = book.totalTextBytes.toInt()
            data class Kf6TocSpan(val label: String, val startOffset: Int, val isVolume: Boolean)
            var tocReliable = true
            val resolvedEntries = mutableListOf<Kf6TocSpan>()
            for (entry in flatToc) {
                val offset = book.parseFilepos(entry.href)
                if (offset == null || offset < 0 || offset > totalBytes) {
                    tocReliable = false
                    break
                }
                resolvedEntries.add(Kf6TocSpan(entry.label, offset, entry.isVolume))
            }
            if (tocReliable && resolvedEntries.isNotEmpty()) {
                val firstOffset = resolvedEntries.minOf { it.startOffset }
                if (firstOffset > 0) {
                    val html = book.getTextByFileposRange(0, firstOffset)
                    val doc = Jsoup.parse(html)
                    val text = LocalBookParser.htmlToText(doc)
                    if (text.isNotBlank()) {
                        val title = doc.select("title, h1, h2").firstOrNull()?.text()?.trim()?.take(40)?.ifBlank { null } ?: "卷首"
                        appendChapter(title, text)
                    }
                }
                val sortedUniqueOffsets = resolvedEntries.map { it.startOffset }.distinct().sorted()
                val nextOffsetByStart = HashMap<Int, Int>(sortedUniqueOffsets.size)
                for (j in 0 until sortedUniqueOffsets.lastIndex) {
                    nextOffsetByStart[sortedUniqueOffsets[j]] = sortedUniqueOffsets[j + 1]
                }
                val seenSpans = hashSetOf<Pair<Int, Int>>()
                for (i in resolvedEntries.indices) {
                    val entry = resolvedEntries[i]
                    val nextEntryOffset = resolvedEntries.getOrNull(i + 1)?.startOffset
                    if (entry.isVolume && nextEntryOffset == entry.startOffset) continue
                    val nextStrictOffset = nextOffsetByStart[entry.startOffset] ?: totalBytes
                    val endOffset = if (nextEntryOffset != null && nextEntryOffset > entry.startOffset) {
                        minOf(nextEntryOffset, nextStrictOffset)
                    } else {
                        nextStrictOffset
                    }
                    if (endOffset <= entry.startOffset) continue
                    if (!seenSpans.add(entry.startOffset to endOffset)) continue
                    val html = book.getTextByFileposRange(entry.startOffset, endOffset)
                    val doc = Jsoup.parse(html)
                    doc.select("title, [style*=display:none]").remove()
                    val text = LocalBookParser.htmlToText(doc)
                    if (text.isNotBlank()) {
                        appendChapter(entry.label, text)
                    }
                }
            }
        }

        if (chapters.isEmpty()) {
            book.sections.forEachIndexed { idx, section ->
                val html = book.getSectionText(section)
                val doc = Jsoup.parse(html)
                val title = doc.select("h1, h2, title").firstOrNull()?.text()?.trim()?.take(40)?.ifBlank { null }
                    ?: "第 ${idx + 1} 章"
                doc.select("title, [style*=display:none]").remove()
                val text = LocalBookParser.htmlToText(doc)
                if (text.isNotBlank()) {
                    appendChapter(title, text)
                }
            }
        }
        return chapters
    }

    private fun extractKf8Chapters(book: KF8Book): List<ParsedChapter> {
        val chapters = mutableListOf<ParsedChapter>()
        val flatToc = flattenToc(book.toc)
        var totalChars = 0L
        fun appendChapter(title: String, text: String) {
            totalChars += text.length.toLong() * 2L
            require(totalChars <= LocalBookFormats.MAX_TEXT_BYTES) {
                "AZW3 解析正文超出安全大小限制（${LocalBookFormats.MAX_TEXT_BYTES / 1024 / 1024} MiB）"
            }
            chapters.add(ParsedChapter(title, text))
        }

        if (flatToc.isNotEmpty()) {
            // 完整解析并验证所有 NCX 目录项；若任一项无法定位或顺序不可信则整体回退到全线性 section 提取，
            // 绝不静默跳过章节或丢失首项前、跨 section 中段或末项后的正文。
            data class ResolvedKf8Entry(
                val label: String,
                val href: String,
                val isVolume: Boolean,
                val sectionIndex: Int,
                val fid: Int,
                val offset: Int,
            )

            var tocReliable = true
            val resolved = mutableListOf<ResolvedKf8Entry>()
            val verifiedSectionFrags = hashSetOf<Int>()
            for (entry in flatToc) {
                val pos = book.parsePosURI(entry.href)
                val sec = if (pos != null) book.getSectionByHref(entry.href) else null
                val targetFrag = if (pos != null && sec != null) sec.frags.firstOrNull { it.index == pos.fid } else null
                if (pos == null || sec == null || targetFrag == null || pos.offset < 0 || pos.offset > targetFrag.length) {
                    tocReliable = false
                    break
                }
                if (verifiedSectionFrags.add(sec.index)) {
                    val fragsOrdered = sec.frags.zipWithNext().all { (a, b) -> a.index < b.index }
                    if (!fragsOrdered) {
                        tocReliable = false
                        break
                    }
                }
                resolved.add(ResolvedKf8Entry(entry.label, entry.href, entry.isVolume, sec.index, pos.fid, pos.offset))
            }

            if (tocReliable && resolved.isNotEmpty()) {
                // 校验目录位置按 (sectionIndex, fid, offset) 单调非递减，乱序目录直接整体回退全线性提取
                for (i in 1 until resolved.size) {
                    val prev = resolved[i - 1]
                    val curr = resolved[i]
                    val ordered = curr.sectionIndex > prev.sectionIndex ||
                        (curr.sectionIndex == prev.sectionIndex &&
                            (curr.fid > prev.fid || (curr.fid == prev.fid && curr.offset >= prev.offset)))
                    if (!ordered) {
                        tocReliable = false
                        break
                    }
                }
            }

            if (tocReliable && resolved.isNotEmpty()) {
                // 1. 首项之前的所有线性 section + 首项所在 section 中位于首项之前的前置正文
                val first = resolved.first()
                val preambleSb = StringBuilder()
                for (secIdx in 0 until first.sectionIndex) {
                    val sec = book.sections[secIdx]
                    if (sec.linear) preambleSb.append(book.getSectionText(sec))
                }
                preambleSb.append(book.getTextBeforeHref(first.href))
                if (preambleSb.isNotEmpty()) {
                    val doc = Jsoup.parse(preambleSb.toString())
                    val text = LocalBookParser.htmlToText(doc)
                    if (text.isNotBlank()) {
                        val title = doc.select("title, h1, h2").firstOrNull()?.text()?.trim()?.take(40)?.ifBlank { null } ?: "卷首"
                        appendChapter(title, text)
                    }
                }

                // 2. 逐项按精确连续区间 [curr, next) 提取（完整覆盖同 section、跨多 section 与下一 section 中段前置正文）
                for (i in resolved.indices) {
                    val curr = resolved[i]
                    val next = resolved.getOrNull(i + 1)
                    if (next != null && curr.sectionIndex == next.sectionIndex && curr.fid == next.fid && curr.offset == next.offset) {
                        continue
                    }
                    val sb = StringBuilder()
                    if (next != null && curr.sectionIndex == next.sectionIndex) {
                        sb.append(book.getTextByHref(curr.href, next.href))
                    } else {
                        sb.append(book.getTextByHref(curr.href, null))
                        val endSecExclusive = next?.sectionIndex ?: book.sections.size
                        for (secIdx in (curr.sectionIndex + 1) until endSecExclusive) {
                            val sec = book.sections[secIdx]
                            if (sec.linear) sb.append(book.getSectionText(sec))
                        }
                        if (next != null) {
                            sb.append(book.getTextBeforeHref(next.href))
                        }
                    }
                    val doc = Jsoup.parse(sb.toString())
                    doc.select("title, [style*=display:none]").remove()
                    val text = LocalBookParser.htmlToText(doc)
                    if (text.isNotBlank()) {
                        appendChapter(curr.label, text)
                    }
                }
            }
        }

        if (chapters.isEmpty()) {
            var idx = 1
            for (section in book.sections) {
                if (!section.linear) continue
                val html = book.getSectionText(section)
                val doc = Jsoup.parse(html)
                val title = doc.select("h1, h2, title").firstOrNull()?.text()?.trim()?.take(40)?.ifBlank { null }
                    ?: "第 $idx 章"
                doc.select("title, [style*=display:none]").remove()
                val text = LocalBookParser.htmlToText(doc)
                if (text.isNotBlank()) {
                    appendChapter(title, text)
                    idx++
                }
            }
        }
        return chapters
    }

    /**
     * 纯 JVM UMD 电子书解析器（遵循 UMD v1 文本规范）。
     * - 魔数：0xDE9A9B89 (LE)
     * - 块结构：'#' (0x23) + uint16 type + uint8 flags + uint8 length + payload
     * - 附加数据块：'$' (0x24) + uint32 checkId + uint32 totalLen(含 9 字节头) + data
     */
    fun parseUmd(filename: String, file: Path): ParsedBook {
        val bytes = Files.readAllBytes(file)
        require(bytes.size >= 16) { "UMD 文件过小" }
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val magic = buf.int
        require(magic == 0xDE9A9B89.toInt()) { "不是有效的 UMD 电子书文件" }

        val (fileTitle, fileAuthor) = LocalBookParser.extractTitleAndAuthorFromFilename(filename)
        var title: String? = null
        var author: String? = null
        var bookType: String? = null
        var coverBytes: ByteArray? = null
        var contentLength = 0
        var chapterOffsets = IntArray(0)
        val chapterTitles = mutableListOf<String>()
        var totalTitleMetaBytes = 0L
        val fullStream = BoundedByteArrayOutputStream(MAX_UMD_EXPANDED_BYTES, "UMD 解压正文")
        // 严格对齐工作区 Android `UmdReader.java` 状态机：
        // - `0x000A` (CONTENT ID) 与 `0x00F1` (LICENCE KEY) 恢复前一个段类型 `prevSegType` 并继续解析；
        // - 仅 `0x000C` (12) 表示文件结束；
        // - `0x0084` (132) 的 `$` 附加块通过 `checkId == additionalCheckNumber` 区分章节标题表与 zlib 压缩正文块。
        var segType = -1
        var prevSegType = -1
        var additionalCheckNumber = 0
        var sawEndMarker = false

        fun readUtf16Le(start: Int, len: Int): String {
            if (len <= 0 || start < 0 || start + len > bytes.size) return ""
            return String(bytes, start, len, StandardCharsets.UTF_16LE).trim('\u0000', ' ', '\r', '\n')
        }

        while (buf.remaining() >= 1) {
            val marker = buf.get().toInt() and 0xFF
            when (marker) {
                0x23 -> { // '#'
                    require(buf.remaining() >= 4) { "UMD 块头被截断" }
                    val rawSegType = buf.short.toInt() and 0xFFFF
                    buf.get() // flags
                    val totalLen = buf.get().toInt() and 0xFF
                    require(totalLen >= 5) { "UMD 块长度非法: $totalLen" }
                    val payloadLen = totalLen - 5
                    require(buf.remaining() >= payloadLen) { "UMD 块载荷被截断" }
                    val payloadStart = buf.position()
                    when (rawSegType) {
                        0x0001 -> {
                            // UMD header: byte umdType (1 = text, 2 = comic)
                            if (payloadLen >= 1 && (bytes[payloadStart].toInt() and 0xFF) != 1) {
                                error("暂不支持漫画类型 UMD，请转换为 CBZ/PDF 后导入")
                            }
                        }
                        0x0002 -> title = readUtf16Le(payloadStart, payloadLen).ifBlank { title }
                        0x0003 -> author = readUtf16Le(payloadStart, payloadLen).ifBlank { author }
                        0x0007 -> bookType = readUtf16Le(payloadStart, payloadLen).ifBlank { bookType }
                        0x000B -> if (payloadLen >= 4) contentLength = buf.getInt(payloadStart)
                        0x000C -> {
                            sawEndMarker = true
                            buf.position(payloadStart + payloadLen)
                            break
                        }
                        0x0081, 0x0083, 0x0084 -> {
                            if (payloadLen >= 4) additionalCheckNumber = buf.getInt(payloadStart)
                        }
                        0x0082 -> {
                            // 1 byte format + 4 bytes additionalCheckNumber
                            if (payloadLen >= 5) additionalCheckNumber = buf.getInt(payloadStart + 1)
                        }
                        // 0x000A (CONTENT ID) / 0x00F1 (LICENCE KEY) 及其他元数据块均继续解析
                    }
                    buf.position(payloadStart + payloadLen)
                    segType = if (rawSegType == 0x000A || rawSegType == 0x00F1) prevSegType else rawSegType
                    prevSegType = segType
                }
                0x24 -> { // '$'
                    require(buf.remaining() >= 8) { "UMD 数据块头被截断" }
                    val checkId = buf.int
                    val totalLen = buf.int
                    require(totalLen >= 9) { "UMD 数据块长度非法: $totalLen" }
                    val dataLen = totalLen - 9
                    require(buf.remaining() >= dataLen) { "UMD 数据块被截断" }
                    val dataStart = buf.position()
                    if (dataLen > 0) {
                        when (segType) {
                            0x0083 -> {
                                val count = dataLen / 4
                                require(count <= MAX_UMD_CHAPTERS) {
                                    "UMD 章节数量超出安全上限（$MAX_UMD_CHAPTERS）"
                                }
                                val offs = IntArray(count)
                                for (i in 0 until count) {
                                    offs[i] = buf.getInt(dataStart + i * 4)
                                }
                                chapterOffsets = offs
                            }
                            0x0084 -> {
                                if (checkId == additionalCheckNumber) {
                                    var p = dataStart
                                    val end = dataStart + dataLen
                                    while (p < end) {
                                        require(chapterTitles.size < MAX_UMD_CHAPTERS) {
                                            "UMD 章节标题数量超出安全上限（$MAX_UMD_CHAPTERS）"
                                        }
                                        val strLen = bytes[p].toInt() and 0xFF
                                        p += 1
                                        require(p + strLen <= end) { "UMD 章节标题表被截断" }
                                        totalTitleMetaBytes += strLen.toLong().coerceAtLeast(2L)
                                        require(totalTitleMetaBytes <= MAX_UMD_TITLE_TOTAL_BYTES) {
                                            "UMD 章节标题元数据超出安全上限"
                                        }
                                        chapterTitles.add(readUtf16Le(p, strLen).ifBlank { "第 ${chapterTitles.size + 1} 章" })
                                        p += strLen
                                    }
                                } else {
                                    // Zlib compressed UTF-16LE text chunk: 直接写入有界累计流，超限或损坏立即报错
                                    inflateZlibInto(bytes, dataStart, dataLen, fullStream)
                                }
                            }
                            0x0082 -> {
                                coverBytes = bytes.copyOfRange(dataStart, dataStart + dataLen)
                            }
                            0x0081, 0x000E, 0x000F -> {
                                // Index/end/image block, skip
                            }
                            else -> {
                                // 兼容无 0x84 前置块的非标准 UMD 压缩正文段（如存在）
                                if (segType == -1) {
                                    inflateZlibInto(bytes, dataStart, dataLen, fullStream)
                                }
                            }
                        }
                    }
                    buf.position(dataStart + dataLen)
                }
                else -> {
                    if (sawEndMarker) break
                    error("UMD 文件结构损坏或意外截断（未知块标记 0x${marker.toString(16)}）")
                }
            }
        }

        val allContent = fullStream.toByteArray()
        require(allContent.isNotEmpty()) { "UMD 正文为空或压缩块损坏" }
        require(contentLength >= 0) { "UMD 声明的正文长度非法: $contentLength" }
        if (contentLength > 0) {
            require(allContent.size >= contentLength) {
                "UMD 正文不完整（预期 $contentLength 字节，实际仅解压出 ${allContent.size} 字节）"
            }
        }
        val effectiveContentSize = if (contentLength in 1..allContent.size) contentLength else allContent.size

        val chapters = mutableListOf<ParsedChapter>()
        var totalChapterBytes = 0L
        if (chapterOffsets.isNotEmpty()) {
            var prevOffset = -1
            for (offset in chapterOffsets) {
                require(offset in 0..effectiveContentSize && offset >= prevOffset) {
                    "UMD 章节偏移非法或非单调递增"
                }
                prevOffset = offset
            }
            for (i in chapterOffsets.indices) {
                val start = chapterOffsets[i]
                val end = if (i + 1 < chapterOffsets.size) chapterOffsets[i + 1] else effectiveContentSize
                val len = (end - start) and -2 // UTF-16LE 2-byte aligned
                val rawText = if (len > 0) String(allContent, start, len, StandardCharsets.UTF_16LE) else ""
                val cleaned = rawText.replace("\u2029", "\n\n").replace("\r\n", "\n").trim()
                totalChapterBytes += cleaned.length.toLong() * 2L
                require(totalChapterBytes <= MAX_UMD_EXPANDED_BYTES) {
                    "UMD 章节正文累计大小超出安全上限"
                }
                val chapterTitle = chapterTitles.getOrNull(i) ?: "第 ${i + 1} 章"
                if (cleaned.isNotEmpty()) {
                    chapters.add(ParsedChapter(chapterTitle, cleaned))
                }
            }
        } else {
            val len = effectiveContentSize and -2
            val text = String(allContent, 0, len, StandardCharsets.UTF_16LE)
                .replace("\u2029", "\n\n")
                .replace("\r\n", "\n")
                .trim()
            if (text.isNotEmpty()) {
                chapters.addAll(LocalBookParser.paginateTextPublic(text))
            }
        }
        require(chapters.isNotEmpty()) { "UMD 未解析出有效正文内容" }

        val finalTitle = title?.ifBlank { null } ?: fileTitle
        val finalAuthor = author?.ifBlank { null } ?: fileAuthor
        val resolvedCoverBytes: ByteArray
        val resolvedCoverType: String
        if (coverBytes != null && coverBytes.isNotEmpty()) {
            resolvedCoverBytes = coverBytes
            resolvedCoverType = detectImageMime(coverBytes) ?: "image/jpeg"
        } else {
            resolvedCoverBytes = LocalBookParser.generateSvgCover(finalTitle, finalAuthor).toByteArray(StandardCharsets.UTF_8)
            resolvedCoverType = "image/svg+xml"
        }

        return ParsedBook(
            title = finalTitle,
            author = finalAuthor,
            intro = bookType,
            coverBytes = resolvedCoverBytes,
            coverContentType = resolvedCoverType,
            chapters = chapters,
        )
    }

    private fun inflateZlibInto(
        source: ByteArray,
        offset: Int,
        length: Int,
        target: BoundedByteArrayOutputStream,
    ) {
        val inflater = Inflater()
        try {
            inflater.setInput(source, offset, length)
            val buffer = ByteArray(8192)
            var chunkExpanded = 0L
            while (!inflater.finished()) {
                val n = inflater.inflate(buffer)
                if (n <= 0) {
                    if (inflater.needsDictionary()) error("UMD 压缩块需要未知字典")
                    if (inflater.needsInput()) break
                } else {
                    chunkExpanded += n.toLong()
                    if (chunkExpanded > LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES) {
                        throw IllegalArgumentException("UMD 单块解压超出安全限制")
                    }
                    target.write(buffer, 0, n)
                }
            }
            require(inflater.finished()) { "UMD 正文压缩块损坏或不完整" }
        } finally {
            inflater.end()
        }
    }

    /**
     * 轻量纯 JVM PDF 解析器：
     * 提取文档标题/作者与总页数；正文不强转纯文本，保留原始 PDF 直传 Kindle 与 Web 内嵌阅读。
     */
    fun parsePdf(filename: String, file: Path): ParsedBook {
        val (fileTitle, fileAuthor) = LocalBookParser.extractTitleAndAuthorFromFilename(filename)
        val size = Files.size(file)
        val scanLimit = size.coerceAtMost(24L * 1024 * 1024).toInt()
        val headBytes = ByteArray(scanLimit.coerceAtMost(4 * 1024 * 1024))
        val tailLen = (size - headBytes.size).coerceAtLeast(0L).coerceAtMost(2L * 1024 * 1024).toInt()
        val tailBytes = ByteArray(tailLen)
        Files.newByteChannel(file).use { channel ->
            readChannelFully(channel, ByteBuffer.wrap(headBytes), 0L)
            if (tailLen > 0) {
                readChannelFully(channel, ByteBuffer.wrap(tailBytes), size - tailLen)
            }
        }
        val headText = String(headBytes, Charsets.ISO_8859_1)
        val tailText = if (tailLen > 0) String(tailBytes, Charsets.ISO_8859_1) else ""
        require(headText.take(1024).contains("%PDF-")) { "不是有效的 PDF 文件" }

        val metaText = tailText + "\n" + headText
        val pdfTitle = extractPdfMetadataField(metaText, "Title")
            ?: extractXmpField(metaText, "dc:title")
        val pdfAuthor = extractPdfMetadataField(metaText, "Author")
            ?: extractXmpField(metaText, "dc:creator")

        val pageCount = countPdfPages(file)
        val title = pdfTitle?.trim()?.takeIf { it.isNotEmpty() } ?: fileTitle
        val author = pdfAuthor?.trim()?.takeIf { it.isNotEmpty() } ?: fileAuthor
        val badge = if (pageCount != null) "PDF · $pageCount 页" else "PDF"
        val coverSvg = LocalBookParser.generateSvgCover(title, author, badge = badge)
            .toByteArray(StandardCharsets.UTF_8)

        return ParsedBook(
            title = title,
            author = author,
            intro = if (pageCount != null) "PDF 固定版式文档（共 $pageCount 页）" else "PDF 固定版式文档",
            coverBytes = coverSvg,
            coverContentType = "image/svg+xml",
            chapters = listOf(
                ParsedChapter(
                    title = if (pageCount != null) "全书（共 $pageCount 页）" else "全书（PDF）",
                    content = if (pageCount != null) {
                        "PDF 固定版式文档，共 $pageCount 页。请在 Web PDF 阅读器或 Kindle KOReader 中查看原文件。"
                    } else {
                        "PDF 固定版式文档。请在 Web PDF 阅读器或 Kindle KOReader 中查看原文件。"
                    },
                ),
            ),
            pageCount = pageCount,
        )
    }

    private fun readChannelFully(channel: java.nio.channels.SeekableByteChannel, buf: ByteBuffer, position: Long) {
        channel.position(position)
        while (buf.hasRemaining()) {
            val n = channel.read(buf)
            if (n <= 0) break
        }
    }

    /**
     * 全文件流式解析 PDF 页数：
     * 1. 遍历整个文件查找所有 `/Type /Pages` 字典中的 `/Count N` 并取全局最大值（覆盖根节点位于文件中部的情况）。
     * 2. 扫描整个文件中的 `/ObjStm` 压缩对象流，解压后提取 `/Type /Pages /Count` 与 `/Type /Page` 叶子计数。
     * 3. 同步以精确全局偏移去重统计非压缩 `/Type /Page` 叶子页数（避免跨块重叠区域重复计数或 `/Pages` 被切分误判）。
     * 4. 若文档加密或存在无法解压的对象流导致无法确认总页数，则返回 `null`（页数未知）而非输出局部截断值。
     */
    private fun countPdfPages(file: Path): Int? {
        // 负向前瞻排除间接对象引用（如 `/Count 12 0 R`），避免把对象编号误当作总页数
        val pagesRegex = Regex(
            """/Type\s*/Pages\b[^>]{0,4096}?/Count\s+(\d+)(?!\s+\d+\s+R\b)|/Count\s+(\d+)(?!\s+\d+\s+R\b)[^>]{0,4096}?/Type\s*/Pages\b""",
        )
        val indirectCountRegex = Regex(
            """/Type\s*/Pages\b[^>]{0,4096}?/Count\s+\d+\s+\d+\s+R\b|/Count\s+\d+\s+\d+\s+R\b[^>]{0,4096}?/Type\s*/Pages\b""",
        )
        val pageLeafRegex = Regex("""/Type\s*/Page(?![a-zA-Z])""")
        val eofRegex = Regex("""%%EOF""")
        val fileSize = runCatching { Files.size(file) }.getOrDefault(0L)
        if (fileSize <= 0L) return null

        var maxPagesCount = 0
        var plainLeafCount = 0
        var objStmLeafCount = 0
        var unreadableObjStmCount = 0
        var objStmTruncated = false
        var sawEncrypt = false
        var sawIndirectCount = false
        var eofCount = 0
        var lastCountedGlobalEnd = -1L
        var lastEofGlobalEnd = -1L

        val chunkBuf = ByteArray(256 * 1024)
        var overlap = ""
        var bytesReadSoFar = 0L
        val objStmOffsets = mutableListOf<Long>()

        Files.newInputStream(file).use { input ->
            while (true) {
                val n = input.read(chunkBuf)
                if (n <= 0) break
                val chunkGlobalStart = bytesReadSoFar - overlap.length.toLong()
                bytesReadSoFar += n.toLong()
                val isEof = bytesReadSoFar >= fileSize
                val chunk = overlap + String(chunkBuf, 0, n, Charsets.ISO_8859_1)

                if (!sawEncrypt && chunk.contains("/Encrypt")) {
                    sawEncrypt = true
                }
                if (!sawIndirectCount && indirectCountRegex.containsMatchIn(chunk)) {
                    sawIndirectCount = true
                }

                // 1. 全文件扫描 /Type /Pages /Count（取最大值的幂等操作不怕重叠）
                pagesRegex.findAll(chunk).forEach { match ->
                    val count = (match.groupValues[1].ifEmpty { match.groupValues[2] }).toIntOrNull() ?: 0
                    if (count in 1..100_000 && count > maxPagesCount) maxPagesCount = count
                }

                // 2. 记录 /ObjStm 全局偏移，超过上限时标记截断状态（宁可返回未知页数，绝不误报局部子树页数）
                if (chunk.contains("/ObjStm")) {
                    var idx = chunk.indexOf("/ObjStm")
                    while (idx >= 0) {
                        val globalPos = chunkGlobalStart + idx.toLong()
                        if (objStmOffsets.isEmpty() || globalPos > objStmOffsets.last()) {
                            if (objStmOffsets.size < 256) {
                                objStmOffsets.add(globalPos)
                            } else {
                                objStmTruncated = true
                                break
                            }
                        }
                        idx = chunk.indexOf("/ObjStm", idx + 7)
                    }
                }

                // 3. 精确全局偏移去重统计 /Type /Page 叶子与 %%EOF 次数
                val safeLastExclusive = if (isEof) chunk.length else (chunk.length - 1).coerceAtLeast(0)
                pageLeafRegex.findAll(chunk).forEach { match ->
                    if (match.range.last < safeLastExclusive) {
                        val globalEnd = chunkGlobalStart + match.range.last.toLong()
                        if (globalEnd > lastCountedGlobalEnd) {
                            plainLeafCount++
                            lastCountedGlobalEnd = globalEnd
                        }
                    }
                }
                eofRegex.findAll(chunk).forEach { match ->
                    val globalEnd = chunkGlobalStart + match.range.last.toLong()
                    if (globalEnd > lastEofGlobalEnd) {
                        eofCount++
                        lastEofGlobalEnd = globalEnd
                    }
                }

                overlap = if (chunk.length > 4096) chunk.takeLast(4096) else chunk
            }
        }

        // 解压所有发现的 /ObjStm 流
        if (objStmOffsets.isNotEmpty()) {
            Files.newByteChannel(file).use { channel ->
                for (pos in objStmOffsets) {
                    val windowLen = (fileSize - pos).coerceAtMost(4L * 1024 * 1024 + 1024L).toInt()
                    if (windowLen <= 16) continue
                    val raw = ByteArray(windowLen)
                    readChannelFully(channel, ByteBuffer.wrap(raw), pos)
                    val window = String(raw, Charsets.ISO_8859_1)
                    val streamMarker = window.indexOf("stream")
                    if (streamMarker < 0 || streamMarker > 2048) {
                        unreadableObjStmCount++
                        continue
                    }
                    val endMarker = window.indexOf("endstream", streamMarker + 6)
                    if (endMarker < 0) {
                        unreadableObjStmCount++
                        continue
                    }
                    var dataStart = streamMarker + 6
                    if (dataStart < endMarker && window[dataStart] == '\r') dataStart++
                    if (dataStart < endMarker && window[dataStart] == '\n') dataStart++
                    if (endMarker <= dataStart || endMarker - dataStart > 4 * 1024 * 1024) {
                        unreadableObjStmCount++
                        continue
                    }
                    val inflated = runCatching {
                        val out = BoundedByteArrayOutputStream(8L * 1024 * 1024, "PDF ObjStm")
                        inflateZlibInto(raw, dataStart, endMarker - dataStart, out)
                        String(out.toByteArray(), Charsets.ISO_8859_1)
                    }.getOrNull()
                    if (inflated == null) {
                        unreadableObjStmCount++
                        continue
                    }
                    if (!sawIndirectCount && indirectCountRegex.containsMatchIn(inflated)) {
                        sawIndirectCount = true
                    }
                    pagesRegex.findAll(inflated).forEach { match ->
                        val count = (match.groupValues[1].ifEmpty { match.groupValues[2] }).toIntOrNull() ?: 0
                        if (count in 1..100_000 && count > maxPagesCount) maxPagesCount = count
                    }
                    objStmLeafCount += pageLeafRegex.findAll(inflated).count()
                }
            }
        }

        val totalLeaves = plainLeafCount + objStmLeafCount
        // 存在加密、间接 /Count 引用、不可读 /ObjStm、/ObjStm 截断或增量更新（多 %%EOF）时统一返回 null（页数未知）：
        // 增量更新后删除页面的 PDF 往往在旧修订中保留更高的旧 `/Count`，全局扫描无法在未解析最新 xref/Root 时确认页数。
        if (sawEncrypt || sawIndirectCount || unreadableObjStmCount > 0 || objStmTruncated || eofCount > 1) {
            return null
        }
        if (maxPagesCount > 0) {
            // 非增量 PDF 中若观测到的叶子数明显超过最大 /Count，说明根页面树可能未被完整捕获，宁可返回页数未知
            if (totalLeaves > maxPagesCount) return null
            return maxPagesCount
        }
        return totalLeaves.takeIf { it > 0 }
    }

    private fun extractPdfMetadataField(text: String, key: String): String? {
        // 括号字符串：/Title (xxx)
        val parenRegex = Regex("""/$key\s*\(((?:\\.|[^\\)]){1,512})\)""")
        parenRegex.find(text)?.groupValues?.getOrNull(1)?.let { raw ->
            decodePdfLiteralString(raw)?.takeIf { it.isNotBlank() }?.let { return it }
        }
        // 十六进制字符串：/Title <FEFF...>
        val hexRegex = Regex("""/$key\s*<([0-9A-Fa-f\s]{2,1024})>""")
        hexRegex.find(text)?.groupValues?.getOrNull(1)?.let { hex ->
            decodePdfHexString(hex)?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return null
    }

    private fun decodePdfLiteralString(raw: String): String? {
        val out = ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '\\' && i + 1 < raw.length) {
                i++
                when (val next = raw[i]) {
                    'n' -> out.write('\n'.code)
                    'r' -> out.write('\r'.code)
                    't' -> out.write('\t'.code)
                    'b' -> out.write('\b'.code)
                    'f' -> out.write(0x0C)
                    '(', ')', '\\' -> out.write(next.code)
                    in '0'..'7' -> {
                        var oct = next - '0'
                        var digits = 1
                        while (digits < 3 && i + 1 < raw.length && raw[i + 1] in '0'..'7') {
                            i++
                            oct = oct * 8 + (raw[i] - '0')
                            digits++
                        }
                        out.write(oct and 0xFF)
                    }
                    '\r', '\n' -> Unit
                    else -> out.write(next.code)
                }
            } else {
                out.write(ch.code and 0xFF)
            }
            i++
        }
        return decodePdfBytes(out.toByteArray())
    }

    private fun decodePdfHexString(rawHex: String): String? {
        val clean = rawHex.filter { !it.isWhitespace() }
        if (clean.isEmpty()) return null
        val padded = if (clean.length % 2 == 1) clean + "0" else clean
        val bytes = ByteArray(padded.length / 2) { idx ->
            padded.substring(idx * 2, idx * 2 + 2).toInt(16).toByte()
        }
        return decodePdfBytes(bytes)
    }

    private fun decodePdfBytes(bytes: ByteArray): String? {
        if (bytes.isEmpty()) return null
        return when {
            bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte() ->
                String(bytes, 2, bytes.size - 2, StandardCharsets.UTF_16BE)
            bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte() ->
                String(bytes, 2, bytes.size - 2, StandardCharsets.UTF_16LE)
            bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte() ->
                String(bytes, 3, bytes.size - 3, StandardCharsets.UTF_8)
            else -> runCatching {
                LocalBookParser.decodeText(bytes)
            }.getOrElse { String(bytes, Charsets.ISO_8859_1) }
        }.trim('\u0000', ' ', '\r', '\n').takeIf { it.isNotBlank() }
    }

    private fun extractXmpField(text: String, tag: String): String? {
        val regex = Regex("""<$tag\b[^>]*>[\s\S]{0,400}?<rdf:li[^>]*>([^<]{1,256})</rdf:li>""")
        return regex.find(text)?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotBlank() }
    }

    /**
     * CBZ / CBR 漫画归档解析器：
     * - 校验并列出归档内所有图片（自然排序），提取第一页作为封面。
     * - 同时提供按页读取单张图片的能力供 Web 漫画阅读器直接浏览。
     */
    fun parseComicArchive(filename: String, file: Path, ext: String): ParsedBook {
        val (fileTitle, fileAuthor) = LocalBookParser.extractTitleAndAuthorFromFilename(filename)
        val entries = listComicImageEntries(file, ext)
        require(entries.isNotEmpty()) { "漫画归档中未找到有效图片（支持 JPG / PNG / WebP / GIF / BMP）" }

        val firstPage = readComicPageBytes(file, ext, 0)
        val coverBytes: ByteArray
        val coverContentType: String
        if (firstPage != null && firstPage.first.isNotEmpty()) {
            coverBytes = firstPage.first
            coverContentType = firstPage.second
        } else {
            coverBytes = LocalBookParser.generateSvgCover(fileTitle, fileAuthor, badge = "${ext.uppercase()} · ${entries.size} 页")
                .toByteArray(StandardCharsets.UTF_8)
            coverContentType = "image/svg+xml"
        }

        return ParsedBook(
            title = fileTitle,
            author = fileAuthor,
            intro = "本地漫画归档（${ext.uppercase()}，共 ${entries.size} 页）",
            coverBytes = coverBytes,
            coverContentType = coverContentType,
            chapters = listOf(
                ParsedChapter(
                    title = "全书（共 ${entries.size} 页）",
                    content = "本地漫画归档，共 ${entries.size} 页。请在 Web 漫画阅读器或 Kindle KOReader 中阅读。",
                ),
            ),
            pageCount = entries.size,
        )
    }

    fun listComicImageEntries(file: Path, ext: String, versionKey: String? = null): List<String> {
        val norm = LocalBookFormats.normalizeExtension(ext) ?: return emptyList()
        val cacheKey = if (!versionKey.isNullOrBlank()) {
            "$norm:$versionKey"
        } else {
            val size = runCatching { Files.size(file) }.getOrDefault(0L)
            val mtime = runCatching { Files.getLastModifiedTime(file).toMillis() }.getOrDefault(0L)
            "$norm:${file.toAbsolutePath().normalize()}:$size:$mtime"
        }
        comicIndexCache[cacheKey]?.let { return it }

        // 合并并发首次索引构建请求，并纳入 comicExtractSemaphore 并发预算，避免大型 CBR 被同时扫描多次
        val mine = CompletableFuture<List<String>>()
        val existing = inFlightComicIndex.putIfAbsent(cacheKey, mine)
        if (existing != null) {
            return try {
                existing.get()
            } catch (e: ExecutionException) {
                throw (e.cause ?: e)
            }
        }
        try {
            comicIndexCache[cacheKey]?.let { cached ->
                mine.complete(cached)
                return cached
            }
            comicExtractSemaphore.acquire()
            val sorted = try {
                if (norm == "cbz" || isZipFile(file)) {
                    ZipFile(file.toFile()).use { zip ->
                        val list = mutableListOf<String>()
                        var count = 0
                        var totalDeclaredExpanded = 0L
                        val enumeration = zip.entries()
                        while (enumeration.hasMoreElements()) {
                            val entry = enumeration.nextElement()
                            count++
                            require(count <= LocalBookFormats.MAX_ZIP_ENTRIES) { "归档条目数超过安全上限" }
                            if (!entry.isDirectory) {
                                val declaredSize = entry.size
                                if (declaredSize >= 0L) {
                                    require(declaredSize <= LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES) {
                                        "CBZ 单页图片体积超出安全上限（${LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES / 1024 / 1024} MiB）"
                                    }
                                    totalDeclaredExpanded += declaredSize
                                    require(totalDeclaredExpanded <= LocalBookFormats.MAX_ZIP_EXPANDED_BYTES) {
                                        "CBZ 归档解压总体积超出安全上限（${LocalBookFormats.MAX_ZIP_EXPANDED_BYTES / 1024 / 1024} MiB）"
                                    }
                                }
                                if (isComicImageName(entry.name)) {
                                    list.add(entry.name)
                                }
                            }
                        }
                        list.sortedWith(NATURAL_PATH_COMPARATOR)
                    }
                } else if (norm == "cbr") {
                    Archive(file.toFile()).use { archive ->
                        val list = mutableListOf<String>()
                        var count = 0
                        var totalDeclaredExpanded = 0L
                        for (header in archive.fileHeaders) {
                            count++
                            require(count <= LocalBookFormats.MAX_ZIP_ENTRIES) { "归档条目数超过安全上限" }
                            if (header.isEncrypted) {
                                error("不支持加密的 CBR 漫画归档")
                            }
                            if (!header.isDirectory) {
                                val declaredSize = header.fullUnpackSize
                                if (declaredSize > 0L) {
                                    require(declaredSize <= LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES) {
                                        "CBR 单页图片体积超出安全上限（${LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES / 1024 / 1024} MiB）"
                                    }
                                    totalDeclaredExpanded += declaredSize
                                    require(totalDeclaredExpanded <= LocalBookFormats.MAX_ZIP_EXPANDED_BYTES) {
                                        "CBR 归档解压总体积超出安全上限（${LocalBookFormats.MAX_ZIP_EXPANDED_BYTES / 1024 / 1024} MiB）"
                                    }
                                }
                                val name = header.fileName
                                if (isComicImageName(name)) {
                                    list.add(name)
                                }
                            }
                        }
                        list.sortedWith(NATURAL_PATH_COMPARATOR)
                    }
                } else {
                    emptyList()
                }
            } finally {
                comicExtractSemaphore.release()
            }
            comicIndexCache[cacheKey] = sorted
            mine.complete(sorted)
            return sorted
        } catch (t: Throwable) {
            mine.completeExceptionally(t)
            throw t
        } finally {
            inFlightComicIndex.remove(cacheKey, mine)
        }
    }

    fun readComicPageBytes(file: Path, ext: String, pageIndex: Int, versionKey: String? = null): Pair<ByteArray, String>? {
        if (pageIndex < 0) return null
        val entries = listComicImageEntries(file, ext, versionKey)
        val targetName = entries.getOrNull(pageIndex) ?: return null
        val norm = LocalBookFormats.normalizeExtension(ext) ?: return null
        comicExtractSemaphore.acquire()
        return try {
            if (norm == "cbz" || isZipFile(file)) {
                ZipFile(file.toFile()).use { zip ->
                    val entry = zip.getEntry(targetName) ?: return null
                    val bytes = zip.getInputStream(entry).use { readBoundedBytes(it, LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES) }
                    val mime = detectImageMime(bytes) ?: mimeByImageExt(targetName)
                    bytes to mime
                }
            } else if (norm == "cbr") {
                Archive(file.toFile()).use { archive ->
                    val header = archive.fileHeaders.firstOrNull { it.fileName == targetName } ?: return null
                    val out = BoundedByteArrayOutputStream(LocalBookFormats.MAX_ZIP_SINGLE_ENTRY_BYTES, "单页漫画图片")
                    archive.extractFile(header, out)
                    val bytes = out.toByteArray()
                    val mime = detectImageMime(bytes) ?: mimeByImageExt(targetName)
                    bytes to mime
                }
            } else {
                null
            }
        } finally {
            comicExtractSemaphore.release()
        }
    }

    private fun isZipFile(file: Path): Boolean {
        val header = ByteArray(4)
        Files.newInputStream(file).use { input ->
            if (input.read(header) < 4) return false
        }
        return header[0] == 0x50.toByte() && header[1] == 0x4B.toByte() &&
            ((header[2] == 0x03.toByte() && header[3] == 0x04.toByte()) ||
                (header[2] == 0x05.toByte() && header[3] == 0x06.toByte()))
    }

    private fun isComicImageName(name: String): Boolean {
        val normalized = name.replace('\\', '/')
        if (normalized.startsWith("__MACOSX/") || normalized.contains("/__MACOSX/")) return false
        val base = normalized.substringAfterLast('/')
        if (base.isBlank() || base.startsWith(".")) return false
        val ext = base.substringAfterLast('.', "").lowercase()
        return ext in IMAGE_EXTENSIONS
    }

    private fun mimeByImageExt(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
        "png" -> "image/png"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        "bmp" -> "image/bmp"
        else -> "image/jpeg"
    }

    fun detectImageMime(bytes: ByteArray): String? {
        if (bytes.size >= 3 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte()) {
            return "image/jpeg"
        }
        if (bytes.size >= 8 && bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() &&
            bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte()
        ) {
            return "image/png"
        }
        if (bytes.size >= 12 &&
            bytes[0] == 'R'.code.toByte() && bytes[1] == 'I'.code.toByte() &&
            bytes[2] == 'F'.code.toByte() && bytes[3] == 'F'.code.toByte() &&
            bytes[8] == 'W'.code.toByte() && bytes[9] == 'E'.code.toByte() &&
            bytes[10] == 'B'.code.toByte() && bytes[11] == 'P'.code.toByte()
        ) {
            return "image/webp"
        }
        if (bytes.size >= 6 &&
            bytes[0] == 'G'.code.toByte() && bytes[1] == 'I'.code.toByte() && bytes[2] == 'F'.code.toByte()
        ) {
            return "image/gif"
        }
        if (bytes.size >= 2 && bytes[0] == 'B'.code.toByte() && bytes[1] == 'M'.code.toByte()) {
            return "image/bmp"
        }
        return null
    }

    internal fun readBoundedBytes(input: InputStream, maxBytes: Long): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            total += n
            require(total <= maxBytes) { "压缩包单文件超出安全大小限制（${maxBytes / 1024 / 1024} MiB）" }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    /** 自然排序（让 page2.jpg 排在 page10.jpg 前面） */
    private val NATURAL_PATH_COMPARATOR = Comparator<String> { a, b ->
        val la = a.replace('\\', '/').lowercase()
        val lb = b.replace('\\', '/').lowercase()
        var ia = 0
        var ib = 0
        while (ia < la.length && ib < lb.length) {
            val ca = la[ia]
            val cb = lb[ib]
            if (ca.isDigit() && cb.isDigit()) {
                var naEnd = ia
                while (naEnd < la.length && la[naEnd].isDigit()) naEnd++
                var nbEnd = ib
                while (nbEnd < lb.length && lb[nbEnd].isDigit()) nbEnd++
                val sa = la.substring(ia, naEnd).trimStart('0').ifEmpty { "0" }
                val sb = lb.substring(ib, nbEnd).trimStart('0').ifEmpty { "0" }
                if (sa.length != sb.length) return@Comparator sa.length.compareTo(sb.length)
                val cmp = sa.compareTo(sb)
                if (cmp != 0) return@Comparator cmp
                if ((naEnd - ia) != (nbEnd - ib)) return@Comparator (naEnd - ia).compareTo(nbEnd - ib)
                ia = naEnd
                ib = nbEnd
            } else {
                if (ca != cb) return@Comparator ca.compareTo(cb)
                ia++
                ib++
            }
        }
        la.length.compareTo(lb.length)
    }
}
