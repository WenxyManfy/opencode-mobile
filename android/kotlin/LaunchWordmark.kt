package dev.ocmobile.app.preview

import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PathMeasure
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import dev.rune.RuneSplash
import kotlin.math.roundToInt

// Both activities use this clock, starting on the first visible draw. Never retain an Activity.
internal class LaunchWordmark private constructor(context: Context, private val clock: Clock) : View(context) {
    private class Clock(val scale: Float, var start: Long? = null)

    companion object {
        private var launch: Clock? = null

        fun begin(context: Context): LaunchWordmark {
            val scale = if (RuneSplash.shouldAnimate(context)) {
                Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
            } else 0f
            val clock = launch ?: Clock(scale).also {
                launch = it
                Log.i("OpenCode", "Cold launch wordmark")
            }
            return LaunchWordmark(context, clock)
        }

        fun resume(context: Context) = launch?.let { LaunchWordmark(context, it) }
        fun finish() { launch = null }
    }

    private val letters = wordmarkPaths()
    private val contours = letters.map { letter ->
        letter.fillType = Path.FillType.EVEN_ODD
        val measure = PathMeasure(letter, false)
        buildList {
            do {
                val path = Path()
                measure.getSegment(0f, measure.length, path, true)
                add(PathMeasure(path, true))
            } while (measure.nextContour())
        }
    }
    private val trace = Path()
    private val ink = Paint(Paint.ANTI_ALIAS_FLAG)
    private val dark get() = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    init {
        contentDescription = "OpenCode"
        isFocusable = false
        isClickable = false
    }

    private fun smooth(t: Float): Float {
        val u = t.coerceIn(0f, 1f)
        return u * u * (3f - 2f * u)
    }

    override fun onDraw(canvas: Canvas) {
        val now = SystemClock.uptimeMillis()
        val start = clock.start ?: now.also { clock.start = it }
        val ms = if (clock.scale > 0f) (now - start) / clock.scale else 1400f
        val night = dark
        canvas.drawColor(if (night) 0xff141414.toInt() else 0xfffafafa.toInt())
        // Snap the logo's six-unit grid to physical pixels, even with fractional display density.
        val unit = (minOf(width * 0.64f, height * 2f, 312f * resources.displayMetrics.density) / 39f)
            .roundToInt().coerceAtLeast(1)
        val scale = unit / 6f
        canvas.save()
        canvas.translate(((width - unit * 39) * 0.5f).roundToInt().toFloat(), ((height - unit * 7) * 0.5f).roundToInt().toFloat())
        canvas.scale(scale, scale)
        ink.strokeWidth = (resources.displayMetrics.density / scale).coerceIn(0.65f, 1.5f)
        ink.color = if (night) 0xfff2f2f2.toInt() else 0xff212121.toInt()
        for (i in letters.indices) {
            val age = ms - i * 48f
            val drawn = 1f - (1f - (age / 780f).coerceIn(0f, 1f)).let { it * it * it }
            val fill = smooth((age - 510f) / 450f)
            val opacity = if (i < 4) 145 else 255
            if (fill < 1f) {
                ink.style = Paint.Style.STROKE
                ink.alpha = (32f * (1f - fill)).roundToInt()
                canvas.drawPath(letters[i], ink)
                trace.rewind()
                for (part in contours[i]) part.getSegment(0f, part.length * drawn, trace, true)
                ink.alpha = (opacity * (1f - fill)).roundToInt()
                canvas.drawPath(trace, ink)
            }
            if (fill > 0f) {
                ink.style = Paint.Style.FILL
                ink.alpha = (opacity * fill).roundToInt()
                canvas.drawPath(letters[i], ink)
            }
        }
        canvas.restore()
        if (ms < 1296f) postInvalidateOnAnimation()
    }
}
