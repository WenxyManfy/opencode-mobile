package dev.ocmobile.app.preview

import android.app.Activity
import android.app.AlertDialog
import android.app.AppComponentFactory
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.PixelFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.system.Os
import android.system.OsConstants
import android.util.Log
import android.view.Window
import dev.rune.RuneActivity
import java.io.File
import java.security.MessageDigest
import kotlin.concurrent.thread

// A Desktop window owns the credentials of the child that created it. Never publish
// another child's credentials until that window has completed native destruction.
// Use a short separate lock: the UI cannot wait for the potentially slow Bun boot.
private class ServiceWindow {
    @Volatile var desktop: DesktopActivity? = null
        private set
    @Volatile var retained = false
        private set
    @Volatile var starting = false
        private set

    @Synchronized fun beginStart(ready: () -> Boolean): Boolean {
        if (ready()) return false
        check(desktop == null && !retained && !starting) { "Previous local window has not closed" }
        starting = true
        return true
    }

    @Synchronized fun endStart() { starting = false }

    @Synchronized fun bind(activity: DesktopActivity, ready: () -> Boolean): Boolean {
        if (starting || desktop != null || (!retained && !ready())) return false
        retained = false
        desktop = activity
        return true
    }

    @Synchronized fun release(activity: DesktopActivity, keepHost: Boolean) {
        if (desktop === activity) {
            retained = keepHost
            desktop = null
        }
    }
}

// Wait for the real OpenCode service off the UI thread. Do not allow an intent to supply a URL,
// a password or the executable. The server chooses a free loopback port on its first launch.
internal object Core {
    @Volatile private var child: Process? = null
    private val window = ServiceWindow()
    fun exitedChild(): Process? = if (window.starting) null else child?.takeUnless { it.isAlive }
    fun running() = !window.starting && child?.isAlive == true
    fun desktopOwner() = window.desktop
    fun bindDesktop(activity: DesktopActivity) = window.bind(activity) { child?.isAlive == true }
    fun hasRetainedDesktop() = window.retained
    fun releaseDesktop(activity: DesktopActivity, keepHost: Boolean) = window.release(activity, keepHost)

