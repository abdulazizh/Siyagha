package com.siyagha.seller

import android.graphics.Rect
import androidx.camera.core.ImageProxy
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.common.BitArray
import com.google.zxing.oned.Code128Reader
import com.google.zxing.ReaderException
import java.util.EnumMap
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/**
 * ZXing frame decoder shared by the pairing QR scanner and the seller barcode
 * scanner. All calls happen on the single CameraX analysis thread.
 *
 * The Y plane is rotated to the upright orientation first. For product labels
 * (Code 128) the fast path does not rely on ZXing's horizontal row scan:
 * instead it samples straight lines through the viewfinder window at many
 * angles (0..165 degrees in 15 degree steps). Each sampled line is fed directly
 * to Code128Reader, so a label is read at almost any in-plane angle — sideways,
 * upside down or diagonal — from the very first frame, without rotating or
 * binarizing the whole image for every angle. ZXing's full reader stays as a
 * slower fallback for other symbologies and for deep/large labels.
 */
class FrameDecoder {

    enum class Profile { QR, BARCODE }

    private val reader = MultiFormatReader()
    private val labelReader = Code128Reader()

    private var yBuffer = ByteArray(0)
    private var rotatedBuffer = ByteArray(0)
    private var uprightData: ByteArray = yBuffer
    private var uprightWidth = 0
    private var uprightHeight = 0
    private var frameIndex = 0

    private var lineSamples = IntArray(0)
    private var lineRow = BitArray(1024)

    private val qrFormats = listOf(BarcodeFormat.QR_CODE)
    // Siyagha labels are Code 128. The UPC/EAN readers are much more lenient
    // and can misread a slightly blurred Code 128 as an unrelated 8/13-digit
    // number, so Code 128 is always tried first and on its own; other formats
    // are a slower fallback that MainActivity confirms over two frames.
    private val code128Formats = listOf(BarcodeFormat.CODE_128)
    private val fallbackBarcodeFormats = code128Formats + listOf(
        BarcodeFormat.CODE_39,
        BarcodeFormat.CODE_93,
        BarcodeFormat.ITF,
        BarcodeFormat.CODABAR,
        BarcodeFormat.EAN_13,
        BarcodeFormat.EAN_8,
        BarcodeFormat.UPC_A,
        BarcodeFormat.UPC_E
    )

    private val qrRoiHints = hints(qrFormats, tryHarder = false, alsoInverted = false)
    private val qrFastHints = hints(qrFormats, tryHarder = false, alsoInverted = true)
    private val qrDeepHints = hints(qrFormats, tryHarder = true, alsoInverted = true)
    private val code128Hints = hints(code128Formats, tryHarder = false, alsoInverted = false)
    private val barcodeFallbackHints = hints(fallbackBarcodeFormats, tryHarder = false, alsoInverted = false)
    private val barcodeDeepHints = hints(fallbackBarcodeFormats, tryHarder = true, alsoInverted = true)

    // Angles tried for Code 128. Horizontal/vertical first (the common case),
    // then diagonals; 180 degrees is covered by reading each line backwards.
    private val baseAngles = floatArrayOf(
        0f, 90f, 15f, 105f, 30f, 120f, 45f, 135f, 60f, 150f, 75f, 165f
    )
    private val codeAngles = baseAngles + baseAngles.map { it + 7.5f }.toFloatArray()
    private val angleDx = FloatArray(codeAngles.size) {
        cos(Math.toRadians(codeAngles[it].toDouble())).toFloat()
    }
    private val angleDy = FloatArray(codeAngles.size) {
        sin(Math.toRadians(codeAngles[it].toDouble())).toFloat()
    }
    private val fastOffsets = floatArrayOf(0f, -0.17f, 0.17f, -0.34f, 0.34f)

    data class ScanResult(val text: String, val format: BarcodeFormat)

