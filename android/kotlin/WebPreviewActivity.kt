package dev.ocmobile.app.preview

import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.graphics.Typeface
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.io.ByteArrayInputStream

// No project content is read by this preview. Only the built-in examples or HTML the
// person explicitly pastes into the editor are rendered. The model is entirely in memory.
internal data class PreviewPage(val html: String, val example: Int = 0)

internal object OfflineHtml {
    const val MAX_CHARS = 128 * 1024
    const val MAX_HISTORY = 8
    const val BASE = "https://preview.opencodemobile.invalid/"
    const val FIRST_URL = BASE + "example/1"
    const val SECOND_URL = BASE + "example/2"

    // Insert the policy before ANY user HTML, not after parsing or as a string search.
    // In addition to WebView's network/file settings, deny every executable or embedded
    // resource, external styles, fonts, forms and a user-supplied <base>. Inline CSS
    // and data: images are the only optional resources.
    private const val CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; " +
        "img-src data:; font-src 'none'; media-src 'none'; connect-src 'none'; " +
        "frame-src 'none'; child-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'"

    private val first = PreviewPage("""
        <style>
          body { font: 16px system-ui, sans-serif; margin: 24px; color: #233449; background: #e9f2f7; }
          main { max-width: 580px; margin: auto; padding: 22px; background: white; border-radius: 20px; }
          h1 { font-size: 30px; } a { color: #1452a0; }
        </style>
        <main><h1>HTML + CSS</h1><p>A built-in offline example.</p>
        <p>Edit the source, then render it to see your own design.</p>
        <a href="$SECOND_URL">Next example →</a></main>
    """.trimIndent(), 1)

    private val second = PreviewPage("""
        <style>
          body { font: 16px system-ui, sans-serif; margin: 24px; background: #121b2c; color: #eef4fa; }
          article { max-width: 580px; margin: auto; padding: 22px; border: 1px solid #536984; border-radius: 16px; }
          a { color: #9ee8d7; }
        </style>
        <article><h1>Second local page</h1><p>Navigation is local and no site has been contacted.</p>
        <a href="$FIRST_URL">← First example</a></article>
    """.trimIndent(), 2)

    fun example(): PreviewPage = first

    fun pasted(html: String): PreviewPage? =
        html.takeIf { it.length <= MAX_CHARS }?.let { PreviewPage(it) }

    fun document(page: PreviewPage): String {
        require(page.html.length <= MAX_CHARS)
        return "<!doctype html><html><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
            "<meta name=\"referrer\" content=\"no-referrer\">" +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"$CSP\">" +
            "</head><body>" + page.html + "</body></html>"
    }

    // Only the two exact built-in example links navigate, and only from a human
    // gesture in the main frame of a built-in example. Raw pasted HTML is not a
    // URL-launch mechanism. No redirects, POSTs, data/file/content/custom schemes,
    // popups, relative arbitrary endpoints or new Activity destinations are accepted.
    fun next(page: PreviewPage, url: String, mainFrame: Boolean, gesture: Boolean, method: String, redirect: Boolean): PreviewPage? {
        if (page.example == 0 || !mainFrame || !gesture || method != "GET" || redirect) return null
        return when {
            page.example == 1 && url == SECOND_URL -> second
            page.example == 2 && url == FIRST_URL -> first
            else -> null
        }
    }
}

internal class PreviewHistory(initial: PreviewPage = OfflineHtml.example()) {
    private val pages = ArrayList<PreviewPage>().apply { add(initial) }
    private var index = 0
    val current get() = pages[index]
    val canBack get() = index > 0
    val canForward get() = index + 1 < pages.size

    fun push(page: PreviewPage) {
        require(page.html.length <= OfflineHtml.MAX_CHARS)
        if (page == current) return
        while (pages.size > index + 1) pages.removeAt(pages.lastIndex)
        pages.add(page)
        if (pages.size > OfflineHtml.MAX_HISTORY) pages.removeAt(0)
        index = pages.lastIndex
    }

    fun back() { if (canBack) index-- }
    fun forward() { if (canForward) index++ }
}

// A deliberately offline document preview, not CEF and not a general browser.
// This Activity is private to the application, in a WebView-only process and has
// no intent payload, file chooser, JavaScript bridge, native command or agent access.
class WebPreviewActivity : Activity() {
    private val history = PreviewHistory()
    private var web: WebView? = null
    private var editing = false
    private lateinit var root: LinearLayout
    private lateinit var status: TextView
    private lateinit var nav: LinearLayout
    private lateinit var backButton: Button
    private lateinit var forwardButton: Button
    private lateinit var editButton: Button
    private lateinit var renderButton: Button
    private lateinit var editor: EditText
    private lateinit var previewHost: FrameLayout

