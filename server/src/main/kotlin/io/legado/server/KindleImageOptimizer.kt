package io.legado.server

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.awt.Color
import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam
import javax.imageio.stream.ImageInputStream
import kotlin.math.roundToInt

/**
 * Optimizes embedded images exclusively for Kindle published EPUBs (`parsed_epub`).
 *
 * Original cached illustrations and WebUI manual EPUB downloads remain untouched.
 * Oversized web-novel illustrations (e.g. 1400x2100 high-bitrate color JPEGs) are
 * orientation-aware downscaled and re-encoded as e-ink-friendly grayscale JPEGs so
 * whole-book EPUBs stay compact and comfortably within Kindle's negotiated artifact limit.
 */
internal object KindleImageOptimizer {

    internal data class Result(val bytes: ByteArray, val contentType: String)

    private const val ILLUSTRATION_MAX_SHORT_SIDE = 960
    private const val ILLUSTRATION_MAX_LONG_SIDE = 1440
    private const val ILLUSTRATION_JPEG_QUALITY = 0.72f
    private const val ILLUSTRATION_SKIP_BYTES = 32 * 1024

    private const val COVER_MAX_SHORT_SIDE = 800
    private const val COVER_MAX_LONG_SIDE = 1200
    private const val COVER_JPEG_QUALITY = 0.78f
    private const val COVER_SKIP_BYTES = 64 * 1024

    // Reject extreme pixel dimensions before allocating a full decoded raster.
    private const val MAX_DECODE_PIXELS = 40_000_000L

    private val decodePermits = Semaphore(Runtime.getRuntime().availableProcessors().coerceIn(2, 4))

    init {
        runCatching {
            if (System.getProperty("java.awt.headless") == null) {
                System.setProperty("java.awt.headless", "true")
            }
        }
    }

    internal suspend fun <T> withPermit(block: suspend () -> T): T = decodePermits.withPermit {
        block()
    }

    suspend fun optimize(
        bytes: ByteArray,
        contentType: String,
        isCover: Boolean = false,
    ): Result = withContext(Dispatchers.Default) {
        optimizeSync(bytes, contentType, isCover)
    }

    internal fun optimizeSync(
        bytes: ByteArray,
        contentType: String,
        isCover: Boolean = false,
    ): Result {
        val actualType = ImageBytes.detectImageContentType(bytes)
            ?: contentType.substringBefore(';').trim().ifEmpty { "image/jpeg" }
        // Preserve GIFs (which may be animated) and vector SVGs untouched.
        if (actualType == "image/gif" || actualType == "image/svg+xml") return Result(bytes, actualType)

        val maxShort = if (isCover) COVER_MAX_SHORT_SIDE else ILLUSTRATION_MAX_SHORT_SIDE
        val maxLong = if (isCover) COVER_MAX_LONG_SIDE else ILLUSTRATION_MAX_LONG_SIDE
        val quality = if (isCover) COVER_JPEG_QUALITY else ILLUSTRATION_JPEG_QUALITY
        val skipBytes = if (isCover) COVER_SKIP_BYTES else ILLUSTRATION_SKIP_BYTES

        return try {
            val encoded = reencode(bytes, maxShort, maxLong, skipBytes, grayscale = !isCover, quality = quality)
            if (encoded != null && encoded.isNotEmpty() && encoded.size < bytes.size) {
                Result(encoded, "image/jpeg")
            } else {
                Result(bytes, actualType)
            }
        } catch (_: Exception) {
            // Never fail EPUB export on an unusual or malformed image; keep original bytes.
            Result(bytes, actualType)
        }
    }

    private fun reencode(
        bytes: ByteArray,
        maxShort: Int,
        maxLong: Int,
        skipBytes: Int,
        grayscale: Boolean,
        quality: Float,
    ): ByteArray? {
        val iis: ImageInputStream = ImageIO.createImageInputStream(ByteArrayInputStream(bytes)) ?: return null
        iis.use { stream ->
            val readers = ImageIO.getImageReaders(stream)
            if (!readers.hasNext()) return null
            val reader = readers.next()
            try {
                reader.input = stream
                val width = reader.getWidth(0)
                val height = reader.getHeight(0)
                if (width <= 0 || height <= 0) return null
                if (width.toLong() * height.toLong() > MAX_DECODE_PIXELS) return null

                val maxW = if (width > height) maxLong else maxShort
                val maxH = if (width > height) maxShort else maxLong
                val fitsBox = width <= maxW && height <= maxH
                if (fitsBox && bytes.size <= skipBytes) return null

                val scale = minOf(1.0, minOf(maxW.toDouble() / width, maxH.toDouble() / height))
                val targetW = (width * scale).roundToInt().coerceAtLeast(1)
                val targetH = (height * scale).roundToInt().coerceAtLeast(1)

                val readParam = reader.defaultReadParam
                // Only subsample when the source is at least 4x larger than the target
                // so Graphics2D BILINEAR still filters 2x-3x downscales cleanly.
                val subsample = (minOf(width / targetW, height / targetH) / 2).coerceAtLeast(1)
                if (subsample > 1) {
                    readParam.setSourceSubsampling(subsample, subsample, 0, 0)
                }
                val source = reader.read(0, readParam) ?: return null
                return encodeJpeg(source, targetW, targetH, grayscale, quality)
            } finally {
                reader.dispose()
            }
        }
    }

    private fun encodeJpeg(
        source: BufferedImage,
        targetW: Int,
        targetH: Int,
        grayscale: Boolean,
        quality: Float,
    ): ByteArray? {
        val imageType = if (grayscale) BufferedImage.TYPE_BYTE_GRAY else BufferedImage.TYPE_INT_RGB
        val destination = BufferedImage(targetW, targetH, imageType)
        val graphics = destination.createGraphics()
        try {
            graphics.color = Color.WHITE
            graphics.fillRect(0, 0, targetW, targetH)
            graphics.setRenderingHint(
                RenderingHints.KEY_INTERPOLATION,
                RenderingHints.VALUE_INTERPOLATION_BILINEAR,
            )
            graphics.drawImage(source, 0, 0, targetW, targetH, null)
        } finally {
            graphics.dispose()
        }

        val writers = ImageIO.getImageWritersByFormatName("jpeg")
        if (!writers.hasNext()) return null
        val writer = writers.next()
        val output = ByteArrayOutputStream(minOf(source.width * source.height / 8, 256 * 1024).coerceAtLeast(8192))
        try {
            ImageIO.createImageOutputStream(output).use { ios ->
                writer.output = ios
                val param = writer.defaultWriteParam
                if (param.canWriteCompressed()) {
                    param.compressionMode = ImageWriteParam.MODE_EXPLICIT
                    param.compressionQuality = quality
                }
                writer.write(null, IIOImage(destination, null, null), param)
            }
        } finally {
            writer.dispose()
        }
        return output.toByteArray()
    }
}