    private fun hints(
        formats: List<BarcodeFormat>,
        tryHarder: Boolean,
        alsoInverted: Boolean
    ): Map<DecodeHintType, Any> {
        val map = EnumMap<DecodeHintType, Any>(DecodeHintType::class.java)
        map[DecodeHintType.POSSIBLE_FORMATS] = formats
        if (tryHarder) map[DecodeHintType.TRY_HARDER] = true
        if (alsoInverted) map[DecodeHintType.ALSO_INVERTED] = true
        return map
    }

    /**
     * Decodes one CameraX frame.
     * @param roi rectangle in upright-image coordinates where the viewfinder
     *            points (fast path); full-frame passes still run as a fallback.
     */
    fun decode(image: ImageProxy, profile: Profile, roi: Rect?): ScanResult? {
        if (!prepare(image)) return null
        frameIndex = (frameIndex + 1) and 0x7fffffff
        val w = uprightWidth
        val h = uprightHeight
        val data = uprightData

        return when (profile) {
            Profile.QR -> {
                if (roi != null && roi.width() > 32 && roi.height() > 32) {
                    decodeRect(data, w, h, roi, qrRoiHints)?.let { return it }
                }
                decodeRect(data, w, h, null, qrFastHints)?.let { return it }
                if (frameIndex % 2 == 0) {
                    decodeRect(data, w, h, null, qrDeepHints)?.let { return it }
                }
                null
            }
            Profile.BARCODE -> {
                val hasRoi = roi != null && roi.width() > 32 && roi.height() > 32
                // 1) Fast angled Code 128 scan inside the viewfinder window
                //    (every frame; extra lines on even frames).
                if (hasRoi) {
                    // Check the centre at every orientation before spending time off-centre.
                    lineScan(data, w, h, roi!!, dense = false, centerOnly = true)?.let { return it }
                    lineScan(data, w, h, roi, dense = frameIndex % 2 == 0,
                        angleCount = baseAngles.size,
                        firstAngle = if (frameIndex % 4 < 2) 0 else baseAngles.size)?.let { return it }
                }
                // 2) Whole-frame fallback: horizontal and vertical labels that
                //    sit partly outside the window, every other frame.
                if (!hasRoi || frameIndex % 2 == 0) {
                    lineScan(
                        data, w, h, Rect(0, 0, w, h),
                        dense = true,
                        angleCount = 2
                    )?.let { return it }
                }
                // 3) ZXing Code 128 full-frame pass for anything the line
                //    sampler could not read (very small or clipped margins).
                if (frameIndex % 4 == 0) {
                    decodeRect(data, w, h, null, code128Hints)?.let { return it }
                }
                // 4) Other symbologies: slower and verified over two frames by
                //    the caller before being delivered to the seller app.
                if (frameIndex % 4 == 0) {
                    if (hasRoi) {
                        decodeRect(data, w, h, roi, barcodeFallbackHints)?.let { return it }
                    }
                    decodeRect(data, w, h, null, barcodeFallbackHints)?.let { return it }
                }
                if (frameIndex % 12 == 0) {
                    decodeRect(data, w, h, null, barcodeDeepHints)?.let { return it }
                }
                null
            }
        }
    }