    private fun cached(file: File): Boolean = runCatching {
        val mode = Os.lstat(file.path).st_mode
        if (!OsConstants.S_ISREG(mode) || (mode and 0x92) != 0) return false // writable by anyone
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val length = input.read(buffer)
                if (length == -1) break
                digest.update(buffer, 0, length)
            }
        }
        digest.digest().joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') } == SERVICE_SHA256
    }.getOrDefault(false)

    private fun service(ctx: Context): File {
        val cache = ctx.codeCacheDir
        val js = File(cache, "server.mjs")
        if (cached(js)) {
            Log.i("OpenCode", "Verified cached service")
            return js
        }
        val tmp = File.createTempFile("server", ".tmp", cache)
        try {
            tmp.outputStream().use { out ->
                check(tmp.setReadOnly())
                ctx.assets.open("server.mjs").use { it.copyTo(out, 64 * 1024) }
            }
            Os.rename(tmp.absolutePath, js.absolutePath)
        } finally { tmp.delete() }
        Log.i("OpenCode", "Installed service asset")
        return js
    }

    @Synchronized fun start(ctx: Context) {
        if (!window.beginStart { child?.isAlive == true }) return
        try { launch(ctx) } finally { window.endStart() }
    }

    private fun launch(ctx: Context) {
        val home = ctx.filesDir.canonicalFile
        val cache = ctx.codeCacheDir
        val js = service(ctx)
        val libraries = ctx.applicationInfo.nativeLibraryDir
        val builder = ProcessBuilder(File(libraries, "libbun.so").absolutePath,
            "--no-env-file", "--no-install", js.absolutePath).directory(home)
        val dirs = mapOf("HOME" to home.absolutePath, "XDG_DATA_HOME" to File(home,"data").absolutePath,
            "XDG_CONFIG_HOME" to File(home,"config").absolutePath,"XDG_CACHE_HOME" to File(home,"cache").absolutePath,
            "XDG_STATE_HOME" to File(home,"state").absolutePath,"TMPDIR" to cache.absolutePath,
            "SHELL" to "/system/bin/sh") + Commands.environment(ctx.noBackupFilesDir, libraries)
        dirs.forEach { (key,value) -> Os.setenv(key,value,true) }
        Os.setenv("RUNE_DIRS_ROOT", File(home, "desktop").absolutePath, true)
        builder.environment().apply {
            remove("OPENCODE_SERVER_PASSWORD")
            remove("OPENCODE_SERVER_URL")
            putAll(dirs)
            // A background tool must not wait forever for a terminal password prompt.
            put("GIT_TERMINAL_PROMPT", "0")
            put("OCM_HOME",home.absolutePath)
            put("OPENCODE_RIPGREP_PATH", File(libraries, "librg.so").absolutePath)
            put("OCM_KEY_STDIN", "1")
            put("OCM_RESUME_SESSIONS", "1")
            put("OCM_TASK_EVENTS", "1")
            put("OCM_PORT",ctx.getSharedPreferences("service",0).getInt("port",0).toString())
        }
        builder.redirectError(File("/dev/null"))
        // Bun can parse the bundle during the Keystore round trip. Its first
        // operation before opening the database is to receive this key.
        val proc = builder.start()
        try {
            val key = ProviderKey.load(ctx)
            try {
                proc.outputStream.write(key)
                proc.outputStream.flush()
            } finally { key.fill(0) }
        } catch (e: Exception) {
            proc.destroyForcibly()
            throw e
        }
        val handler = Handler(Looper.getMainLooper())
        val timeout = Runnable { proc.destroyForcibly() }
        // Cross-architecture software emulation can take minutes to execute even a cold JS import.
        val emulated = Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish"
        handler.postDelayed(timeout, if (emulated) 1_200_000L else 90_000L)
        try {
            val output = proc.inputStream.bufferedReader()
            val ready = Regex("OCM_READY ([0-9]{1,5}) ([a-f0-9-]{72})")
            val match = generateSequence { output.readLine() }.mapNotNull { ready.matchEntire(it) }.first()
            val port = match.groupValues[1].toInt()
            check(port in 1024..65535)
            ctx.getSharedPreferences("service",0).edit().putInt("port",port).apply()
            Os.setenv("OPENCODE_SERVER_URL", "http://127.0.0.1:$port", true)
            Os.setenv("OPENCODE_SERVER_PASSWORD", match.groupValues[2], true)
            child = proc
            handler.post { TaskMonitor.attach(ctx, proc) }
            Log.i("OpenCode", "Local service ready")
            thread(name="opencode-output", isDaemon=true) {
                runCatching {
                    output.useLines { lines ->
                        lines.forEach { line ->
                            if (line.startsWith("OCM_TASK ") && line.length <= 160) {
                                handler.post { TaskMonitor.receive(ctx, proc, line) }
                            }
                        }
                    }
                }
                handler.post { TaskMonitor.detach(ctx, proc) }
                val code = proc.waitFor()
                handler.post { TaskMonitor.childExited(proc) }
                Log.w("OpenCode", "Local service stopped ($code)")
            }
        } catch (e: Exception) {
            if (proc.isAlive) proc.destroyForcibly() else Log.e("OpenCode", "Local service failed at startup (${proc.exitValue()})")
            throw e
        } finally { handler.removeCallbacks(timeout) }
    }
}

// The public launcher never forwards the original Intent. Copy only the bounded plain
// text; URI grants, ClipData, HTML, subjects, flags and unrelated extras stay outside Rune.
private object ShareDraft {
    private const val MAX_BYTES = 16 * 1024
    private const val MAX_LINES = 200

    fun isShare(intent: Intent?): Boolean =
        intent != null && intent.action == Intent.ACTION_SEND &&
            (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0

    fun target(context: Context, intent: Intent?, destination: Class<out Activity>): Intent? {
        val source = intent ?: return null
        if (!isShare(source) || source.type != "text/plain") return null
        val raw = runCatching { source.getCharSequenceExtra(Intent.EXTRA_TEXT) }.getOrNull() ?: return null
        if (raw.length !in 1..MAX_BYTES) return null
        val text = raw.toString()
        if (text.isBlank() || text.contains('\u0000') ||
            text.toByteArray(Charsets.UTF_8).size > MAX_BYTES ||
            text.count { it == '\n' } >= MAX_LINES) return null
        return Intent(context, destination).apply {
            action = Intent.ACTION_SEND
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, text)
        }
    }

