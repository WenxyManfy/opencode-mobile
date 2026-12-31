package dev.ocmobile.app.preview

import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.lang.ref.WeakReference
import java.util.concurrent.TimeUnit

// Private Activity in its own process. It never uses the coding app's server,
// credentials, project, WebView, external intents, preferences or browser history.
private class PackagedReaderChild(private val process: Process) : PublicReaderChild {
    override val stdin: OutputStream get() = process.outputStream
    override val stdout: InputStream get() = process.inputStream
    override fun waitFor(millis: Long): Boolean = process.waitFor(millis, TimeUnit.MILLISECONDS)
    override fun exitCode(): Int = process.exitValue()
    override fun terminate() { process.destroyForcibly() }
}

private fun startPackagedReader(binary: File): PublicReaderChild {
    // The package installs this fixed PIE as a native executable. No shell and
    // no URL argument: the complete bounded frame goes only to private stdin.
    if (!binary.isFile) throw IllegalStateException("Public reader unavailable")
    val builder = ProcessBuilder(binary.absolutePath)
    builder.directory(File("/"))
    builder.environment().clear()
    builder.redirectError(File("/dev/null"))
    return PackagedReaderChild(builder.start())
}

class PublicReaderActivity : Activity() {
    private lateinit var root: LinearLayout
    private lateinit var address: EditText
    private lateinit var read: Button
    private lateinit var cancel: Button
    private lateinit var back: Button
    private lateinit var status: TextView
    private lateinit var pageAddress: TextView
    private lateinit var linkList: LinearLayout
    private lateinit var result: TextView
    private val history = PublicReaderHistory()
    private lateinit var scroll: ScrollView
    private var running: PublicReaderHandle? = null
    private var generation = 0L
    private var visible = false
    private var rejectedLarge = false