    /**
     * Samples straight lines across [box] at several orientations and decodes
     * each line as Code 128. Handles tilted, vertical and upside-down labels.
     *
     * @param dense when true uses closely spaced lines across the whole box;
     *              otherwise a few lines near the centre for low latency.
     * @param angleCount number of orientations from [codeAngles] to try.
     */
    private fun lineScan(
        data: ByteArray,
        dataW: Int,
        dataH: Int,
        box: Rect,
        dense: Boolean,
        angleCount: Int = codeAngles.size,
        firstAngle: Int = 0,
        centerOnly: Boolean = false
    ): ScanResult? {
        val left = box.left.coerceIn(0, dataW - 1)
        val top = box.top.coerceIn(0, dataH - 1)
        val right = box.right.coerceIn(left + 1, dataW)
        val bottom = box.bottom.coerceIn(top + 1, dataH)
        val bw = right - left
        val bh = bottom - top
        val cx = left + bw * 0.5f
        val cy = top + bh * 0.5f
        val halfW = bw * 0.5f
        val halfH = bh * 0.5f
        val minLine = if (dense) 56 else 72
        val minContrast = if (dense) 22 else 28
        val maxLen = kotlin.math.ceil(kotlin.math.hypot(bw.toDouble(), bh.toDouble())).toInt() + 4
        if (lineSamples.size < maxLen) lineSamples = IntArray(maxLen)
        val samples = lineSamples
        val count = angleCount.coerceAtMost(angleDx.size)

        for (a in firstAngle until firstAngle + count) {
            val dx = angleDx[a]
            val dy = angleDy[a]
            // Half-extent of the box perpendicular to the sampled line.
            val perpX = abs(dy)
            val perpY = abs(dx)
            var perpHalf = Float.MAX_VALUE
            if (perpX > 0.0001f) perpHalf = minOf(perpHalf, halfW / perpX)
            if (perpY > 0.0001f) perpHalf = minOf(perpHalf, halfH / perpY)
            if (perpHalf == Float.MAX_VALUE) continue

            val lineCount: Int
            val spread: Float
            if (centerOnly) {
                lineCount = 1
                spread = 0f
            } else if (dense) {
                val gap = if (count <= 2) 12.5f else 11f
                lineCount = ((perpHalf * 2f / gap).toInt() or 1).coerceIn(5, 97)
                spread = 0.92f
            } else {
                lineCount = fastOffsets.size
                spread = 1f
            }
            val halfCount = (lineCount - 1) / 2

            for (j in 0 until lineCount) {
                val offsetFrac: Float = if (centerOnly) 0f else if (dense) {
                    if (j == 0) 0f
                    else {
                        val k = (j + 1) / 2
                        (if ((j and 1) == 1) k else -k).toFloat() / halfCount
                    } * spread
                } else {
                    fastOffsets[j]
                }
                val offset = offsetFrac * perpHalf
                val ox = cx - dy * offset
                val oy = cy + dx * offset

                // Clip the infinite line through (ox, oy) with direction
                // (dx, dy) to the box rectangle.
                var t0 = -1e9f
                var t1 = 1e9f
                if (abs(dx) < 0.0001f) {
                    if (ox < left || ox >= right) continue
                } else {
                    val a = (left - ox) / dx
                    val b = (right - ox) / dx
                    if (a < b) {
                        if (a > t0) t0 = a
                        if (b < t1) t1 = b
                    } else {
                        if (b > t0) t0 = b
                        if (a < t1) t1 = a
                    }
                }
                if (abs(dy) < 0.0001f) {
                    if (oy < top || oy >= bottom) continue
                } else {
                    val a = (top - oy) / dy
                    val b = (bottom - oy) / dy
                    if (a < b) {
                        if (a > t0) t0 = a
                        if (b < t1) t1 = b
                    } else {
                        if (b > t0) t0 = b
                        if (a < t1) t1 = a
                    }
                }
                val len = (t1 - t0).toInt() - 2
                if (len < minLine) continue

                var fx = ox + dx * (t0 + 1f)
                var fy = oy + dy * (t0 + 1f)
                if (fx < left - 1f || fx > right + 1f || fy < top - 1f || fy > bottom + 1f) continue

                var low = 255
                var high = 0
                for (i in 0 until len) {
                    var xi = (fx + 0.5f).toInt()
                    var yi = (fy + 0.5f).toInt()
                    if (xi < left) xi = left else if (xi >= right) xi = right - 1
                    if (yi < top) yi = top else if (yi >= bottom) yi = bottom - 1
                    val v = data[yi * dataW + xi].toInt() and 255
                    samples[i] = v
                    if (v < low) low = v
                    if (v > high) high = v
                    fx += dx
                    fy += dy
                }
                if (high - low < minContrast) continue
                val threshold = (low + high) / 2
                if (lineRow.size < len) lineRow = BitArray(len) else lineRow.clear()
                for (i in 0 until len) {
                    if (samples[i] < threshold) lineRow.set(i)
                }
                val rowNumber = (fy + 0.5f).toInt()
                for (direction in 0..1) {
                    if (direction == 1) lineRow.reverse()
                    try {
                        val result = labelReader.decodeRow(rowNumber, lineRow, code128Hints)
                        return ScanResult(result.text, result.barcodeFormat)
                    } catch (_: ReaderException) {
                        // Try the opposite direction, then the next line.
                    }
                }
            }
        }
        return null
    }

