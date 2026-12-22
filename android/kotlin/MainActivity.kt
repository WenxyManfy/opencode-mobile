package dev.ocmobile.app.preview

import android.app.Activity
import android.app.AlertDialog
import android.app.AppComponentFactory
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.system.Os
import android.util.Log
import dev.rune.RuneActivity
import java.io.File
import kotlin.concurrent.thread

// Wait for the real OpenCode service off the UI thread. Do not allow an intent to supply a URL,
// a password or the executable. The server chooses a free loopback port on its first launch.
private object Core {
    @Volatile private var child: Process? = null
    fun running() = child?.isAlive == true

    @Synchronized fun start(ctx: Context) {
        if (running()) return
        val home = ctx.filesDir.canonicalFile
        val cache = ctx.codeCacheDir
        val js = File(cache, "server.mjs")
        val tmp = File.createTempFile("server", ".tmp", cache)
        try {
            tmp.outputStream().use { out ->
                check(tmp.setReadOnly())
                ctx.assets.open("server.mjs").use { it.copyTo(out) }
            }
            Os.rename(tmp.absolutePath, js.absolutePath)
        } finally { tmp.delete() }
        val builder = ProcessBuilder(File(ctx.applicationInfo.nativeLibraryDir, "libbun.so").absolutePath,
            "--no-env-file", "--no-install", js.absolutePath).directory(home)
        val dirs = mapOf("HOME" to home.absolutePath, "XDG_DATA_HOME" to File(home,"data").absolutePath,
            "XDG_CONFIG_HOME" to File(home,"config").absolutePath,"XDG_CACHE_HOME" to File(home,"cache").absolutePath,
            "XDG_STATE_HOME" to File(home,"state").absolutePath,"TMPDIR" to cache.absolutePath,
            "SHELL" to "/system/bin/sh", "PATH" to "/system/bin:/system/xbin")
        dirs.forEach { (key,value) -> Os.setenv(key,value,true) }
        Os.setenv("RUNE_DIRS_ROOT", File(home, "desktop").absolutePath, true)
        builder.environment().apply {
            remove("OPENCODE_SERVER_PASSWORD")
            remove("OPENCODE_SERVER_URL")
            putAll(dirs)
            put("OCM_HOME",home.absolutePath)
            put("OCM_PORT",ctx.getSharedPreferences("service",0).getInt("port",0).toString())
        }
        builder.redirectError(File("/dev/null"))
        val proc = builder.start()
        val handler = Handler(Looper.getMainLooper())
        val timeout = Runnable { proc.destroyForcibly() }
        handler.postDelayed(timeout, 90000L)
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
            thread(name="opencode-output", isDaemon=true) {
                runCatching { output.use { while(it.readLine()!=null) {} } }
                val code = proc.waitFor()
                Log.w("OpenCode", "Local service stopped ($code)")
            }
        } catch (e: Exception) {
            if (proc.isAlive) proc.destroyForcibly() else Log.e("OpenCode", "Local service failed at startup (${proc.exitValue()})")
            throw e
        } finally { handler.removeCallbacks(timeout) }
    }
}

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        boot()
    }
    private fun boot() {
        thread(name="opencode-boot") {
            val started = runCatching { Core.start(applicationContext) }
                .onFailure { Log.e("OpenCode", "Startup: ${it.javaClass.simpleName}") }.isSuccess
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (started) {
                    startActivity(Intent(this, DesktopActivity::class.java))
                    finish()
                } else {
                    getSharedPreferences("service",0).edit().remove("port").apply()
                    AlertDialog.Builder(this).setTitle("OpenCode").setMessage("Не удалось запустить локальную службу OpenCode.")
                        .setPositiveButton("Повторить") { _, _ -> boot() }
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
        startActivity(Intent(this, MainActivity::class.java))
        finish()
    }
}

class DesktopActivity : RuneActivity() {
    override fun onResume() {
        super.onResume()
        if (!Core.running()) {
            startActivity(Intent(this, MainActivity::class.java))
            finish()
        }
    }
}