    private fun words(ru: String, en: String): String =
        if (resources.configuration.locales[0].language == "ru") ru else en

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        // Do not restore an address/result, even if Android restores this Activity.
        // No incoming Intent data/extras are interpreted as navigation.
        super.onCreate(null)
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        window.setDecorFitsSystemWindows(false)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(12))
            // Target SDK 36 draws edge-to-edge. Retain the reader's base
            // padding, plus the active system bars, cutout and keyboard.
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
                )
                view.setPadding(bars.left + dp(16), bars.top + dp(12), bars.right + dp(16), bars.bottom + dp(12))
                insets
            }
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        header.addView(TextView(this).apply {
            text = words("Публичная страница", "Public page reader")
            textSize = 20f
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(Button(this).apply {
            text = words("Закрыть", "Close")
            setOnClickListener { finish() }
        })
        root.addView(header)
        root.addView(TextView(this).apply {
            text = words(
                "Только публичные HTTPS-страницы. Сайт видит ваше подключение. Без входа, скриптов и автоматической навигации; текст не отправляется модели.",
                "Public HTTPS pages only. The site sees your connection. No sign-in, scripts or automatic navigation; text is not sent to the model."
            )
            textSize = 14f
            setPadding(0, dp(8), 0, dp(8))
        })
        address = EditText(this).apply {
            hint = "https://"
            contentDescription = words("Адрес публичной HTTPS-страницы", "Public HTTPS page address")
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_ACTION_NONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }
        root.addView(address, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        read = Button(this).apply {
            text = words("Прочитать", "Read page")
            setOnClickListener { startRead() }
        }
        cancel = Button(this).apply {
            text = words("Отмена", "Cancel")
            setOnClickListener { abandon(true) }
        }
        back = Button(this).apply {
            text = words("Назад", "Page back")
            setOnClickListener { pageBack() }
        }
        actions.addView(back, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        actions.addView(read, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        actions.addView(cancel, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        root.addView(actions)
        status = TextView(this).apply {
            textSize = 14f
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            setPadding(0, dp(6), 0, dp(6))
        }
        root.addView(status)
        address.filters = arrayOf(InputFilter { source, start, end, dest, dstart, dend ->
            val length = dest.length.toLong() - (dend - dstart) + (end - start)
            if (length > PublicReaderWire.MAX_URL) {
                rejectedLarge = true
                status.text = words("Адрес слишком длинный. Измените его.", "Address too long. Edit it.")
                // Reject the whole edit, rather than silently accepting a
                // truncated address that might contact the wrong path.
                dest.subSequence(dstart, dend)
            } else {
                rejectedLarge = false
                null
            }
        })
        scroll = ScrollView(this).apply {
            isSaveEnabled = false
            isSaveFromParentEnabled = false
        }
        result = TextView(this).apply {
            textSize = 16f
            setTextIsSelectable(false)
            autoLinkMask = 0
            linksClickable = false
            movementMethod = null
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            setPadding(0, dp(4), 0, dp(8))
        }
        val document = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        }
        pageAddress = TextView(this).apply {
            textSize = 14f
            textDirection = View.TEXT_DIRECTION_LTR
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            autoLinkMask = 0
            linksClickable = false
            movementMethod = null
            setTextIsSelectable(false)
            setPadding(0, dp(4), 0, dp(4))
        }
        linkList = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isSaveEnabled = false
            isSaveFromParentEnabled = false
        }
        document.addView(pageAddress)
        document.addView(linkList)
        document.addView(result)
        scroll.addView(document, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT))
        root.addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        root.requestApplyInsets()
        controls(false)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        root.requestApplyInsets()
    }

    override fun onStart() {
        super.onStart()
        visible = true
    }

    private fun controls(busy: Boolean) {
        read.isEnabled = !busy
        cancel.isEnabled = busy
        address.isEnabled = !busy
        back.isEnabled = !busy && history.canBack
        for (index in 0 until linkList.childCount) linkList.getChildAt(index).isEnabled = !busy
    }

    private fun fillCandidate(page: PublicReaderHistory.Page, candidate: String) {
        if (!visible || running != null) return
        val exact = history.choose(page, candidate) ?: return
        // Explicit selection fills the editable field AND shows the exact URL.
        // No child, network, Intent or implied Read is triggered here.
        address.setText(exact)
        address.setSelection(exact.length)
        status.text = words("Адрес выбран. Для загрузки нажмите «Читать».", "Address selected. Press Read page to load it.")
    }

    private fun renderPage(page: PublicReaderHistory.Page?) {
        linkList.removeAllViews()
        pageAddress.text = page?.address ?: ""
        result.text = page?.reply?.text ?: ""
        if (page != null && page.reply.links.isNotEmpty()) {
            linkList.addView(TextView(this).apply {
                text = words(
                    "Непроверенные ссылки из исходного текста. Нажатие только заполняет адрес; затем нажмите «Читать». Некоторые ссылки могут быть скрыты на исходной странице.",
                    "Untrusted links from page source. Tap to fill the address, then press Read page. Some source links may not be visible on the original page."
                )
                textSize = 13f
                isSaveEnabled = false
                isSaveFromParentEnabled = false
                setPadding(0, dp(4), 0, dp(4))
            })
            for (candidate in page.reply.links) {
                linkList.addView(Button(this).apply {
                    // Show the exact destination, never a site-supplied label
                    // or clickable HTML. The user must press Read separately.
                    text = candidate
                    isAllCaps = false
                    textDirection = View.TEXT_DIRECTION_LTR
                    gravity = Gravity.START or Gravity.CENTER_VERTICAL
                    autoLinkMask = 0
                    linksClickable = false
                    movementMethod = null
                    setTextIsSelectable(false)
                    isSaveEnabled = false
                    isSaveFromParentEnabled = false
                    setOnClickListener { fillCandidate(page, candidate) }
                }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            }
        }
        scroll.scrollTo(0, 0)
    }

    private fun pageBack() {
        if (!visible || running != null) return
        val page = history.back() ?: return
        address.setText(page.address)
        address.setSelection(page.address.length)
        renderPage(page)
        controls(false)
        status.text = words("Предыдущая страница из памяти. Запрос не выполнялся.", "Previous page from memory. No request was made.")
    }

    private fun startRead() {
        if (!visible || running != null) return
        if (rejectedLarge) {
            status.text = words("Адрес слишком длинный. Измените его.", "Address too long. Edit it.")
            return
        }
        val typed = address.text.toString()
        val binary = File(applicationInfo.nativeLibraryDir, "libocm_public_reader.so")
        val token = ++generation
        val weak = WeakReference(this)
        val dispatch = Handler(Looper.getMainLooper())
        val start = PublicReaderWorker.shared.start(typed, { startPackagedReader(binary) }) { reply ->
            // The worker retains only a weak Activity reference. A dismissed
            // Activity or earlier generation must not land a late result.
            dispatch.post { weak.get()?.completed(token, reply) }
        }
        when (start) {
            is PublicReaderStart.Started -> {
                history.started(token, typed)
                running = start.handle
                controls(true)
                status.text = words("Читаем страницу…", "Reading page…")
                val ime = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                ime?.hideSoftInputFromWindow(address.windowToken, 0)
                address.clearFocus()
            }
            PublicReaderStart.Invalid -> status.text = message(PublicReaderReply.Failure.INVALID_URL)
            PublicReaderStart.Busy -> status.text = message(PublicReaderReply.Failure.BUSY)
            PublicReaderStart.Unavailable -> status.text = message(PublicReaderReply.Failure.NETWORK)
        }
    }

    private fun completed(token: Long, reply: PublicReaderReply) {
        if (!visible || isFinishing || isDestroyed || token != generation || running == null) return
        if (!history.completed(token, reply)) return
        running = null
        when (reply) {
            is PublicReaderReply.Text -> {
                // Inert plain text only, not Html.fromHtml, Linkify, Markdown,
                // WebView, a browser action or an agent input.
                renderPage(history.current)
                status.text = if (reply.truncated)
                    words("Текст сокращён до лимита.", "Text truncated at the reader limit.")
                else words("Готово. Только текст.", "Done. Text only.")
            }
            is PublicReaderReply.Failure -> {
                // Leave the last successful page and its cached Back history.
                status.text = message(reply)
            }
        }
        controls(false)
    }

    private fun message(error: PublicReaderReply.Failure): String = when (error) {
        PublicReaderReply.Failure.INVALID_URL -> words("Введите публичный HTTPS-адрес без логина, запроса или фрагмента.", "Enter a public HTTPS address without credentials, query or fragment.")
        PublicReaderReply.Failure.DENIED -> words("Непубличный или неоднозначный адрес заблокирован.", "Non-public or ambiguous destination blocked.")
        PublicReaderReply.Failure.BUSY -> words("Предыдущий запрос ещё завершает работу. Попробуйте позже.", "The previous request is still shutting down. Try later.")
        PublicReaderReply.Failure.TIMEOUT -> words("Истекло время чтения страницы.", "The page request timed out.")
        PublicReaderReply.Failure.REDIRECT -> words("Страница перенаправляет. Введите публичный адрес самостоятельно.", "This page redirects. Enter its public destination explicitly.")
        PublicReaderReply.Failure.HTTP_STATUS -> words("Сайт вернул ошибку HTTP.", "The site returned an HTTP error.")
        PublicReaderReply.Failure.CONTENT, PublicReaderReply.Failure.ENCODING, PublicReaderReply.Failure.UTF8 ->
            words("Поддерживается только обычный текст или HTML в UTF-8 без сжатия.", "Only uncompressed UTF-8 HTML or plain text is supported.")
        PublicReaderReply.Failure.TOO_LARGE -> words("Страница превышает лимит.", "The page exceeds the reader limit.")
        PublicReaderReply.Failure.EMPTY -> words("Не найден читаемый текст.", "No readable text found.")
        PublicReaderReply.Failure.CANCELLED -> words("Чтение отменено.", "Reading canceled.")
        PublicReaderReply.Failure.NETWORK, PublicReaderReply.Failure.PROTOCOL ->
            words("Не удалось безопасно прочитать страницу.", "Could not safely read the page.")
    }

    private fun abandon(show: Boolean) {
        generation++
        running?.cancel()
        running = null
        history.cancelPending()
        if (!show) history.clear()
        if (::read.isInitialized) {
            if (!show) {
                renderPage(null)
                address.setText("")
                rejectedLarge = false
            }
            controls(false)
            status.text = if (show) message(PublicReaderReply.Failure.CANCELLED) else ""
        }
    }

    override fun onStop() {
        visible = false
        abandon(false)
        super.onStop()
    }

    override fun onDestroy() {
        visible = false
        abandon(false)
        super.onDestroy()
    }
}
