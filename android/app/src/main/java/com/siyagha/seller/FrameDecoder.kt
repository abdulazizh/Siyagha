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

/**
 * ZXing frame decoder shared by the pairing QR scanner and the seller barcode
 * scanner. All calls happen on the single CameraX analysis thread.
 *
 * The Y plane is rotated to the upright orientation first: Code 128 labels are
 * horizontal on screen, which means they arrive vertical in the raw sensor
 * buffer in portrait. Rotating once removes the need for the slow TRY_HARDER
 * row/column rescan and lets the 1D readers decode on the first pass.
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
                // 1) Fast Code 128-only pass on the focused window.
                if (hasRoi) {
                    decodeRect(data, w, h, roi, code128Hints)?.let { return it }
                    if (frameIndex % 2 == 0) {
                        angledLabel(data, w, roi)?.let { return it }
                    }
                }
                // 2) Code 128 full-frame fallback (every other frame).
                if (!hasRoi || frameIndex % 2 == 0) {
                    decodeRect(data, w, h, null, code128Hints)?.let { return it }
                }
                // 3) Other symbologies: slower and verified over two frames by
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

    // A narrow label can tilt out of a horizontal scanline. Sample sloped
    // strips directly from the Y plane and average three rows to reduce noise.
    private fun angledLabel(data: ByteArray, stride: Int, box: Rect): ScanResult? {
        val width = box.width()
        val samples = IntArray(width)
        val row = BitArray(width)
        val slope = if (frameIndex % 4 == 0) 0.20 else 0.10
        for (tilt in doubleArrayOf(0.0, slope, -slope)) {
            for (center in intArrayOf(box.centerY(), box.centerY() - box.height()/6, box.centerY() + box.height()/6)) {
                var low = 255
                var high = 0
                for (x in 0 until width) {
                    val y = (center + (x - width/2) * tilt).toInt().coerceIn(box.top+1, box.bottom-2)
                    val i = y * stride + box.left + x
                    val value = ((data[i-stride].toInt() and 255) + (data[i].toInt() and 255) * 2 +
                        (data[i+stride].toInt() and 255)) / 4
                    samples[x] = value
                    low = minOf(low, value)
                    high = maxOf(high, value)
                }
                if (high - low < 24) continue
                val threshold = (low + high) / 2
                row.clear()
                for (x in 0 until width) if (samples[x] < threshold) row.set(x)
                for (direction in 0..1) {
                    if (direction == 1) row.reverse()
                    try {
                        val result = labelReader.decodeRow(center, row, code128Hints)
                        return ScanResult(result.text, result.barcodeFormat)
                    } catch (_: ReaderException) { /* continue with the next strip */ }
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

    /** 90° or 270° rotation. Destination size is h x w. */
    private fun rotateQuarter(src: ByteArray, w: Int, h: Int, clockwise: Boolean) {
        val area = w * h
        if (rotatedBuffer.size < area) rotatedBuffer = ByteArray(area)
        val dst = rotatedBuffer
        var out = 0
        if (clockwise) {
            // dest (X, Y) = src (x = Y, y = h - 1 - X)
            for (destY in 0 until w) {
                for (destX in 0 until h) {
                    dst[out++] = src[(h - 1 - destX) * w + destY]
                }
            }
        } else {
            // dest (X, Y) = src (x = w - 1 - Y, y = X)
            for (destY in 0 until w) {
                val srcX = w - 1 - destY
                for (destX in 0 until h) {
                    dst[out++] = src[destX * w + srcX]
                }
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
