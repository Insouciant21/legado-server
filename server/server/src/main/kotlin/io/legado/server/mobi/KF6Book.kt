package io.legado.server.mobi

import io.legado.server.mobi.entities.KF6Section
import io.legado.server.mobi.entities.MobiEntryHeaders
import io.legado.server.mobi.entities.NCX
import io.legado.server.mobi.entities.TOC
import java.nio.CharBuffer


/**
 * Kindle Format 6 Book
 */
class KF6Book(
    pdbFile: PDBFile,
    headers: MobiEntryHeaders,
    kf8BoundaryOffset: Int,
    resourceStart: Int
) : MobiBook(pdbFile, headers, kf8BoundaryOffset, resourceStart) {

    lateinit var sections: List<KF6Section>
    lateinit var sectionIdMap: LinkedHashMap<Int, ArrayList<TOC>>

    init {
        processSections()
        processNCX()
        processSectionsMap()
    }

    fun getResourceByHref(href: String): ByteArray? {
        val recindex = href.substringAfter("recindex:").toIntOrNull() ?: return null
        return getResource(recindex - 1).array()
    }

    fun getSectionText(section: KF6Section): String {
        val byteArray = readTextRange(section.start, section.length)
        return String(byteArray, charset)
    }

    fun parseFilepos(href: String?): Int? {
        if (href.isNullOrBlank()) return null
        val raw = href.substringAfter("filepos:", "")
        if (raw.isEmpty()) return null
        return raw.toIntOrNull()?.takeIf { it >= 0 }
    }

    /** 按精确字节区间提取单个 NCX 目录项对应的正文，避免同 section 多章节重复读取整节。 */
    fun getTextByFileposRange(startOffset: Int, endOffset: Int): String {
        val total = totalTextBytes.toInt()
        require(startOffset in 0..total && endOffset in startOffset..total) {
            "KF6 filepos range [$startOffset, $endOffset) out of bounds (total=$total)"
        }
        val length = endOffset - startOffset
        if (length <= 0) return ""
        return String(readTextRange(startOffset, length), charset)
    }

    fun getSectionByHref(href: String): KF6Section? {
        val index = getIndexByHref(href)
        return sections.getOrNull(index)
    }

    private fun processSectionsMap() {
        sectionIdMap = linkedMapOf()
        if (toc == null) {
            return
        }
        fun fmap(item: TOC, depth: Int) {
            if (depth > MAX_TOC_DEPTH) return
            val index = getIndexByHref(item.href)
            if (index == -1) return
            val array = sectionIdMap.getOrPut(index) { arrayListOf() }
            array.add(item)
            item.subitems?.forEach { fmap(it, depth + 1) }
        }
        toc!!.forEach { fmap(it, 0) }
    }

    private fun getIndexByHref(href: String): Int {
        val filepos = href.substringAfter("filepos:").toIntOrNull() ?: return -1
        return sections.indexOfFirst { it.end > filepos }
    }

    private fun processNCX() {
        val ncx = runCatching { getNCX() }.getOrNull() ?: return
        val totalBytes = totalTextBytes
        fun fmap(item: NCX, depth: Int): TOC {
            require(depth <= MAX_TOC_DEPTH) { "KF6 NCX nesting depth exceeds limit" }
            val filepos = item.offset ?: error("KF6 NCX entry missing offset")
            require(filepos >= 0 && filepos.toLong() <= totalBytes) {
                "KF6 NCX offset out of bounds: $filepos (total=$totalBytes)"
            }
            val href = "filepos:${filepos.toString().padStart(10, '0')}"
            return TOC(item.label, href, item.children?.map { fmap(it, depth + 1) })
        }
        toc = runCatching { ncx.map { fmap(it, 0) } }.getOrNull()
    }

    private fun processSections() {
        val sections = arrayListOf<KF6Section>()
        val pattern = mbpPagebreakRegex.toPattern()
        val inputStream = getTextRecordInputStream()
        val available = totalTextBytes.toInt()
        if (available <= 0) {
            this.sections = emptyList()
            return
        }
        val reader = inputStream.reader(Charsets.ISO_8859_1)
        var buffer = CharBuffer.allocate(4096)
        val initialRead = reader.read(buffer)
        if (initialRead == -1) {
            this.sections = emptyList()
            return
        }
        buffer.flip()
        val matcher = pattern.matcher(buffer)
        var droppedOffset = 0
        var nextStart = 0
        var position = 0
        while (true) {
            if (!matcher.find()) {
                val limit = buffer.limit()
                // 计算需要保留到下一次扫描的最早起点：只有位于最后一个 '>' 之后的 '<' 才可能是跨缓冲区的 <mbp:pagebreak...>
                var lastGt = position - 1
                for (i in (limit - 1) downTo position) {
                    if (buffer.get(i) == '>') {
                        lastGt = i
                        break
                    }
                }
                var keepFrom = limit
                for (i in (lastGt + 1) until limit) {
                    if (buffer.get(i) == '<') {
                        keepFrom = i
                        break
                    }
                }
                // 超过 64 KiB 仍未闭合的 '<' 不可能是合法分页符，直接丢弃避免缓冲区无限膨胀
                if (keepFrom == 0 && limit == buffer.capacity() && buffer.capacity() >= 65536) {
                    keepFrom = limit
                }
                if (keepFrom > 0) {
                    buffer.position(keepFrom)
                    buffer.compact()
                    droppedOffset += keepFrom
                    position = 0
                } else if (limit == buffer.capacity()) {
                    buffer.position(0)
                    val newBuf = CharBuffer.allocate(buffer.capacity() * 2)
                    newBuf.put(buffer)
                    buffer = newBuf
                    position = 0
                } else {
                    // keepFrom == 0 且 limit < capacity：直接在 [limit, capacity) 继续追加读取
                    buffer.position(limit)
                    buffer.limit(buffer.capacity())
                }
                var read = 0
                while (read == 0) {
                    if (!buffer.hasRemaining()) {
                        error("KF6 scan buffer has no writable space")
                    }
                    read = reader.read(buffer)
                }
                if (read == -1) {
                    break
                }
                buffer.flip()
                matcher.reset(buffer)
            } else {
                val last = sections.lastOrNull()
                val index = sections.size
                val start = nextStart
                val end = matcher.start() + droppedOffset
                nextStart = matcher.end() + droppedOffset
                position = matcher.end()
                val length = end - start
                val href = "filepos:${start.toString().padStart(10, '0')}"
                val section = KF6Section(index, start, end, length, href)
                last?.next = section
                sections.add(section)
            }
        }
        if (available > nextStart) {
            val last = sections.lastOrNull()
            val index = sections.size
            val start = nextStart
            val length = available - start
            val href = "filepos:${start.toString().padStart(10, '0')}"
            val section = KF6Section(index, start, available, length, href)
            last?.next = section
            sections.add(section)
        }
        this.sections = sections
    }

    companion object {
        val mbpPagebreakRegex = "(?i)<\\s*(?:mbp:)?pagebreak[^>]*>".toRegex()
    }

}
