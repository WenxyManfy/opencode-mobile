import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { compiler, dirs, run, work } from "../scripts/tools"

// Compile the actual state transitions and launcher on the host JVM. Only the
// Android framework, notification rendering and process startup are stand-ins.
function fragment(source: string, start: string, end?: string) {
  const from = source.indexOf(start)
  const to = end ? source.indexOf(end, from) : source.length
  if (from < 0 || to < 0) throw Error(`Review Android fixture: ${start} ... ${end}`)
  return source.slice(from, to)
}

const stdlib = join(compiler, "kotlin-stdlib.jar")
let dir: string

beforeAll(() => {
  const service = readFileSync("android/kotlin/AgentService.kt", "utf8")
  const launcher = readFileSync("android/kotlin/MainActivity.kt", "utf8")
  dirs(work)
  dir = mkdtempSync(join(work, "agent-service-"))
  writeFileSync(
    join(dir, "Probe.kt"),
    `
${fragment(service, "internal object TaskMonitor", "    private fun requestNotices(")}
    private fun requestNotices(activity: DesktopActivity) {}
${fragment(service, "    fun receive(", "    private fun notification(")}
    fun progress(ctx: Context) {}
    fun drain(ctx: Context) {}
    private fun alert(ctx: Context, id: String, signal: String) {}
}
${fragment(service, "class AgentService : Service()")}
${fragment(launcher, "private object ShareDraft", "class ActivityFactory")}
${fragment(launcher, "class RestartActivity : Activity()", "class DesktopActivity")}

class Process
class IBinder
object Looper { fun getMainLooper() = this }
object SystemClock {
    var now = 0L
    val queue = mutableMapOf<Runnable, Long>()
    fun elapsedRealtime() = now
    fun advance(ms: Long) {
        now += ms
        for (r in queue.filterValues { it <= now }.keys) if (queue.remove(r) != null) r.run()
    }
}
class Handler(looper: Looper) {
    fun postDelayed(r: Runnable, ms: Long) { SystemClock.queue[r] = SystemClock.now + ms }
    fun removeCallbacks(r: Runnable) { SystemClock.queue.remove(r) }
}
object PowerManager {
    const val PARTIAL_WAKE_LOCK = 1
    var held = 0
    fun newWakeLock(type: Int, tag: String) = WakeLock()
    class WakeLock {
        var isHeld = false
        fun setReferenceCounted(value: Boolean) {}
        fun acquire(timeout: Long) { isHeld = true; held++ }
        fun release() { isHeld = false; held-- }
    }
}
object NotificationManager {
    fun notify(id: Int, notice: Unit) {}
    fun cancel(tag: String, id: Int) {}
}
class Resources { val configuration = Configuration() }
class Configuration { val locales = listOf(java.util.Locale.ENGLISH) }
open class Context {
    val resources = Resources()
    val applicationContext get() = this
    fun <T> getSystemService(type: Class<T>) = type.cast(if (type == PowerManager::class.java) PowerManager else NotificationManager)
    companion object { var serviceStarts = 0 }
    fun startForegroundService(intent: Intent): Intent { serviceStarts++; return intent }
}
open class Service : Context() {
    val START_NOT_STICKY = 2
    val STOP_FOREGROUND_REMOVE = 1
    var foreground = false
    fun startForeground(id: Int, notice: Unit) { foreground = true }
    fun stopForeground(flags: Int) { foreground = false }
    fun stopSelf() {}
    open fun onBind(intent: Intent?): IBinder? = null
    open fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = 0
    open fun onDestroy() {}
}

object Uri { fun parse(url: String) = url }
class Intent(ctx: Context, val destination: Class<*>) {
    companion object {
        const val ACTION_VIEW = "android.intent.action.VIEW"
        const val ACTION_SEND = "android.intent.action.SEND"
        const val ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE"
        const val ACTION_MAIN = "android.intent.action.MAIN"
        const val EXTRA_TEXT = "android.intent.extra.TEXT"
        const val FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY = 0x00100000
        const val FLAG_ACTIVITY_NO_ANIMATION = 0x00010000
        const val FLAG_GRANT_READ_URI_PERMISSION = 1
        const val FLAG_GRANT_WRITE_URI_PERMISSION = 2
    }
    var flags = 0
    var action: String? = null
    var type: String? = null
    var data: String? = null
    var clipData: String? = null
    val extras = linkedMapOf<String, Any?>()
    val dataString get() = data
    fun addFlags(value: Int) = apply { flags = flags or value }
    fun putExtra(name: String, value: Any?) = apply { extras[name] = value }
    fun getCharSequenceExtra(name: String): CharSequence? = extras[name] as? CharSequence
}
class DesktopActivity : Activity()
class Bundle
object Window { const val FEATURE_NO_TITLE = 1 }
object LaunchWordmark { fun begin(ctx: Context) {} }
object Log { fun e(tag: String, text: String) {}; fun w(tag: String, text: String) {} }
fun thread(name: String, block: () -> Unit) = block()
object Core {
    var ready = false
    fun running() = ready
    fun start(ctx: Context) = check(ready)
}
open class Activity : Context() {
    var intent: Intent? = Intent(this, Activity::class.java).apply { action = Intent.ACTION_MAIN }
    var isFinishing = false
    val isDestroyed = false
    var opened: Intent? = null
    val window get() = this
    open fun onCreate(savedInstanceState: Bundle?) {}
    fun requestWindowFeature(id: Int) {}
    fun setDecorFitsSystemWindows(fits: Boolean) {}
    fun setContentView(view: Unit) {}
    fun getSharedPreferences(name: String, mode: Int) = this
    fun edit() = this
    fun remove(key: String) = this
    fun apply() {}
    fun runOnUiThread(block: () -> Unit) = block()
    fun startActivity(intent: Intent) { opened = intent }
    fun finish() { isFinishing = true }
}
object AlertDialog {
    lateinit var retry: () -> Unit
    lateinit var close: () -> Unit
    lateinit var cancel: () -> Unit
    class Builder(ctx: Context) {
        fun setTitle(title: String) = this
        fun setMessage(message: String) = this
        fun setPositiveButton(label: String, fn: (Any, Int) -> Unit) = apply { retry = { fn(this, 1) } }
        fun setNegativeButton(label: String, fn: (Any, Int) -> Unit) = apply { close = { fn(this, 0) } }
        fun setOnCancelListener(fn: (Any) -> Unit) = apply { cancel = { fn(this) } }
        fun show() {}
    }
}

fun launch(action: String) {
    val first = MainActivity()
    val route = "ocmobile://session/ses_old"
    TaskMonitor.rememberTap(Intent(first, DesktopActivity::class.java).apply { this.action = Intent.ACTION_VIEW; data = route })
    first.onCreate(null)
    Core.ready = true
    when (action) {
        "close" -> AlertDialog.close()
        "cancel" -> AlertDialog.cancel()
        "retry" -> { AlertDialog.retry(); check(first.opened?.data == route) }
    }
    check(first.isFinishing)
    val next = MainActivity()
    next.onCreate(null)
    check(checkNotNull(next.opened).data == null) { "A normal launch reused the previous chat after " + action }
}

private const val OLD_ROUTE = "ocmobile://session/ses_old"
private val SHARE_TEXT = "  !example" + 10.toChar() + "Привет  "

fun shareIntent(ctx: Context, text: CharSequence = SHARE_TEXT): Intent =
    Intent(ctx, MainActivity::class.java).apply {
        action = Intent.ACTION_SEND
        type = "text/plain"
        // Android shares may include ClipData or URI grants. Never forward any of them,
        // nor any subject, stream, HTML, or unrelated extra.
        flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        data = "content://fixture/data"
        clipData = "content://fixture/clip"
        putExtra(Intent.EXTRA_TEXT, text)
        putExtra("android.intent.extra.SUBJECT", "fixture subject")
        putExtra("android.intent.extra.HTML_TEXT", "<b>fixture</b>")
        putExtra("android.intent.extra.STREAM", "content://fixture/stream")
        putExtra("unexpected", "fixture")
    }

fun expectCleanShare(intent: Intent?, destination: Class<*>, value: String, animated: Boolean = false) {
    val out = checkNotNull(intent)
    check(out.destination == destination)
    check(out.action == Intent.ACTION_SEND && out.type == "text/plain")
    check(out.extras == mapOf(Intent.EXTRA_TEXT to value))
    check(out.data == null && out.clipData == null)
    val expectedFlags = if (animated) Intent.FLAG_ACTIVITY_NO_ANIMATION else 0
    check(out.flags == expectedFlags) { "Share forwarded flags" }
}

fun expectOrdinary(intent: Intent?, destination: Class<*>, animated: Boolean = true) {
    val out = checkNotNull(intent)
    check(out.destination == destination)
    check(out.action == null && out.type == null && out.data == null && out.clipData == null)
    check(out.extras.isEmpty())
    check(out.flags == if (animated) Intent.FLAG_ACTIVITY_NO_ANIMATION else 0)
}

fun testShare(scenario: String) {
    Core.ready = true
    when (scenario) {
        "share-priority" -> {
            val first = MainActivity()
            TaskMonitor.rememberTap(Intent(first, DesktopActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = OLD_ROUTE
            })
            first.intent = shareIntent(first)
            first.onCreate(null)
            expectCleanShare(first.opened, DesktopActivity::class.java, SHARE_TEXT, animated = true)
            check(first.isFinishing)
            val next = MainActivity()
            next.onCreate(null)
            expectOrdinary(next.opened, DesktopActivity::class.java)
        }
        "share-boundaries" -> {
            fun accepted(text: String) {
                val activity = MainActivity()
                activity.intent = shareIntent(activity, text)
                activity.onCreate(null)
                expectCleanShare(activity.opened, DesktopActivity::class.java, text, animated = true)
                check(activity.isFinishing)
            }
            fun rejected(make: (MainActivity) -> Intent) {
                val activity = MainActivity()
                val before = android.widget.Toast.shown
                activity.intent = make(activity)
                activity.onCreate(null)
                expectOrdinary(activity.opened, DesktopActivity::class.java)
                check(android.widget.Toast.shown == before + 1)
            }
            accepted(SHARE_TEXT)
            accepted("x".repeat(16 * 1024))
            accepted("й".repeat(8 * 1024))
            accepted(("x" + 10.toChar()).repeat(199) + "x")
            for (bad in listOf("", "   ", "x" + 0.toChar(), "x".repeat(16 * 1024 + 1),
                "й".repeat(8 * 1024 + 1), ("x" + 10.toChar()).repeat(200))) {
                rejected { shareIntent(it, bad) }
            }
            rejected { shareIntent(it).apply { type = "text/html" } }
            rejected { shareIntent(it).apply { type = null } }
            rejected { shareIntent(it).apply { extras.remove(Intent.EXTRA_TEXT) } }
            rejected { shareIntent(it).apply { putExtra(Intent.EXTRA_TEXT, 42) } }
            val multiple = MainActivity()
            multiple.intent = shareIntent(multiple).apply { action = Intent.ACTION_SEND_MULTIPLE }
            multiple.onCreate(null)
            expectOrdinary(multiple.opened, DesktopActivity::class.java)
        }
        "share-retry" -> {
            Core.ready = false
            val first = MainActivity()
            first.intent = shareIntent(first)
            first.onCreate(null)
            check(first.opened == null && !first.isFinishing)
            // Startup retry uses the previously sanitized launch, not mutable new input.
            first.intent = shareIntent(first, "later text")
            Core.ready = true
            AlertDialog.retry()
            expectCleanShare(first.opened, DesktopActivity::class.java, SHARE_TEXT, animated = true)
            check(first.isFinishing)
            val next = MainActivity()
            next.onCreate(null)
            expectOrdinary(next.opened, DesktopActivity::class.java)
        }
        "share-abandon" -> {
            for (action in listOf("close", "cancel")) {
                Core.ready = false
                val first = MainActivity()
                first.intent = shareIntent(first)
                first.onCreate(null)
                if (action == "close") AlertDialog.close() else AlertDialog.cancel()
                check(first.opened == null && first.isFinishing)
                Core.ready = true
                val next = MainActivity()
                next.onCreate(null)
                expectOrdinary(next.opened, DesktopActivity::class.java)
            }
        }
        "share-restore" -> {
            val before = android.widget.Toast.shown
            val restored = MainActivity()
            TaskMonitor.rememberTap(Intent(restored, DesktopActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = OLD_ROUTE
            })
            restored.intent = shareIntent(restored)
            restored.onCreate(Bundle())
            val notification = checkNotNull(restored.opened)
            check(notification.destination == DesktopActivity::class.java)
            check(notification.action == Intent.ACTION_VIEW && notification.data == OLD_ROUTE)
            check(notification.extras.isEmpty() && notification.clipData == null)
            val recents = MainActivity()
            recents.intent = shareIntent(recents).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)
            recents.onCreate(null)
            expectOrdinary(recents.opened, DesktopActivity::class.java)
            check(android.widget.Toast.shown == before)
        }
        "share-restart" -> {
            val restart = RestartActivity()
            restart.intent = shareIntent(restart)
            restart.onCreate(null)
            expectCleanShare(restart.opened, MainActivity::class.java, SHARE_TEXT)
            val launcher = MainActivity()
            launcher.intent = restart.opened
            launcher.onCreate(null)
            expectCleanShare(launcher.opened, DesktopActivity::class.java, SHARE_TEXT, animated = true)
            val restored = RestartActivity()
            restored.intent = shareIntent(restored)
            restored.onCreate(Bundle())
            expectOrdinary(restored.opened, MainActivity::class.java, animated = false)
            val tap = RestartActivity()
            tap.intent = Intent(tap, DesktopActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = OLD_ROUTE
            }
            tap.onCreate(null)
            expectOrdinary(tap.opened, MainActivity::class.java, animated = false)
            val notificationLauncher = MainActivity()
            notificationLauncher.intent = tap.opened
            notificationLauncher.onCreate(null)
            check(notificationLauncher.opened?.data == OLD_ROUTE)
        }
        "public-view-isolation" -> {
            val activity = MainActivity()
            activity.intent = Intent(activity, MainActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = OLD_ROUTE
                putExtra(Intent.EXTRA_TEXT, SHARE_TEXT)
            }
            activity.onCreate(null)
            expectOrdinary(activity.opened, DesktopActivity::class.java)
        }
        else -> error(scenario)
    }
}

fun main(args: Array<String>) {
    val scenario = args.single()
    if (scenario in listOf("close", "cancel", "retry")) return launch(scenario)
    if (scenario.startsWith("share-") || scenario == "public-view-isolation") return testShare(scenario)
    val proc = Process()
    val desktop = DesktopActivity()
    val service = AgentService()
    fun event(line: String) = TaskMonitor.receive(service, proc, "OCM_TASK " + line)
    TaskMonitor.attach(service, proc)
    TaskMonitor.resume(desktop)
    event("running ses_parent")
    service.onStartCommand(null, 0, 1)
    TaskMonitor.pause(desktop)
    event("running ses_child")
    if (scenario == "concurrent") {
        event("waiting ses_child")
        SystemClock.advance(17000)
        check(service.foreground && PowerManager.held == 1) { "The parent is still working" }
        event("stopped ses_child")
        check(service.foreground && PowerManager.held == 1)
        event("done ses_parent")
        check(PowerManager.held == 0)
        return
    }
    event("stopped ses_parent")
    if (scenario == "parked") {
        event("holding ses_child")
        repeat(5) {
            SystemClock.advance(20000)
            event("holding ses_child")
            event("stopped ses_unrelated")
            check(service.foreground && PowerManager.held == 0)
        }
        // Holding-only is bounded. Irrelevant or repeated events do not renew it.
        SystemClock.advance(21000)
        check(!service.foreground && PowerManager.held == 0) { "A parked inbox kept the service forever" }
        event("holding ses_child")
        check(!service.foreground)
        // The queue was not cancelled; later foreground work can start again.
        val starts = Context.serviceStarts
        TaskMonitor.resume(desktop)
        check(!service.foreground && Context.serviceStarts == starts)
        event("running ses_child")
        check(Context.serviceStarts == starts + 1)
        service.onStartCommand(null, 0, 2)
        TaskMonitor.pause(desktop)
        check(service.foreground && PowerManager.held == 1)
        event("done ses_child")
        SystemClock.advance(11000)
        check(!service.foreground && PowerManager.held == 0)
        return
    }
    if (scenario == "background-report") {
        event("holding ses_child")
        SystemClock.advance(100000)
        // A genuine background job takes precedence over a purely passive hold.
        event("background ses_child")
        SystemClock.advance(130000)
        check(service.foreground && PowerManager.held == 0)
        event("holding ses_child")
        SystemClock.advance(50000)
        check(service.foreground)
        event("running ses_other")
        SystemClock.advance(150000)
        check(service.foreground && PowerManager.held == 1)
        event("stopped ses_other")
        SystemClock.advance(121000)
        check(!service.foreground && PowerManager.held == 0)
        return
    }
    if (scenario == "report") {
        event("holding ses_child")
        SystemClock.advance(30000)
        check(service.foreground && PowerManager.held == 0) { "A deferred report only needs the foreground service" }
        event("stopped ses_child")
        SystemClock.advance(5000)
        event("running ses_parent")
        check(service.foreground && PowerManager.held == 1)
        event("done ses_parent")
        SystemClock.advance(11000)
        check(!service.foreground && PowerManager.held == 0)
        return
    }
    SystemClock.advance(6000)
    check(service.foreground && PowerManager.held == 1) { "The child is still running" }
    event("done ses_child")
    when (scenario) {
        "release" -> check(PowerManager.held == 0) { "Last completion kept the CPU awake" }
        "bounded" -> {
            repeat(20) { SystemClock.advance(1000); event("stopped ses_inactive") }
            check(!service.foreground) { "Unrelated stops extended the idle foreground service" }
        }
        "handoff" -> {
            event("stopped ses_inactive")
            SystemClock.advance(6000)
            check(service.foreground && PowerManager.held == 0) { "Lost foreground before the parent resumed" }
            event("running ses_parent")
            SystemClock.advance(20000)
            check(service.foreground && PowerManager.held == 1)
            event("waiting ses_parent")
            check(service.foreground && PowerManager.held == 0)
            TaskMonitor.detach(service, proc)
            check(!service.foreground)
        }
        else -> error(scenario)
    }
}`,
  )
  // Preserve the production qualified name; only Android's presentation is a stand-in.
  writeFileSync(join(dir, "Toast.kt"), `
package android.widget
import Context
class Toast private constructor() {
    companion object {
        const val LENGTH_LONG = 1
        var shown = 0
        fun makeText(context: Context, text: CharSequence, duration: Int) = Toast()
    }
    fun show() { shown++ }
}
`)
  run([
    "java", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
    "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", stdlib, "Probe.kt", "Toast.kt", "-d", "probe.jar",
  ], dir)
}, 60000)

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

for (const scenario of ["release", "bounded", "handoff", "concurrent", "report", "parked", "background-report", "close", "cancel", "retry"]) {
  test(`Android task lifecycle: ${scenario}`, () => {
    expect(run(["java", "-cp", ["probe.jar", stdlib].join(delimiter), "ProbeKt", scenario], dir)).toBe("")
  })
}
for (const scenario of [
  "share-priority", "share-boundaries", "share-retry", "share-abandon", "share-restore",
  "share-restart", "public-view-isolation",
]) {
  test(`Android Share launcher: ${scenario}`, () => {
    expect(run(["java", "-cp", ["probe.jar", stdlib].join(delimiter), "ProbeKt", scenario], dir)).toBe("")
  })
}