    fun unavailable(context: Context) {
        android.widget.Toast.makeText(context,
            if (context.resources.configuration.locales[0].language == "ru")
                "Не удалось принять текст. Поделитесь обычным текстом до 16 КиБ и 200 строк."
            else "Could not receive text. Share plain text up to 16 KiB and 200 lines.",
            android.widget.Toast.LENGTH_LONG).show()
    }
}

// Rune has a second notification mechanism besides TaskMonitor. A system tap
// may contain a server-specific route, permission answer or plugin callback.
// Do not decode/replay its payload while the embedded child is dead. Recognize
// only the pinned Rune envelope for a user-facing refusal, not authorization.
private object RuneNotification {
    fun isFresh(intent: Intent?): Boolean {
        if (intent == null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return false
        return runCatching {
            intent.getStringExtra("dev.rune.notify.NOTIFICATION_PAYLOAD") != null ||
                intent.getStringExtra("dev.rune.notify.NOTIFICATION_ID") != null
        }.getOrDefault(false)
    }

    fun unavailable(context: Context) {
        val ru = context.resources.configuration.locales[0].language == "ru"
        android.widget.Toast.makeText(context,
            if (ru) "Уведомление не обработано: локальный сервер остановлен. Откройте нужный чат или ожидающий запрос вручную."
            else "Notification was not handled: the local server stopped. Open its chat or pending request manually.",
            android.widget.Toast.LENGTH_LONG).show()
    }
}

class MainActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private var target: Intent? = null
    private var resumed = false
    private var booting = false
    private var failed = false
    private var failureDialog: AlertDialog? = null
    private var waits = 0
    private val waitForWindow = Runnable { advanceLaunch() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        window.setDecorFitsSystemWindows(false)
        val owner = Core.desktopOwner()
        if (!Core.running() && (owner == null || owner.isFinishing)) {
            setContentView(LaunchWordmark.begin(this))
        }
        // A notification posted without a Rune Activity can target this public
        // launcher. We never forward its raw extras; explicitly report refusal.
        if (savedInstanceState == null && !Core.running() && RuneNotification.isFresh(intent)) {
            RuneNotification.unavailable(this)
        }
        // A fresh user share takes priority over an old notification target. Do not replay
        // consumed shares during activity restoration or forward untrusted intent metadata.
        val notification = TaskMonitor.takeTarget(this)
        val shared = if (savedInstanceState == null) ShareDraft.target(this, intent, DesktopActivity::class.java) else null
        if (savedInstanceState == null && ShareDraft.isShare(intent) && shared == null) ShareDraft.unavailable(this)
        target = shared ?: notification ?: Intent(this, DesktopActivity::class.java)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        advanceLaunch()
    }

    override fun onPause() {
        resumed = false
        handler.removeCallbacks(waitForWindow)
        super.onPause()
    }

    private fun advanceLaunch() {
        val destination = target ?: return
        if (!resumed || isFinishing || isDestroyed || booting || failureDialog != null) return
        val owner = Core.desktopOwner()
        if (owner != null) {
            // singleTask will deliver a fresh intent to the existing window, even
            // if Bun stopped. In particular, a share must not replace the child
            // behind a still-open remote tab or local composer.
            if (!owner.isFinishing && !owner.isDestroyed) return open(destination)
            // Confirmed recovery finished the old Activity. Wait for onDestroy,
            // not merely onPause/isFinishing. No boot while the UI is backgrounded.
            if (++waits < 120) {
                handler.removeCallbacks(waitForWindow)
                handler.postDelayed(waitForWindow, 100)
            } else showFailure()
            return
        }
        // Rune parks the native host across config recreation. Let the replacement
        // rebind to it, never swap authentication while that host can still exist.
        if (Core.hasRetainedDesktop()) return open(destination)
        if (failed) return showFailure()
        booting = true
        thread(name="opencode-boot") {
            val started = runCatching { Core.start(applicationContext) }
                .onFailure { Log.e("OpenCode", "Startup: ${it.javaClass.simpleName}") }.isSuccess
            runOnUiThread {
                booting = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                failed = !started || !Core.running()
                if (resumed) {
                    if (failed) advanceLaunch() else open(destination)
                }
            }
        }
    }

