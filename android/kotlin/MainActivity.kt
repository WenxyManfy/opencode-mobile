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

// Wait for the real OpenCode service off the UI thread. Do not allow an intent to supply a URL,
// a password or the executable. The server chooses a free loopback port on its first launch.
private object Core {
    @Volatile private var child: Process? = null
    fun running() = child?.isAlive == true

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
        if (running()) return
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

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        window.setDecorFitsSystemWindows(false)
        if (!Core.running()) {
            setContentView(LaunchWordmark.begin(this))
        }
        // A fresh user share takes priority over an old notification target. Do not replay
        // consumed shares during activity restoration or forward untrusted intent metadata.
        val notification = TaskMonitor.takeTarget(this)
        val shared = if (savedInstanceState == null) ShareDraft.target(this, intent, DesktopActivity::class.java) else null
        if (savedInstanceState == null && ShareDraft.isShare(intent) && shared == null) ShareDraft.unavailable(this)
        boot(shared ?: notification ?: Intent(this, DesktopActivity::class.java))
    }
    private fun boot(target: Intent) {
        thread(name="opencode-boot") {
            val started = runCatching { Core.start(applicationContext) }
                .onFailure { Log.e("OpenCode", "Startup: ${it.javaClass.simpleName}") }.isSuccess
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (started) {
                    startActivity(target.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION))
                    finish()
                } else {
                    getSharedPreferences("service",0).edit().remove("port").apply()
                    AlertDialog.Builder(this).setTitle("OpenCode").setMessage("Не удалось запустить локальную службу OpenCode.")
                        .setPositiveButton("Повторить") { _, _ -> boot(target) }
                        .setNegativeButton("Закрыть") { _, _ -> finish() }.setOnCancelListener { finish() }.show()
                }
            }
        }
    }
}

// Android can restore the top Activity directly when it reclaims a process. Starting Rune before
// the new authenticated endpoint exists would create a window with the wrong server settings.
class ActivityFactory : AppComponentFactory() {
    override fun instantiateActivity(cl: ClassLoader, className: String, intent: Intent?): Activity {
        if (className == DesktopActivity::class.java.name && !Core.running()) return RestartActivity()
        return super.instantiateActivity(cl, className, intent)
    }
}

class RestartActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(null)
        // Only this replacement of the non-exported DesktopActivity accepts a tap.
        // MainActivity is a public launcher; pass a fresh text-only share if one was pending.
        TaskMonitor.rememberTap(intent)
        val shared = if (savedInstanceState == null) ShareDraft.target(this, intent, MainActivity::class.java) else null
        startActivity(shared ?: Intent(this, MainActivity::class.java))
        finish()
    }
}

class DesktopActivity : RuneActivity() {
    private var densityDpi = 0

    override fun createSplashView(): android.view.View? = LaunchWordmark.resume(this)

    override fun onCreate(savedInstanceState: Bundle?) {
        // Rune does not dispatch restored intents; also clear the old SEND before
        // a service restart can see it again in onResume.
        if (savedInstanceState != null && intent?.action == Intent.ACTION_SEND) {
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
        if (!Core.running()) {
            TaskMonitor.rememberTap(intent)
            startActivity(ShareDraft.target(this, intent, MainActivity::class.java)
                ?: Intent(this, MainActivity::class.java))
            finish()
        } else {
            if (intent?.action == Intent.ACTION_VIEW) setIntent(Intent(this, DesktopActivity::class.java))
            TaskMonitor.resume(this)
        }
    }

    override fun onPause() {
        super.onPause()
        TaskMonitor.pause(this)
    }

    override fun dispatchShareIntent(intent: Intent?): Boolean {
        if (!ShareDraft.isShare(intent) || !Core.running()) return false
        val sanitized = ShareDraft.target(this, intent, DesktopActivity::class.java)
        // The native hook must not see the original extras or a share again on later recreation.
        setIntent(Intent(this, DesktopActivity::class.java))
        val received = sanitized != null && super.dispatchShareIntent(sanitized)
        if (!received) ShareDraft.unavailable(this)
        return received
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (Core.running() && intent.action == Intent.ACTION_VIEW) setIntent(Intent(this, DesktopActivity::class.java))
    }
}
