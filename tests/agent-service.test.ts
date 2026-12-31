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
${fragment(launcher, "class MainActivity : Activity()", "class ActivityFactory")}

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
open class Context {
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
class Intent(ctx: Context, type: Class<*>) {
    companion object {
        const val ACTION_VIEW = "view"
        const val FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY = 1
        const val FLAG_ACTIVITY_NO_ANIMATION = 2
    }
    var flags = 0
    var action: String? = null
    var data: String? = null
    val dataString get() = data
    fun addFlags(value: Int) = apply { flags = flags or value }
}
class DesktopActivity : Context()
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

fun main(args: Array<String>) {
    val scenario = args.single()
    if (scenario in listOf("close", "cancel", "retry")) return launch(scenario)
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
  run([
    "java", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
    "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", stdlib, "Probe.kt", "-d", "probe.jar",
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