    private val ru get() = resources.configuration.locales[0].language == "ru"
    private fun tr(en: String, russian: String) = if (ru) russian else en
    private fun dp(value: Int) = (value * resources.displayMetrics.density + 0.5f).toInt()
    private fun say(en: String, russian: String) { status.text = tr(en, russian) }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Do not restore or accept HTML/URLs from an Intent or Bundle. Edits are ephemeral.
        super.onCreate(null)
        window.setDecorFitsSystemWindows(false)
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isFocusableInTouchMode = true
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
                )
                view.setPadding(bars.left + dp(8), bars.top + dp(4), bars.right + dp(8), bars.bottom + dp(4))
                insets
            }
        }
        setContentView(root)
        root.requestApplyInsets()
        val title = TextView(this).apply {
            text = tr("HTML preview · offline", "HTML-предпросмотр · офлайн")
            textSize = 17f
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            gravity = Gravity.CENTER_VERTICAL
        }
        val header = horizontal()
        header.addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(button(tr("Close", "Закрыть")) { finish() })
        root.addView(header)
        nav = horizontal()
        backButton = weightedButton(nav, "←", tr("Previous preview", "Предыдущая страница")) {
            history.back(); display()
        }
        forwardButton = weightedButton(nav, "→", tr("Next preview", "Следующая страница")) {
            history.forward(); display()
        }
        weightedButton(nav, "↻", tr("Reload offline preview", "Обновить предпросмотр")) { display() }
        weightedButton(nav, tr("Example", "Пример"), tr("Open built-in example", "Открыть встроенный пример")) {
            history.push(OfflineHtml.example()); display()
        }
        root.addView(nav)
        val mode = horizontal()
        editButton = weightedButton(mode, tr("Edit HTML", "HTML-код"), tr("Edit HTML source", "Редактировать HTML")) {
            if (editing) display() else edit()
        }
        renderButton = weightedButton(mode, tr("Render", "Показать"), tr("Render pasted HTML", "Показать вставленный HTML")) {
            val page = OfflineHtml.pasted(editor.text.toString())
            if (page == null) {
                say("HTML exceeds 128K characters.", "HTML длиннее 128 тыс. символов.")
            } else {
                history.push(page)
                display()
            }
        }
        root.addView(mode)
        status = TextView(this).apply { textSize = 12f; maxLines = 3; ellipsize = TextUtils.TruncateAt.END }
        root.addView(status)
        previewHost = FrameLayout(this)
        root.addView(previewHost, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        editor = EditText(this).apply {
            gravity = Gravity.TOP or Gravity.START
            typeface = Typeface.MONOSPACE
            textSize = 14f
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setSingleLine(false)
            setHorizontallyScrolling(false)
            isSaveEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            hint = tr("Paste HTML here", "Вставьте HTML сюда")
            filters = arrayOf(InputFilter { source, start, end, dest, dstart, dend ->
                if (dest.length - (dend - dstart) + (end - start) > OfflineHtml.MAX_CHARS) {
                    say("Paste rejected: maximum 128K characters.", "Вставка отклонена: максимум 128 тыс. символов.")
                    // Retain selection contents rather than partially pasting/truncating.
                    dest.subSequence(dstart, dend)
                } else null
            })
            visibility = View.GONE
        }
        root.addView(editor, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        display()
    }

    private fun horizontal() = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
    }

    private fun button(label: String, action: () -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        minWidth = 0
        minimumWidth = 0
        minHeight = dp(44)
        minimumHeight = dp(44)
        setPadding(dp(6), 0, dp(6), 0)
        setOnClickListener { action() }
    }

    private fun weightedButton(parent: LinearLayout, label: String, description: String, action: () -> Unit): Button =
        button(label, action).also {
            it.contentDescription = description
            parent.addView(it, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }

    private fun edit() {
        editing = true
        web?.onPause()
        previewHost.visibility = View.GONE
        nav.visibility = View.GONE
        editor.visibility = View.VISIBLE
        editor.setText(history.current.html)
        editor.clearFocus()
        root.requestFocus()
        editButton.text = tr("Cancel", "Отмена")
        editButton.contentDescription = tr("Cancel editing", "Отменить редактирование")
        renderButton.isEnabled = true
        say("Paste HTML/CSS · 128K characters maximum. No network or JavaScript.",
            "Вставьте HTML/CSS · до 128 тыс. символов. Без сети и JavaScript.")
    }

    private fun display() {
        editing = false
        (getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)
            ?.hideSoftInputFromWindow(editor.windowToken, 0)
        root.requestFocus()
        editor.visibility = View.GONE
        nav.visibility = View.VISIBLE
        previewHost.visibility = View.VISIBLE
        editButton.text = tr("Edit HTML", "HTML-код")
        editButton.contentDescription = tr("Edit HTML source", "Редактировать HTML")
        renderButton.isEnabled = false
        backButton.isEnabled = history.canBack
        forwardButton.isEnabled = history.canForward
        val w = web ?: createWebView() ?: return
        w.onResume()
        say("Offline · JavaScript and all network requests disabled.",
            "Офлайн · JavaScript и все сетевые запросы отключены.")
        // There is no loadUrl, arbitrary base URL, file reader, network fetch, cookie
        // import, or native bridge here. All content comes from OfflineHtml.document.
        w.loadDataWithBaseURL(OfflineHtml.BASE, OfflineHtml.document(history.current), "text/html", "UTF-8", null)
    }

    @Suppress("DEPRECATION")
    private fun createWebView(): WebView? {
        var created: WebView? = null
        return try {
            // The manifest assigns this Activity its own process. Put WebView's
            // profile there before any Chromium object initializes.
            if (!profileConfigured) {
                WebView.setDataDirectorySuffix("ocm_offline_preview")
                profileConfigured = true
            }
            val w = WebView(this)
            created = w
            w.isSaveEnabled = false
            w.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            w.settings.apply {
                javaScriptEnabled = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                blockNetworkLoads = true
                allowFileAccess = false
                allowContentAccess = false
                allowFileAccessFromFileURLs = false
                allowUniversalAccessFromFileURLs = false
                domStorageEnabled = false
                databaseEnabled = false
                saveFormData = false
                setGeolocationEnabled(false)
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_NO_CACHE
                safeBrowsingEnabled = true
                mediaPlaybackRequiresUserGesture = true
            }
            WebView.setWebContentsDebuggingEnabled(false)
            CookieManager.getInstance().apply {
                setAcceptCookie(false)
                setAcceptThirdPartyCookies(w, false)
            }
            w.setDownloadListener { _, _, _, _, _ ->
                say("Downloads are disabled in offline preview.", "Загрузки отключены в офлайн-предпросмотре.")
            }
            w.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val from = history.current
                    val next = OfflineHtml.next(from, request.url.toString(),
                        request.isForMainFrame, request.hasGesture(), request.method, request.isRedirect)
                    if (next != null && !editing && view === web) {
                        // Defer changing the page until the current navigation has been consumed.
                        view.post {
                            if (!isFinishing && !isDestroyed && !editing && view === web && history.current == from) {
                                history.push(next)
                                display()
                            }
                        }
                    } else {
                        say("Only local example links work; external links are blocked.",
                            "Работают только ссылки встроенного примера; внешние ссылки заблокированы.")
                    }
                    return true
                }
                override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean = true

                // Defense in depth: no request is handed to WebView's network stack. The
                // HTML itself arrives via loadDataWithBaseURL, not a resource request.
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                    WebResourceResponse("text/plain", "utf-8", 403, "Offline", emptyMap(), ByteArrayInputStream(ByteArray(0)))

                override fun onPageFinished(view: WebView, url: String) {
                    if (view === web && !isDestroyed) {
                        view.clearHistory() // Our bounded, in-memory history is the sole source of navigation.
                    }
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
                    if (view === web && request.isForMainFrame && !isDestroyed) {
                        say("The local document could not be displayed. Edit or reload to try again.",
                            "Локальный документ не отобразился. Измените HTML или обновите страницу.")
                    }
                }

                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                    if (view === web && request.isForMainFrame && !isDestroyed) {
                        say("A non-local document load was blocked.",
                            "Загрузка нелокального документа заблокирована.")
                    }
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    detach(view)
                    say("Preview renderer stopped. Edit or reload to try again.",
                        "Предпросмотр остановлен. Измените HTML или обновите страницу.")
                    return true
                }
            }
            previewHost.addView(w, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            web = w
            w
        } catch (_: RuntimeException) {
            created?.let { detach(it) }
            say("Android WebView is unavailable on this device. You can close the preview.",
                "Android WebView недоступен на устройстве. Предпросмотр можно закрыть.")
            null
        }
    }

    private fun detach(view: WebView) {
        if (web === view) web = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        root.requestApplyInsets()
    }

    override fun onPause() {
        web?.onPause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (!editing) web?.onResume()
    }

    override fun onDestroy() {
        web?.let { detach(it) }
        super.onDestroy()
    }

    private companion object {
        var profileConfigured = false
    }
}
