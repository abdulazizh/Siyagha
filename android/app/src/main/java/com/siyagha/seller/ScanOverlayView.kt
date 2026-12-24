package com.siyagha.seller

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.util.AttributeSet
import android.view.View
import android.view.animation.LinearInterpolator
import kotlin.math.min

/**
 * Viewfinder overlay: dims the camera preview outside a clear window and draws
 * gold corner brackets plus an animated laser line inside it. QR mode uses a
 * square window; BARCODE mode uses a wide window matching a Code 128 label.
 * The window bounds are also used as the ROI hint for the decoder.
 */
class ScanOverlayView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0
) : View(context, attrs, defStyleAttr) {

    enum class Mode { QR, BARCODE }

    var mode: Mode = Mode.QR
        set(value) {
            if (field == value) return
            field = value
            computeWindow()
            invalidate()
        }

    private val density = resources.displayMetrics.density
    private fun dp(value: Float): Float = value * density

    private val windowRect = RectF()
    private val fullRect = RectF()
    private val windowPath = Path()
    private val maskPath = Path()
    private val cornerPath = Path()
    private val lineRect = RectF()

    private val maskPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#A60B1F22")
        style = Paint.Style.FILL
    }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#55DFC18A")
        style = Paint.Style.STROKE
        strokeWidth = dp(1.2f)
    }
    private val cornerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#E8BD68")
        style = Paint.Style.STROKE
        strokeWidth = dp(4.5f)
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }
    private val successPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#34D399")
        style = Paint.Style.STROKE
        strokeWidth = dp(4.5f)
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        alpha = 0
    }

    private var lineY = 0f
    private var flashAlpha = 0f
    private var lineAnimator: ValueAnimator? = null
    private var flashAnimator: ValueAnimator? = null
    private var lineAnimationRequested = false

    /** Current focus window in this view's coordinates. */
    val windowBounds: RectF
        get() {
            if (windowRect.isEmpty) computeWindow()
            return RectF(windowRect)
        }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        computeWindow()
        if (lineAnimationRequested) startLineAnimationInternal()
    }

    private fun computeWindow() {
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return
        fullRect.set(0f, 0f, w, h)
        val cx = w / 2f
        val cy = h * 0.43f
        if (mode == Mode.QR) {
            val side = min(min(w * 0.68f, dp(300f)), h * 0.42f)
            windowRect.set(cx - side / 2f, cy - side / 2f, cx + side / 2f, cy + side / 2f)
        } else {
            val widthPx = min(w * 0.86f, dp(440f))
            val heightPx = min(widthPx * 0.44f, h * 0.26f)
            windowRect.set(cx - widthPx / 2f, cy - heightPx / 2f, cx + widthPx / 2f, cy + heightPx / 2f)
        }
        lineY = windowRect.top + dp(12f)
    }

    fun startLineAnimation() {
        lineAnimationRequested = true
        startLineAnimationInternal()
    }

    private fun startLineAnimationInternal() {
        lineAnimator?.cancel()
        if (windowRect.isEmpty) computeWindow()
        if (windowRect.isEmpty) return
        val top = windowRect.top + dp(12f)
        val bottom = windowRect.bottom - dp(12f)
        lineAnimator = ValueAnimator.ofFloat(top, bottom).apply {
            duration = 1500L
            repeatMode = ValueAnimator.REVERSE
            repeatCount = ValueAnimator.INFINITE
            interpolator = LinearInterpolator()
            addUpdateListener {
                lineY = it.animatedValue as Float
                invalidate()
            }
            start()
        }
    }

    fun stopLineAnimation() {
        lineAnimationRequested = false
        lineAnimator?.cancel()
        lineAnimator = null
        flashAnimator?.cancel()
        flashAnimator = null
        flashAlpha = 0f
        invalidate()
    }

    /** Brief green pulse on the brackets when a code is decoded. */
    fun flashSuccess() {
        flashAnimator?.cancel()
        flashAnimator = ValueAnimator.ofFloat(0f, 1f, 0.75f, 0f).apply {
            duration = 460L
            addUpdateListener {
                flashAlpha = it.animatedValue as Float
                invalidate()
            }
            start()
        }
    }

    override fun onDetachedFromWindow() {
        stopLineAnimation()
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (windowRect.isEmpty) computeWindow()
        if (windowRect.isEmpty) return

        val radius = dp(16f)
        val l = windowRect.left
        val t = windowRect.top
        val r = windowRect.right
        val b = windowRect.bottom

        // Dim everything outside the window.
        maskPath.reset()
        maskPath.fillType = Path.FillType.EVEN_ODD
        maskPath.addRect(fullRect, Path.Direction.CW)
        windowPath.reset()
        windowPath.addRoundRect(windowRect, radius, radius, Path.Direction.CW)
        maskPath.addPath(windowPath)
        canvas.drawPath(maskPath, maskPaint)

        // Subtle frame border.
        canvas.drawRoundRect(windowRect, radius, radius, borderPaint)

        // Gold corner brackets.
        cornerPath.reset()
        val len = dp(30f)
        val cr = min(dp(16f), min((r - l) / 4f, (b - t) / 4f))
        cornerPath.moveTo(l, t + len)
        cornerPath.lineTo(l, t + cr)
        cornerPath.quadTo(l, t, l + cr, t)
        cornerPath.lineTo(l + len, t)

        cornerPath.moveTo(r, t + len)
        cornerPath.lineTo(r, t + cr)
        cornerPath.quadTo(r, t, r - cr, t)
        cornerPath.lineTo(r - len, t)

        cornerPath.moveTo(r, b - len)
        cornerPath.lineTo(r, b - cr)
        cornerPath.quadTo(r, b, r - cr, b)
        cornerPath.lineTo(r - len, b)

        cornerPath.moveTo(l, b - len)
        cornerPath.lineTo(l, b - cr)
        cornerPath.quadTo(l, b, l + cr, b)
        cornerPath.lineTo(l + len, b)
        canvas.drawPath(cornerPath, cornerPaint)

        // Animated scanning line.
        val inset = dp(12f)
        val lineTop = lineY.coerceIn(t + dp(8f), b - dp(10f))
        lineRect.set(l + inset, lineTop, r - inset, lineTop + dp(2.4f))
        linePaint.shader = LinearGradient(
            lineRect.left, 0f, lineRect.right, 0f,
            intArrayOf(
                Color.TRANSPARENT,
                Color.parseColor("#FFE8BD68"),
                Color.TRANSPARENT
            ),
            floatArrayOf(0f, 0.5f, 1f),
            Shader.TileMode.CLAMP
        )
        linePaint.alpha = 235
        canvas.drawRoundRect(lineRect, dp(1.2f), dp(1.2f), linePaint)

        // Success flash overrides the brackets briefly.
        if (flashAlpha > 0f) {
            successPaint.alpha = (flashAlpha * 255f).toInt().coerceIn(0, 255)
            canvas.drawPath(cornerPath, successPaint)
            canvas.drawRoundRect(windowRect, radius, radius, successPaint)
        }
    }
}