    private fun decodeRect(
        data: ByteArray,
        dataW: Int,
        dataH: Int,
        rect: Rect?,
        hints: Map<DecodeHintType, Any>
    ): ScanResult? {
        val left: Int
        val top: Int
        val cropW: Int
        val cropH: Int
        if (rect == null) {
            left = 0
            top = 0
            cropW = dataW
            cropH = dataH
        } else {
            left = rect.left.coerceIn(0, dataW - 1)
            top = rect.top.coerceIn(0, dataH - 1)
            val right = rect.right.coerceIn(left + 1, dataW)
            val bottom = rect.bottom.coerceIn(top + 1, dataH)
            cropW = right - left
            cropH = bottom - top
        }
        return try {
            val source = YLuminanceSource(data, dataW, dataH, left, top, cropW, cropH)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            val result = reader.decode(bitmap, hints)
            ScanResult(result.text, result.barcodeFormat)
        } catch (_: Exception) {
            null
        } finally {
            try {
                reader.reset()
            } catch (_: Exception) {
            }
        }
    }

    /** Copies the Y plane and rotates it upright according to the frame rotation. */
    private fun prepare(image: ImageProxy): Boolean {
        val plane = image.planes.firstOrNull() ?: return false
        val w = image.width
        val h = image.height
        if (w <= 0 || h <= 0) return false
        val area = w * h
        if (yBuffer.size < area) yBuffer = ByteArray(area)
        val buffer = plane.buffer
        val rowStride = plane.rowStride
        val pixelStride = plane.pixelStride
        val y = yBuffer
        try {
            if (pixelStride == 1) {
                if (rowStride == w) {
                    buffer.position(0)
                    buffer.get(y, 0, area)
                } else {
                    for (row in 0 until h) {
                        buffer.position(row * rowStride)
                        buffer.get(y, row * w, w)
                    }
                }
            } else {
                for (row in 0 until h) {
                    val base = row * rowStride
                    val outBase = row * w
                    for (col in 0 until w) {
                        y[outBase + col] = buffer.get(base + col * pixelStride)
                    }
                }
            }
        } catch (_: Exception) {
            return false
        }

        val rotation = ((image.imageInfo.rotationDegrees % 360) + 360) % 360
        when (rotation) {
            90 -> rotateQuarter(y, w, h, clockwise = true)
            180 -> rotateHalf(y, w, h)
            270 -> rotateQuarter(y, w, h, clockwise = false)
            else -> {
                uprightData = y
                uprightWidth = w
                uprightHeight = h
            }
        }
        return true
    }

