package dev.ocmobile.webpreviewcheck

import android.Manifest
import android.app.Activity
import android.app.Instrumentation
import android.app.UiAutomation
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.view.Gravity
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import dev.ocmobile.app.preview.WebPreviewActivity
import java.io.ByteArrayOutputStream
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

private const val PACKAGE = "dev.ocmobile.webpreviewcheck"
private const val HOST_LABEL = "Open offline component fixture"
private const val FIRST_TEXT = "HTML + CSS"
private const val SECOND_TEXT = "Second local page"
private const val CUSTOM_TEXT = "Valera offline component fixture"
private const val CUSTOM_LINK = "Blocked local example link"

// This native test host belongs solely to the fixture APK. It neither reads nor
// launches the installed preview package. Back/Close must return to this host.
class PreviewHostActivity : Activity() {
    lateinit var launchButton: Button
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(null)
        launchButton = Button(this).apply {
            text = HOST_LABEL
            isAllCaps = false
            setOnClickListener {
                startActivity(Intent(this@PreviewHostActivity, WebPreviewActivity::class.java))
            }
        }
        setContentView(FrameLayout(this).apply {
            addView(launchButton, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        })
    }
}

// Self-instrumentation of the exact WebPreviewActivity.kt, in a software-composited,
// permissionless disposable APK. No web JavaScript evaluation, interface, real URL,
// clipboard, file chooser, provider call, or app production data is used.
class PreviewCheck : Instrumentation() {
    private lateinit var automation: UiAutomation
    private lateinit var host: PreviewHostActivity
    private lateinit var preview: WebPreviewActivity
    private val report = Bundle()
    private val evidenceLabels = mutableSetOf<String>()
    private var stage = "boot"
    private val waitMs = 30_000L

    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    private fun <T> onMain(block: () -> T): T {
        var result: Result<T>? = null
        runOnMainSync { result = runCatching(block) }
        return checkNotNull(result).getOrThrow()
    }

    private fun activeRoot(): AccessibilityNodeInfo? {
        val root = automation.rootInActiveWindow ?: return null
        return root.takeIf { it.packageName?.toString() == PACKAGE }
    }

    private fun await(what: String, condition: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + waitMs
        do {
            if (condition()) return
            SystemClock.sleep(350)
        } while (SystemClock.elapsedRealtime() < until)
        error("Timed out: $what")
    }

    private fun nodes(root: AccessibilityNodeInfo, limit: Int = 500): List<AccessibilityNodeInfo> {
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        val result = ArrayList<AccessibilityNodeInfo>()
        queue.add(root)
        while (queue.isNotEmpty() && result.size < limit) {
            val node = queue.removeFirst()
            result.add(node)
            for (i in 0 until node.childCount.coerceAtMost(100)) {
                node.getChild(i)?.let { queue.add(it) }
            }
        }
        return result
    }

    private fun waitText(vararg choices: String): AccessibilityNodeInfo {
        var found: AccessibilityNodeInfo? = null
        await("visible fixture text " + choices[0]) {
            val root = activeRoot() ?: return@await false
            found = nodes(root).firstOrNull { n ->
                n.isVisibleToUser && choices.any { value ->
                    n.text?.toString()?.contains(value) == true ||
                        n.contentDescription?.toString()?.contains(value) == true
                }
            }
            found != null
        }
        return checkNotNull(found)
    }

    // Web content must be accessible AND inside the actual WebView, not a
    // coincidentally named native toolbar or host view.
    private fun waitWebText(label: String): AccessibilityNodeInfo {
        var found: AccessibilityNodeInfo? = null
        await("visible WebView text " + label) {
            val root = activeRoot() ?: return@await false
            val area = bounds(web())
            found = nodes(root).firstOrNull { n ->
                if (!n.isVisibleToUser || !(n.text?.toString()?.contains(label) == true ||
                    n.contentDescription?.toString()?.contains(label) == true)) return@firstOrNull false
                val r = Rect()
                n.getBoundsInScreen(r)
                !r.isEmpty && area.contains(r.centerX(), r.centerY())
            }
            found != null
        }
        return checkNotNull(found)
    }