    private fun open(destination: Intent) {
        target = null
        handler.removeCallbacks(waitForWindow)
        startActivity(destination.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION))
        finish()
    }

    private fun showFailure() {
        if (failureDialog != null) return
        // Don't discard a saved service port while an old window still owns it.
        if (Core.desktopOwner() == null && failed && !Core.running()) {
            getSharedPreferences("service",0).edit().remove("port").apply()
        }
        val ru = resources.configuration.locales[0].language == "ru"
        lateinit var dialog: AlertDialog
        dialog = AlertDialog.Builder(this).setTitle("OpenCode")
            .setMessage(if (ru) "Не удалось открыть локальный сервер OpenCode. Повторите попытку." else "Could not open the local OpenCode server. Please retry.")
            .setPositiveButton(if (ru) "Повторить" else "Retry") { _, _ ->
                if (failureDialog === dialog) {
                    failureDialog = null
                    failed = false
                    waits = 0
                    advanceLaunch()
                }
            }
            .setNegativeButton(if (ru) "Закрыть" else "Close") { _, _ -> finish() }
            .setOnCancelListener { finish() }.create()
        failureDialog = dialog
        dialog.setOnDismissListener { if (failureDialog === dialog) failureDialog = null }
        dialog.show()
    }
}

// Android can restore the top Activity directly when it reclaims a process. Starting Rune before
// the new authenticated endpoint exists would create a window with the wrong server settings.
class ActivityFactory : AppComponentFactory() {
    override fun instantiateActivity(cl: ClassLoader, className: String, intent: Intent?): Activity {
        if (className == DesktopActivity::class.java.name) {
            val desktop = super.instantiateActivity(cl, className, intent) as DesktopActivity
            return if (Core.bindDesktop(desktop)) desktop else RestartActivity()
        }
        return super.instantiateActivity(cl, className, intent)
    }
}

class RestartActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(null)
        if (savedInstanceState == null && !Core.running() && RuneNotification.isFresh(intent)) {
            RuneNotification.unavailable(this)
        }
        // Only this replacement of the non-exported DesktopActivity accepts a tap.
        // MainActivity is a public launcher; pass a fresh text-only share if one was pending.
        val shared = if (savedInstanceState == null) ShareDraft.target(this, intent, MainActivity::class.java) else null
        fun openLauncher() {
            if (isFinishing || isDestroyed) return
            if (savedInstanceState == null) TaskMonitor.rememberTap(intent)
            startActivity(shared ?: Intent(this, MainActivity::class.java))
            finish()
        }
        // Process restoration after Android reclaimed us still takes the normal path.
        // But READY -> exit -> instantiateActivity is not a reason to spin the launcher.
        if (Core.exitedChild() == null && Core.desktopOwner() == null) openLauncher() else {
            val ru = resources.configuration.locales[0].language == "ru"
            AlertDialog.Builder(this).setTitle("OpenCode")
                .setMessage(if (ru) "Локальный сервер остановился при запуске." else "The local server stopped during startup.")
                .setPositiveButton(if (ru) "Повторить" else "Retry") { _, _ -> openLauncher() }
                .setNegativeButton(if (ru) "Закрыть" else "Close") { _, _ -> finish() }
                .setOnCancelListener { finish() }.show()
        }
    }
}