    /** 90 or 270 degree rotation. Destination size is h x w. */
    private fun rotateQuarter(src: ByteArray, w: Int, h: Int, clockwise: Boolean) {
        val area = w * h
        if (rotatedBuffer.size < area) rotatedBuffer = ByteArray(area)
        val dst = rotatedBuffer
        // Tiled loops keep both reads and writes cache friendly.
        val tile = 32
        if (clockwise) {
            // src(x, y) -> dst(destX = h - 1 - y, destY = x)
            var ty = 0
            while (ty < h) {
                val yEnd = minOf(h, ty + tile)
                var tx = 0
                while (tx < w) {
                    val xEnd = minOf(w, tx + tile)
                    for (y in ty until yEnd) {
                        val outCol = h - 1 - y
                        for (x in tx until xEnd) {
                            dst[x * h + outCol] = src[y * w + x]
                        }
                    }
                    tx += tile
                }
                ty += tile
            }
        } else {
            // src(x, y) -> dst(destX = y, destY = w - 1 - x)
            var ty = 0
            while (ty < h) {
                val yEnd = minOf(h, ty + tile)
                var tx = 0
                while (tx < w) {
                    val xEnd = minOf(w, tx + tile)
                    for (y in ty until yEnd) {
                        for (x in tx until xEnd) {
                            dst[(w - 1 - x) * h + y] = src[y * w + x]
                        }
                    }
                    tx += tile
                }
                ty += tile
            }
        }
        uprightData = dst
        uprightWidth = h
        uprightHeight = w
    }

    private fun rotateHalf(src: ByteArray, w: Int, h: Int) {
        val area = w * h
        if (rotatedBuffer.size < area) rotatedBuffer = ByteArray(area)
        val dst = rotatedBuffer
        for (i in 0 until area) dst[area - 1 - i] = src[i]
        uprightData = dst
        uprightWidth = w
        uprightHeight = h
    }

    /**
     * Zero-copy ROI view over the upright luminance plane. Supports crop() and
     * invert() without allocating a new pixel buffer (ZXing may call crop()).
     */
    private class YLuminanceSource(
        private val data: ByteArray,
        private val dataWidth: Int,
        private val dataHeight: Int,
        private val left: Int,
        private val top: Int,
        private val cropWidth: Int,
        private val cropHeight: Int,
        private val inverted: Boolean = false
    ) : LuminanceSource(cropWidth, cropHeight) {

        override fun getRow(y: Int, row: ByteArray?): ByteArray {
            val out = if (row == null || row.size < cropWidth) ByteArray(cropWidth) else row
            val offset = (top + y) * dataWidth + left
            if (inverted) {
                for (i in 0 until cropWidth) {
                    out[i] = (data[offset + i].toInt() xor 0xFF).toByte()
                }
            } else {
                System.arraycopy(data, offset, out, 0, cropWidth)
            }
            return out
        }

        override fun getMatrix(): ByteArray {
            val matrix = ByteArray(cropWidth * cropHeight)
            if (!inverted) {
                if (left == 0 && top == 0 && cropWidth == dataWidth && cropHeight == dataHeight) {
                    System.arraycopy(data, 0, matrix, 0, matrix.size)
                } else if (cropWidth == dataWidth) {
                    System.arraycopy(data, top * dataWidth + left, matrix, 0, matrix.size)
                } else {
                    var out = 0
                    for (y in 0 until cropHeight) {
                        System.arraycopy(data, (top + y) * dataWidth + left, matrix, out, cropWidth)
                        out += cropWidth
                    }
                }
            } else {
                var out = 0
                for (y in 0 until cropHeight) {
                    val offset = (top + y) * dataWidth + left
                    for (x in 0 until cropWidth) {
                        matrix[out++] = (data[offset + x].toInt() xor 0xFF).toByte()
                    }
                }
            }
            return matrix
        }

        override fun isCropSupported(): Boolean = true

        override fun crop(left: Int, top: Int, width: Int, height: Int): LuminanceSource {
            return YLuminanceSource(
                data, dataWidth, dataHeight,
                this.left + left, this.top + top,
                width, height, inverted
            )
        }

        override fun isRotateSupported(): Boolean = false

        override fun invert(): LuminanceSource {
            return YLuminanceSource(
                data, dataWidth, dataHeight,
                left, top, cropWidth, cropHeight, !inverted
            )
        }
    }
}
