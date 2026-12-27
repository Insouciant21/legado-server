package io.legado.server.mobi

import io.legado.server.mobi.entities.FdstHeader
import io.legado.server.mobi.entities.Fragment
import io.legado.server.mobi.entities.KF8Pos
import io.legado.server.mobi.entities.KF8Resource
import io.legado.server.mobi.entities.KF8Section
import io.legado.server.mobi.entities.MobiEntryHeaders
import io.legado.server.mobi.entities.NCX
import io.legado.server.mobi.entities.Skeleton
import io.legado.server.mobi.entities.TOC
import io.legado.server.mobi.utils.readString
import io.legado.server.mobi.utils.readUInt32
import java.nio.ByteBuffer
import java.util.Locale

/**
 * Kindle Format 8 Book
 */
@Suppress("SpellCheckingInspection")
class KF8Book(
    pdbFile: PDBFile,
    headers: MobiEntryHeaders,
    kf8BoundaryOffset: Int,
    resourceStart: Int
) : MobiBook(pdbFile, headers, kf8BoundaryOffset, resourceStart) {

    private var fdstTableStarts: IntArray? = null
    private var fdstTableEnds: IntArray? = null
    private lateinit var skelTable: List<Skeleton>
    private lateinit var fragTable: List<Fragment>
    private var kf8 = headers.kf8!!
    lateinit var sections: List<KF8Section>
    lateinit var sectionIdMap: LinkedHashMap<Int, ArrayList<TOC>>

    init {
        readFdstTable()
        readSkelTable()
        readFragTable()
        processSections()
        processNCX()
        processSectionsMap()
    }

    /**
     * 建立 section id -> toc 的 map
     */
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

    fun parsePosURI(href: String): KF8Pos? {
        val match = kindlePosRegex.find(href) ?: return null
        val fid = match.groupValues[1].toInt(32)
        val off = match.groupValues[2].toInt(32)
        return KF8Pos(fid, off)
    }

    private fun parseResourceURI(href: String): KF8Resource? {
        val match = kindleResourceRegex.find(href) ?: return null
        val resourceType = match.groupValues[1]
        val id = match.groupValues[2].toInt(32)
        val type = match.groupValues[3]
        return KF8Resource(resourceType, id, type)
    }

    fun getResourceByHref(href: String): ByteArray? {
        val resource = parseResourceURI(href) ?: return null
        if (resource.resourceType == "flow") return null
        return getResource(resource.id - 1).array()
    }

    fun getSectionByHref(href: String): KF8Section? {
        val index = getIndexByHref(href)
        return sections.getOrNull(index)
    }

    /** 提取 `href` 所在 section 中位于 `href` 之前的前置正文，覆盖跨 section 章节与首目录项前的文本。 */
    fun getTextBeforeHref(href: String): String {
        val targetPos = parsePosURI(href) ?: return ""
        if (targetPos.offset < 0) return ""
        val index = getIndexByFID(targetPos.fid)
        if (index !in sections.indices) return ""
        val section = sections[index]
        val firstFrag = section.frags.firstOrNull() ?: return ""
        if (targetPos.fid == firstFrag.index && targetPos.offset == 0) return ""
        return getTextByHref(makePosURI(firstFrag.index, 0), href)
    }

    private fun getIndexByHref(href: String): Int {
        val pos = parsePosURI(href) ?: return -1
        return getIndexByFID(pos.fid)
    }

    private fun getIndexByFID(fid: Int): Int {
        return sections.indexOfFirst {
            it.frags.any { frag ->
                frag.index == fid
            }
        }
    }

    fun getTextByHref(href: String, nextHref: String?): String {
        val pos = parsePosURI(href) ?: return ""
        val nextPos = nextHref?.takeIf { it.isNotBlank() }?.let(::parsePosURI)
        if (pos.offset < 0 || (nextPos != null && nextPos.offset < 0)) return ""
        val index = getIndexByFID(pos.fid)
        if (index !in sections.indices) return ""
        val nextIndex = if (nextPos != null) getIndexByFID(nextPos.fid) else -1
        val startFid = pos.fid
        val endFid = if (nextPos != null && index == nextIndex) nextPos.fid else Int.MAX_VALUE
        val section = sections[index]
        val skel = section.skeleton
        val droppedFrags = section.frags.filter { it.index < startFid }
        var droppedFragsLength = droppedFrags.sumOf { it.length.toLong() }
        val frags = section.frags.filter { it.index in startFid..endFid }
        if (frags.isEmpty()) return ""
        val lengthLong = skel.length.toLong() + frags.sumOf { it.length.toLong() }
        val lastFragDroppedLength =
            if (nextPos != null && index == nextIndex) (frags.last().length.toLong() - nextPos.offset.toLong()).coerceAtLeast(0L) else 0L
        val outLenLong = lengthLong - pos.offset.toLong() - lastFragDroppedLength
        if (outLenLong <= 0L) return ""
        require(outLenLong <= MAX_MOBI_SECTION_BYTES.toLong()) {
            "KF8 chapter output exceeds ${MAX_MOBI_SECTION_BYTES / 1024 / 1024} MiB limit"
        }
        val outLen = outLenLong.toInt()
        val raw = getRaw(skel.offset, section.length)
        require(skel.length in 0..raw.size && skel.length <= outLen) { "Invalid KF8 skeleton bounds" }
        val skeleton = ByteArray(outLen)
        var leftBytes = skeleton.size
        raw.copyInto(skeleton, 0, 0, skel.length)
        leftBytes -= skel.length
        for ((i, frag) in frags.withIndex()) {
            val isFirstFrag = i == 0
            val isLastFrag = i == frags.lastIndex
            val startTrim = if (isFirstFrag) pos.offset.toLong() else 0L
            val endTrim = if (isLastFrag) lastFragDroppedLength else 0L
            val copyLenLong = frag.length.toLong() - startTrim - endTrim
            require(copyLenLong >= 0L) { "Invalid KF8 fragment trim length" }
            val copyLen = copyLenLong.toInt()
            val insertOffsetLong = frag.insertOffset.toLong() - skel.offset.toLong() - droppedFragsLength
            val usedBytes = skeleton.size - leftBytes
            require(insertOffsetLong in 0L..usedBytes.toLong() && usedBytes.toLong() + copyLenLong <= skeleton.size.toLong()) {
                "Invalid KF8 fragment insert offset"
            }
            val insertOffset = insertOffsetLong.toInt()
            val srcStartLong = skel.length.toLong() + frag.offset.toLong() + startTrim
            val srcEndLong = srcStartLong + copyLenLong
            require(srcStartLong in 0L..raw.size.toLong() && srcEndLong in srcStartLong..raw.size.toLong()) {
                "Invalid KF8 fragment source range"
            }
            skeleton.copyInto(
                skeleton,
                insertOffset + copyLen,
                insertOffset,
                usedBytes
            )
            raw.copyInto(
                skeleton,
                insertOffset,
                srcStartLong.toInt(),
                srcEndLong.toInt()
            )
            leftBytes -= copyLen
            if (isFirstFrag) {
                droppedFragsLength += pos.offset.toLong()
            }
        }
        return String(skeleton, charset)
    }

    fun getSectionText(section: KF8Section): String {
        val skel = section.skeleton
        val frags = section.frags
        val length = section.length
        val raw = getRaw(skel.offset, length)
        require(skel.length in 0..raw.size) { "Invalid KF8 skeleton bounds" }
        val skeleton = ByteArray(raw.size)
        var leftBytes = raw.size
        raw.copyInto(skeleton, 0, 0, skel.length)
        leftBytes -= skel.length
        for (frag in frags) {
            require(frag.length >= 0) { "Invalid KF8 fragment length" }
            val usedBytes = skeleton.size - leftBytes
            val insertOffsetLong = frag.insertOffset.toLong() - skel.offset.toLong()
            require(insertOffsetLong in 0L..usedBytes.toLong() && usedBytes.toLong() + frag.length.toLong() <= skeleton.size.toLong()) {
                "Invalid KF8 section insert offset"
            }
            val insertOffset = insertOffsetLong.toInt()
            val srcStartLong = skel.length.toLong() + frag.offset.toLong()
            val srcEndLong = srcStartLong + frag.length.toLong()
            require(srcStartLong in 0L..raw.size.toLong() && srcEndLong in srcStartLong..raw.size.toLong()) {
                "Invalid KF8 section fragment source range"
            }
            skeleton.copyInto(
                skeleton,
                insertOffset + frag.length,
                insertOffset,
                usedBytes
            )
            raw.copyInto(skeleton, insertOffset, srcStartLong.toInt(), srcEndLong.toInt())
            leftBytes -= frag.length
        }
        return String(skeleton, charset)
    }

    private fun getRaw(offset: Int, len: Int): ByteArray = readTextRange(offset, len)

    private fun processNCX() {
        val ncx = runCatching { getNCX() }.getOrNull() ?: return
        fun fmap(item: NCX, depth: Int): TOC {
            require(depth <= MAX_TOC_DEPTH) { "KF8 NCX nesting depth exceeds limit" }
            val pos = item.pos
            require(pos != null && pos.size >= 2) { "KF8 NCX entry missing position" }
            val fid = pos[0]
            val off = pos[1]
            val href = makePosURI(fid, off)
            return TOC(item.label, href, item.children?.map { fmap(it, depth + 1) })
        }
        toc = runCatching { ncx.map { fmap(it, 0) } }.getOrNull()
    }

    private fun makePosURI(fid: Int, off: Int): String {
        val encodedFid = fid.toString(32).uppercase(Locale.ROOT).padStart(4, '0')
        val encodedOff = off.toString(32).uppercase(Locale.ROOT).padStart(10, '0')
        return "kindle:pos:fid:$encodedFid:off:$encodedOff"
    }

    private fun processSections() {
        var totalLengthLong = 0L
        sections = skelTable.fold(arrayListOf()) { arr, skel ->
            require(skel.numFrag >= 0 && skel.length >= 0 && skel.offset >= 0) {
                "Invalid KF8 skeleton entry"
            }
            val last = arr.lastOrNull()
            val index = arr.size
            val fragStart = last?.fragEnd ?: 0
            val fragEndLong = fragStart.toLong() + skel.numFrag.toLong()
            require(fragEndLong in fragStart.toLong()..fragTable.size.toLong()) {
                "KF8 skeleton fragment range out of bounds"
            }
            val fragEnd = fragEndLong.toInt()
            val frags = fragTable.slice(fragStart..<fragEnd)
            var sectionLengthLong = skel.length.toLong()
            for (frag in frags) {
                require(frag.length >= 0) { "Invalid KF8 fragment length" }
                sectionLengthLong += frag.length.toLong()
            }
            require(sectionLengthLong in 0L..MAX_MOBI_SECTION_BYTES.toLong()) {
                "KF8 section length exceeds ${MAX_MOBI_SECTION_BYTES / 1024 / 1024} MiB limit"
            }
            totalLengthLong += sectionLengthLong
            require(totalLengthLong <= MAX_MOBI_TOTAL_TEXT_BYTES) {
                "KF8 total section size exceeds ${MAX_MOBI_TOTAL_TEXT_BYTES / 1024 / 1024} MiB limit"
            }
            val href = frags.firstOrNull()?.let { makePosURI(it.index, 0) } ?: ""
            val section = KF8Section(index, skel, frags, fragEnd, sectionLengthLong.toInt(), totalLengthLong.toInt(), href)
            last?.next = section
            arr.add(section)
            arr
        }
    }

    private fun readFragTable() {
        val fragData = getIndexData(kf8.frag)
        fragTable = fragData.table.map { indexEntry ->
            val tagMap = indexEntry.tagMap
            Fragment(
                indexEntry.label.toInt(),
                fragData.cncx[tagMap[2]!!.tagValues[0]] ?: "",
                tagMap[4]!!.tagValues[0],
                tagMap[6]!!.tagValues[0],
                tagMap[6]!!.tagValues[1]
            )
        }
    }

    private fun readSkelTable() {
        skelTable = getIndexData(kf8.skel).table.mapIndexed { index, indexEntry ->
            val tagMap = indexEntry.tagMap
            Skeleton(
                index,
                indexEntry.label,
                tagMap[1]!!.tagValues[0],
                tagMap[6]!!.tagValues[0],
                tagMap[6]!!.tagValues[1],
            )
        }
    }

    private fun readFdstTable() {
        try {
            val fdstBuffer = getRecord(kf8.fdst)
            val fdstHeader = readFdstHeader(fdstBuffer)
            val numEntries = fdstHeader.numEntries
            require(numEntries in 0..1_000_000 && 12L + numEntries.toLong() * 8L <= fdstBuffer.limit().toLong()) {
                "Invalid FDST entry count: $numEntries"
            }
            fdstTableStarts = IntArray(numEntries)
            fdstTableEnds = IntArray(numEntries)
            fdstBuffer.position(12)
            for (i in 0..<numEntries) {
                fdstTableStarts!![i] = fdstBuffer.readUInt32()
                fdstTableEnds!![i] = fdstBuffer.readUInt32()
            }
        } catch (_: Exception) {
            // Fall back when FDST table is absent or malformed.
        }
    }

    private fun readFdstHeader(buffer: ByteBuffer): FdstHeader {
        val magic = buffer.readString(0, 4)
        if (magic != "FDST") error("Missing FDST record")
        val numEntries = buffer.readUInt32(8)
        return FdstHeader(magic, numEntries)
    }

    companion object {
        val kindlePosRegex = "kindle:pos:fid:(\\w+):off:(\\w+)".toRegex()
        val kindleResourceRegex =
            "kindle:(flow|embed):(\\w+)(?:\\?mime=(\\w+/[-+.\\w]+))?".toRegex()
    }

}