class DesktopActivity : RuneActivity() {
    private var densityDpi = 0
    private var resumed = false
    private var stopped: Process? = null
    private var recoveryButton: android.widget.Button? = null
    private var recoveryDialog: AlertDialog? = null
    private val recoveryHandler = Handler(Looper.getMainLooper())
    private var checkId = 0L
    private var remainingChecks = 0
    private val scan = Runnable { renderRecovery() }
    private val verify = object : Runnable {
        override fun run() {
            val child = stopped ?: return
            if (!eligible(child)) return clearRecovery()
            when (recoveryScope(checkId)) {
                1 -> {
                    // A plain launcher intent only. Never replay a share, notification,
                    // command, model message or tool. No start without a fresh user tap.
                    clearRecovery()
                    finish()
                    startActivity(Intent(this@DesktopActivity, MainActivity::class.java))
                }
                0 -> if (--remainingChecks > 0) recoveryHandler.postDelayed(this, 80)
                    else { checkId = 0; renderRecovery() }
                else -> { checkId = 0; renderRecovery() }
            }
        }
    }

    companion object {
        // Positive request ids are unique across Activity recreation in this process.
        private val serial = java.util.concurrent.atomic.AtomicLong()
    }
    private external fun localRecoveryScope(request: Long): Int
    private fun recoveryScope(request: Long) =
        try { localRecoveryScope(request) } catch (_: UnsatisfiedLinkError) { -1 }
    private fun eligible(proc: Process) = resumed && TaskMonitor.isVisible(this) && !isDestroyed && !isFinishing && Core.exitedChild() === proc
    private fun clearRecovery() {
        recoveryHandler.removeCallbacks(scan)
        recoveryHandler.removeCallbacks(verify)
        recoveryDialog?.dismiss()
        recoveryDialog = null
        recoveryButton?.let { (it.parent as? android.view.ViewGroup)?.removeView(it) }
        recoveryButton = null
        stopped = null
        checkId = 0
    }

    internal fun serviceStopped(child: Process) {
        if (!eligible(child) || stopped === child) return
        clearRecovery()
        stopped = child
        renderRecovery()
    }

    private fun renderRecovery() {
        val child = stopped ?: return
        if (!eligible(child)) return clearRecovery()
        val local = recoveryScope(0) == 1
        val ru = resources.configuration.locales[0].language == "ru"
        if (!local) {
            recoveryDialog?.dismiss()
            recoveryDialog = null
            recoveryButton?.let { (it.parent as? android.view.ViewGroup)?.removeView(it) }
            recoveryButton = null
        } else if (recoveryButton == null) {
            val button = android.widget.Button(this)
            button.text = if (ru) "Локальный сервер остановлен · Восстановить" else "Local server stopped · Recover"
            button.setOnClickListener {
                if (!eligible(child) || recoveryScope(0) != 1 || recoveryDialog != null || checkId != 0L) return@setOnClickListener
                lateinit var dialog: AlertDialog
                dialog = AlertDialog.Builder(this).setTitle(if (ru) "Восстановить локальный сервер?" else "Recover the local server?")
                    .setMessage(if (ru) "Интерфейс откроется заново. Несохранённый текст может потеряться. Можно отменить и скопировать черновик."
                        else "The app window will reopen. Unsaved text may be lost. Cancel to copy your draft first.")
                    .setNegativeButton(if (ru) "Отмена" else "Cancel") { _, _ -> }
                    .setPositiveButton(if (ru) "Перезапустить" else "Restart") { _, _ ->
                        if (recoveryDialog === dialog && eligible(child) && recoveryScope(0) == 1 && checkId == 0L) {
                            checkId = serial.incrementAndGet()
                            remainingChecks = 15
                            verify.run()
                        }
                    }.create()
                recoveryDialog = dialog
                dialog.setOnDismissListener { if (recoveryDialog === dialog) recoveryDialog = null }
                dialog.show()
            }
            val wrap = android.view.ViewGroup.LayoutParams.WRAP_CONTENT
            addContentView(button, android.widget.FrameLayout.LayoutParams(wrap, wrap, android.view.Gravity.BOTTOM or android.view.Gravity.CENTER_HORIZONTAL))
            recoveryButton = button
        }
        // A remote tab can become local (or vice versa) while disconnected. Only
        // sample the rendered route while the dead child's Activity is resumed.
        recoveryHandler.removeCallbacks(scan)
        recoveryHandler.postDelayed(scan, 1000)
    }

    override fun createSplashView(): android.view.View? = LaunchWordmark.resume(this)