    private fun allViews(root: View): List<View> {
        val result = ArrayList<View>()
        fun walk(v: View) {
            result.add(v)
            if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i))
        }
        walk(root)
        return result
    }

    private fun web(): WebView = onMain {
        allViews(preview.window.decorView).filterIsInstance<WebView>().single()
    }

    private fun bounds(view: View): Rect = onMain {
        val xy = IntArray(2)
        view.getLocationOnScreen(xy)
        check(view.isShown && view.width > 0 && view.height > 0) { "Fixture view not shown" }
        Rect(xy[0], xy[1], xy[0] + view.width, xy[1] + view.height)
    }

    private fun clickButton(vararg labels: String) {
        onMain {
            val button = allViews(preview.window.decorView).filterIsInstance<Button>().singleOrNull {
                it.isShown && it.isEnabled &&
                    (labels.contains(it.text.toString()) || labels.contains(it.contentDescription?.toString()))
            } ?: error("No unique enabled fixture button: " + labels[0])
            check(button.performClick()) { "Native fixture button did not handle click" }
        }
    }

    // Use a genuine injected touch, not a synthetic JavaScript call or accessibility
    // ACTION_CLICK, because production OfflineHtml.next also requires hasGesture().
    private fun tapLink(label: String) {
        val node = waitWebText(label)
        val r = Rect()
        node.getBoundsInScreen(r)
        val w = bounds(web())
        check(!r.isEmpty && w.contains(r.centerX(), r.centerY()) && activeRoot() != null) {
            "Fixture link not in visible WebView"
        }
        val now = SystemClock.uptimeMillis()
        val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, r.exactCenterX(), r.exactCenterY(), 0)
        val up = MotionEvent.obtain(now, now + 60, MotionEvent.ACTION_UP, r.exactCenterX(), r.exactCenterY(), 0)
        down.source = InputDevice.SOURCE_TOUCHSCREEN
        up.source = InputDevice.SOURCE_TOUCHSCREEN
        try {
            check(automation.injectInputEvent(down, true)) { "Fixture touch down rejected" }
            SystemClock.sleep(60)
            check(automation.injectInputEvent(up, true)) { "Fixture touch up rejected" }
        } finally {
            down.recycle()
            up.recycle()
        }
    }

    private data class Pixels(val matches: Int, val samples: Int) {
        val enough get() = samples > 0 && matches >= max(10, samples / 30)
    }

    // Count real framebuffer pixels in the WebView bounds, not a synthetic View.draw
    // or a generated image. Expected CSS colours are distinct from an empty black
    // frame. The DOM check is independent so blank/white content cannot pass.
    private fun pixels(bitmap: Bitmap, area: Rect, colour: Int): Pixels {
        val x0 = max(0, area.left)
        val y0 = max(0, area.top)
        val x1 = min(bitmap.width, area.right)
        val y1 = min(bitmap.height, area.bottom)
        check(x1 > x0 && y1 > y0) { "No WebView pixels inside screenshot" }
        val step = max(1, min(x1 - x0, y1 - y0) / 80)
        var samples = 0
        var hits = 0
        for (y in y0 until y1 step step) for (x in x0 until x1 step step) {
            val p = bitmap.getPixel(x, y)
            samples++
            if (abs(Color.red(p) - Color.red(colour)) <= 12 &&
                abs(Color.green(p) - Color.green(colour)) <= 12 &&
                abs(Color.blue(p) - Color.blue(colour)) <= 12 && Color.alpha(p) >= 240) hits++
        }
        return Pixels(hits, samples)
    }

    private fun take(): Bitmap {
        check(activeRoot() != null) { "Refusing screenshot outside test package" }
        val actual = checkNotNull(automation.takeScreenshot()) { "Device screenshot unavailable" }
        if (activeRoot() == null) { actual.recycle(); error("Test package left foreground during capture") }
        if (actual.config == Bitmap.Config.HARDWARE) {
            val copy = checkNotNull(actual.copy(Bitmap.Config.ARGB_8888, false))
            actual.recycle()
            return copy
        }
        return actual
    }

    // Instrumentation status is a bounded local ADB result, not a network upload.
    // The host script decodes the status into real captured PNGs without printing bytes.
    private fun emit(label: String, bitmap: Bitmap, stats: Pixels? = null) {
        val data = ByteArrayOutputStream()
        check(evidenceLabels.add(label)) { "Duplicate screenshot evidence label" }
        check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, data)) { "PNG encoding failed" }
        check(data.size() in 1..(256 * 1024)) { "Screenshot exceeds fixture evidence bound" }
        sendStatus(2, Bundle().apply {
            putString("previewLabel", label)
            putString("previewPng", Base64.encodeToString(data.toByteArray(), Base64.NO_WRAP))
            putInt("previewMatches", stats?.matches ?: -1)
            putInt("previewSamples", stats?.samples ?: -1)
        })
    }

    private fun capture(label: String) {
        val frame = take()
        try { emit(label, frame) } finally { frame.recycle() }
    }

    // Require both visible DOM text through WebView accessibility and the actual
    // CSS colour in the screen framebuffer. Save the last negative frame too.
    private fun page(label: String, expectedText: String, rgb: Int) {
        stage = label
        waitWebText(expectedText)
        val w = web()
        val area = bounds(w)
        repeat(3) { attempt ->
            val frame = take()
            try {
                val stats = pixels(frame, area, rgb)
                if (stats.enough) {
                    emit(label, frame, stats)
                    return
                }
                if (attempt == 2) {
                    emit("failure-$label", frame, stats)
                    error("Visible CSS colour not found: $label")
                }
            } finally { frame.recycle() }
            SystemClock.sleep(1500)
        }
    }

    private fun openPreview() {
        stage = "launch-preview"
        waitText(HOST_LABEL)
        val monitor = addMonitor(WebPreviewActivity::class.java.name, null, false)
        try {
            onMain { check(host.launchButton.performClick()) { "Host launch click failed" } }
            preview = checkNotNull(waitForMonitorWithTimeout(monitor, 30_000)) {
                "Exact preview Activity did not start"
            } as WebPreviewActivity
        } finally {
            removeMonitor(monitor)
        }
        await("preview window") {
            onMain { preview.hasWindowFocus() && preview.window.decorView.isShown }
        }
    }

    @Suppress("DEPRECATION")
    private fun settings() {
        stage = "settings"
        val target = targetContext
        check(target.packageName == PACKAGE)
        check(target.checkSelfPermission(Manifest.permission.INTERNET) == PackageManager.PERMISSION_DENIED)
        await("WebView creation") {
            onMain { allViews(preview.window.decorView).any { it is WebView } }
        }
        onMain {
            val w = allViews(preview.window.decorView).filterIsInstance<WebView>().single()
            check(!preview.window.decorView.isHardwareAccelerated && !w.isHardwareAccelerated) {
                "Software-only test Activity not in software mode"
            }
            val s = w.settings
            check(!s.javaScriptEnabled && !s.javaScriptCanOpenWindowsAutomatically && !s.supportMultipleWindows())
            check(s.blockNetworkLoads && !s.allowFileAccess && !s.allowContentAccess)
            check(!s.allowFileAccessFromFileURLs && !s.allowUniversalAccessFromFileURLs)
            check(!s.domStorageEnabled && !s.databaseEnabled && !s.saveFormData)
            check(s.mixedContentMode == WebSettings.MIXED_CONTENT_NEVER_ALLOW)
            check(!CookieManager.getInstance().acceptCookie())
        }
        report.putString("settings", "verified")
    }

    private fun pasteHtml() {
        stage = "paste-editor"
        clickButton("Edit HTML source", "Редактировать HTML")
        val inert = """
            <style>body{background:#38a96d;color:#10271b;font:22px sans-serif}</style>
            <h1>$CUSTOM_TEXT</h1><p>Only local HTML and CSS.</p>
            <a href="https://preview.opencodemobile.invalid/example/2">$CUSTOM_LINK</a>
        """.trimIndent()
        var edit: AccessibilityNodeInfo? = null
        await("visible native HTML editor") {
            edit = activeRoot()?.let { root ->
                nodes(root).singleOrNull { it.isVisibleToUser && it.className?.toString() == "android.widget.EditText" }
            }
            edit != null
        }
        // Equivalent to inserting pasted synthetic text through the real native
        // editor; use accessibility SET_TEXT, never shared clipboard/user data.
        check(checkNotNull(edit).performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, inert)
        })) { "Fixture editor rejected test text" }
        await("editor text actually inserted") {
            onMain {
                allViews(preview.window.decorView).filterIsInstance<EditText>()
                    .single { it.isShown }.text.toString() == inert
            }
        }
        clickButton("Render pasted HTML", "Показать вставленный HTML")
        page("paste", CUSTOM_TEXT, Color.rgb(56, 169, 109))
        report.putString("paste", "verified")
        stage = "blocked-link"
        tapLink(CUSTOM_LINK)
        waitText("Only local example links work", "Работают только ссылки встроенного примера")
        page("blocked", CUSTOM_TEXT, Color.rgb(56, 169, 109))
        report.putString("blocked", "verified")
    }

    override fun onStart() {
        super.onStart()
        try {
            check(targetContext.packageName == PACKAGE)
            automation = uiAutomation
            host = startActivitySync(Intent(targetContext, PreviewHostActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as PreviewHostActivity
            openPreview()
            settings()
            page("first", FIRST_TEXT, Color.rgb(233, 242, 247))
            stage = "link-next"
            tapLink("Next example")
            page("second", SECOND_TEXT, Color.rgb(18, 27, 44))
            report.putString("render", "verified")

            clickButton("Previous preview", "Предыдущая страница")
            page("history-back", FIRST_TEXT, Color.rgb(233, 242, 247))
            clickButton("Next preview", "Следующая страница")
            page("history-forward", SECOND_TEXT, Color.rgb(18, 27, 44))
            clickButton("Reload offline preview", "Обновить предпросмотр")
            page("reload", SECOND_TEXT, Color.rgb(18, 27, 44))
            report.putString("navigation", "verified")

            pasteHtml()
            stage = "close"
            clickButton("Close", "Закрыть")
            waitText(HOST_LABEL)
            capture("close-return")
            report.putString("close", "verified")

            openPreview()
            stage = "system-back"
            sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            waitText(HOST_LABEL)
            capture("back-return")
            report.putString("back", "verified")
            onMain { host.finish() }
            finish(Activity.RESULT_OK, report)
        } catch (failure: Throwable) {
            // Preserve a real negative screen when the active window belongs to
            // this test package. Never capture another app or claim a missing frame.
            if (::automation.isInitialized && "failure-$stage" !in evidenceLabels) runCatching { capture("failure-$stage") }
            report.putString("failureStage", stage)
            report.putString("failureType", failure.javaClass.simpleName)
            report.putString("failure", (failure.message ?: "fixture failed").take(200))
            finish(Activity.RESULT_CANCELED, report)
        }
    }
}