    override fun onCreate(savedInstanceState: Bundle?) {
        // Rune does not dispatch restored intents; also clear the old SEND before
        // a service restart can see it again in onResume.
        if (savedInstanceState != null && intent?.action == Intent.ACTION_SEND) {
            setIntent(Intent(this, DesktopActivity::class.java))
        } else if (!Core.running()) {
            if (savedInstanceState == null) reportUndelivered(intent)
            setIntent(Intent(this, DesktopActivity::class.java))
        }
        super.onCreate(savedInstanceState)
        densityDpi = resources.configuration.densityDpi
        runeView.onFirstFrame = {
            LaunchWordmark.finish()
            Log.i("OpenCode", "Desktop first frame presented")
            TaskMonitor.drain(applicationContext)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // Display size can change the density without resizing the pixel buffer. In that case
        // SurfaceView doesn't call surfaceChanged and Rune keeps the old scale until rotation.
        if (newConfig.densityDpi == densityDpi) return
        densityDpi = newConfig.densityDpi
        val holder = runeView.holder
        val frame = holder.surfaceFrame
        if (holder.surface.isValid && !frame.isEmpty) {
            runeView.surfaceChanged(holder, PixelFormat.UNKNOWN, frame.width(), frame.height())
        }
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (Core.running() && intent?.action == Intent.ACTION_VIEW) setIntent(Intent(this, DesktopActivity::class.java))
        TaskMonitor.resume(this)
        Core.exitedChild()?.let { serviceStopped(it) }
    }

    override fun onPause() {
        resumed = false
        clearRecovery()
        super.onPause()
        TaskMonitor.pause(this)
    }

    override fun onDestroy() {
        clearRecovery()
        TaskMonitor.pause(this)
        super.onDestroy()
        Core.releaseDesktop(this, isChangingConfigurations)
    }

    private fun reportUndelivered(source: Intent?) {
        val ru = resources.configuration.locales[0].language == "ru"
        val message = when {
            ShareDraft.isShare(source) -> if (ru)
                "Текст не принят: локальный сервер остановлен. После восстановления поделитесь текстом снова."
                else "Text was not received: the local server stopped. Share it again after recovery."
            TaskMonitor.isFreshTap(source) -> if (ru)
                "Чат не открыт: локальный сервер остановлен. После восстановления откройте нужный чат из истории."
                else "Chat was not opened: the local server stopped. Open it from history after recovery."
            RuneNotification.isFresh(source) -> return RuneNotification.unavailable(this)
            else -> return
        }
        android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_LONG).show()
    }

    override fun dispatchNotificationIntent(intent: Intent?): Boolean {
        // Also cover death between onCreate/onNewIntent's check and Rune's
        // separate dispatch hook. Healthy notifications retain Rune's nonce
        // handling and exact remote-server routing unchanged.
        if (!Core.running()) {
            if (RuneNotification.isFresh(intent)) RuneNotification.unavailable(this)
            return false
        }
        return super.dispatchNotificationIntent(intent)
    }

    override fun dispatchShareIntent(intent: Intent?): Boolean {
        if (!ShareDraft.isShare(intent)) return false
        if (!Core.running()) {
            setIntent(Intent(this, DesktopActivity::class.java))
            reportUndelivered(intent)
            return false
        }
        val sanitized = ShareDraft.target(this, intent, DesktopActivity::class.java)
        // The native hook must not see the original extras or a share again on later recreation.
        setIntent(Intent(this, DesktopActivity::class.java))
        val received = sanitized != null && super.dispatchShareIntent(sanitized)
        if (!received) ShareDraft.unavailable(this)
        return received
    }

    override fun onNewIntent(intent: Intent) {
        if (!Core.running()) {
            // Rune dispatches VIEW before SHARE in super.onNewIntent. Never pass
            // a new local target to a disconnected or stale native endpoint.
            reportUndelivered(intent)
            super.onNewIntent(Intent(this, DesktopActivity::class.java))
            return
        }
        super.onNewIntent(intent)
        if (intent.action == Intent.ACTION_VIEW) setIntent(Intent(this, DesktopActivity::class.java))
    }
}
