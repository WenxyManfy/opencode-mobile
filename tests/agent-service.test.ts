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
${fragment(launcher, "private class ServiceWindow", "// Wait for the real OpenCode service")}
${fragment(launcher, "private object ShareDraft", "class DesktopActivity")}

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
    fun getStringExtra(name: String): String? = extras[name] as? String
}
// Exercise the real stopped-child UI control and resume/pause, not a second model of it.
open class AppComponentFactory {
    open fun instantiateActivity(cl: ClassLoader, className: String, intent: Intent?): Activity =
        DesktopActivity().apply { this.intent = intent }
}
open class RuneActivity : Activity() {
    var handledShares = 0
    var handledViews = 0
    var handledNotifications = 0
    var lastNotice: Intent? = null
    var lastShare: Intent? = null
    open fun dispatchNotificationIntent(intent: Intent?): Boolean {
        if (intent?.getStringExtra("dev.rune.notify.NOTIFICATION_PAYLOAD") == null ||
            intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return false
        handledNotifications++
        lastNotice = intent
        return true
    }
    open fun dispatchShareIntent(intent: Intent?): Boolean {
        if (intent?.action != Intent.ACTION_SEND) return false
        handledShares++
        lastShare = intent
        return true
    }
    override fun onNewIntent(intent: Intent) {
        setIntent(intent)
        if (intent.action == Intent.ACTION_VIEW) handledViews++
        dispatchShareIntent(intent)
        dispatchNotificationIntent(intent)
    }
}
class DesktopActivity : RuneActivity() {
${fragment(fragment(launcher, "class DesktopActivity"), "    private var resumed = false", "    override fun createSplashView")
    .replace("private external fun localRecoveryScope(request: Long): Int",
             "private fun localRecoveryScope(request: Long): Int = Scope.check(request)")}
${fragment(fragment(launcher, "class DesktopActivity"), "    override fun onResume()").replace(/\}\s*$/, "")}
}
object Scope {
    var local = true
    var fresh = true
    var dispatched = 0
    fun check(request: Long): Int {
        if (!local) return -1
        if (request == 0L) return 1
        dispatched++
        return if (fresh) 1 else 0
    }
}
class Bundle
object Window { const val FEATURE_NO_TITLE = 1 }
object LaunchWordmark { fun begin(ctx: Context) {} }
object Log { fun e(tag: String, text: String) {}; fun w(tag: String, text: String) {} }
fun thread(name: String, block: () -> Unit) = block()
object Core {
    private val window = ServiceWindow()
    var ready = false
    fun running() = ready && !window.starting
    var diedAfterStart = false
    var dead: Process? = null
    var allowColdStart = false
    var startCalls = 0
    fun exitedChild() = if (window.starting) null else dead
    fun desktopOwner() = window.desktop
    fun hasRetainedDesktop() = window.retained
    fun bindDesktop(activity: DesktopActivity) = window.bind(activity) { ready }
    fun releaseDesktop(activity: DesktopActivity, keepHost: Boolean) = window.release(activity, keepHost)
    fun start(ctx: Context) {
        if (!window.beginStart { ready && !diedAfterStart }) return
        try {
            startCalls++
            check(ready || allowColdStart)
            ready = !diedAfterStart
            if (ready) dead = null
        } finally { window.endStart() }
    }
}
open class Activity : Context() {
    @JvmField var intent: Intent? = Intent(this, Activity::class.java).apply { action = Intent.ACTION_MAIN }
    var isFinishing = false
    var isDestroyed = false
    var isChangingConfigurations = false
    var opened: Intent? = null
    var starts = 0
    var button: android.widget.Button? = null
    fun setIntent(value: Intent) { intent = value }
    open fun onPause() {}
    open fun onResume() {}
    open fun onDestroy() { isDestroyed = true }
    open fun onNewIntent(intent: Intent) { setIntent(intent) }
    fun addContentView(b: android.widget.Button, params: Any) { button = b; b.parent = android.view.ViewGroup { button = null } }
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
    fun startActivity(intent: Intent) { opened = intent; starts++ }
    fun finish() { isFinishing = true }
}
class AlertDialog {
    companion object {
        lateinit var retry: () -> Unit
        lateinit var close: () -> Unit
        lateinit var cancel: () -> Unit
        var message = ""
    }
    private var dismissed: ((Any) -> Unit)? = null
    fun setOnDismissListener(fn: (Any) -> Unit) { dismissed = fn }
    fun show() {}
    fun dismiss() { dismissed?.invoke(this) }
    class Builder(ctx: Context) {
        private val dialog = AlertDialog()
        fun setTitle(title: String) = this
        fun setMessage(text: String) = apply { message = text }
        fun setPositiveButton(label: String, fn: (Any, Int) -> Unit) = apply { retry = { fn(dialog, 1); dialog.dismiss() } }
        fun setNegativeButton(label: String, fn: (Any, Int) -> Unit) = apply { close = { fn(dialog, 0); dialog.dismiss() } }
        fun setOnCancelListener(fn: (Any) -> Unit) = apply { cancel = { fn(dialog); dialog.dismiss() } }
        fun create() = dialog
        fun show() = dialog.apply { show() }
    }
}

fun MainActivity.show(savedInstanceState: Bundle? = null) {
    onCreate(savedInstanceState)
    onResume()
}

fun launch(action: String) {
    val first = MainActivity()
    val route = "ocmobile://session/ses_old"
    TaskMonitor.rememberTap(Intent(first, DesktopActivity::class.java).apply { this.action = Intent.ACTION_VIEW; data = route })
    first.show(null)
    Core.ready = true
    when (action) {
        "close" -> AlertDialog.close()
        "cancel" -> AlertDialog.cancel()
        "retry" -> { AlertDialog.retry(); check(first.opened?.data == route) }
    }
    check(first.isFinishing)
    val next = MainActivity()
    next.show(null)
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
            first.show(null)
            expectCleanShare(first.opened, DesktopActivity::class.java, SHARE_TEXT, animated = true)
            check(first.isFinishing)
            val next = MainActivity()
            next.show(null)
            expectOrdinary(next.opened, DesktopActivity::class.java)
        }
        "share-boundaries" -> {
            fun accepted(text: String) {
                val activity = MainActivity()
                activity.intent = shareIntent(activity, text)
                activity.show(null)
                expectCleanShare(activity.opened, DesktopActivity::class.java, text, animated = true)
                check(activity.isFinishing)
            }
            fun rejected(make: (MainActivity) -> Intent) {
                val activity = MainActivity()
                val before = android.widget.Toast.shown
                activity.intent = make(activity)
                activity.show(null)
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
            multiple.show(null)
            expectOrdinary(multiple.opened, DesktopActivity::class.java)
        }
        "share-retry" -> {
            Core.ready = false
            val first = MainActivity()
            first.intent = shareIntent(first)
            first.show(null)
            check(first.opened == null && !first.isFinishing)
            // Startup retry uses the previously sanitized launch, not mutable new input.
            first.intent = shareIntent(first, "later text")
            Core.ready = true
            AlertDialog.retry()
            expectCleanShare(first.opened, DesktopActivity::class.java, SHARE_TEXT, animated = true)
            check(first.isFinishing)
            val next = MainActivity()
            next.show(null)
            expectOrdinary(next.opened, DesktopActivity::class.java)
        }
        "share-abandon" -> {
            for (action in listOf("close", "cancel")) {
                Core.ready = false
                val first = MainActivity()
                first.intent = shareIntent(first)
                first.show(null)
                if (action == "close") AlertDialog.close() else AlertDialog.cancel()
                check(first.opened == null && first.isFinishing)
                Core.ready = true
                val next = MainActivity()
                next.show(null)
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
            restored.show(Bundle())
            val notification = checkNotNull(restored.opened)
            check(notification.destination == DesktopActivity::class.java)
            check(notification.action == Intent.ACTION_VIEW && notification.data == OLD_ROUTE)
            check(notification.extras.isEmpty() && notification.clipData == null)
            val recents = MainActivity()
            recents.intent = shareIntent(recents).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)
            recents.show(null)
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
            launcher.show(null)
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
            notificationLauncher.show(null)
            check(notificationLauncher.opened?.data == OLD_ROUTE)
        }
        "public-view-isolation" -> {
            val activity = MainActivity()
            activity.intent = Intent(activity, MainActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = OLD_ROUTE
                putExtra(Intent.EXTRA_TEXT, SHARE_TEXT)
            }
            activity.show(null)
            expectOrdinary(activity.opened, DesktopActivity::class.java)
        }
        else -> error(scenario)
    }
}

fun recovery(scenario: String) {
    val old = Process()
    val desk = DesktopActivity()
    val route = "ocmobile://session/ses_old"
    desk.intent = Intent(desk, DesktopActivity::class.java).apply { action = Intent.ACTION_VIEW; data = route }
    Core.ready = true
    if (scenario != "late-ready") check(Core.bindDesktop(desk))
    TaskMonitor.attach(desk, old)
    desk.onResume()
    if (scenario == "late-ready") {
        Core.diedAfterStart = true
        val main = MainActivity()
        main.show(null)
        check(main.opened == null && !main.isFinishing)
        Core.dead = old
        val replacement = RestartActivity()
        replacement.onCreate(null)
        check(replacement.opened == null && !replacement.isFinishing)
        AlertDialog.close()
        check(replacement.opened == null && replacement.isFinishing)
        val again = RestartActivity()
        again.onCreate(null)
        AlertDialog.retry()
        expectOrdinary(again.opened, MainActivity::class.java, animated = false)
        AlertDialog.retry()
        check(again.starts == 1)
        return
    }
    if (scenario == "background") desk.onPause()
    Scope.local = scenario != "remote"
    Core.dead = old
    Core.ready = false
    val newer = Process()
    if (scenario == "stale") {
        Core.dead = newer
        TaskMonitor.attach(desk, newer)
    }
    TaskMonitor.detach(desk, old)
    TaskMonitor.childExited(old)
    if (scenario == "stale") { check(desk.button == null && desk.starts == 0); return }
    if (scenario == "background") {
        check(desk.button == null && SystemClock.queue.isEmpty() && desk.starts == 0)
        desk.onResume()
    }
    if (scenario == "remote") {
        check(desk.button == null && desk.starts == 0)
        Scope.local = true
        SystemClock.advance(1000)
    }
    val button = checkNotNull(desk.button)
    TaskMonitor.childExited(old)
    check(desk.button === button && desk.starts == 0)
    button.click()
    check(AlertDialog.message.contains("Unsaved text"))
    if (scenario == "cancel") {
        AlertDialog.close()
        check(desk.starts == 0 && !desk.isFinishing && desk.button === button)
        return
    }
    if (scenario == "pause") { desk.onPause(); AlertDialog.retry(); check(desk.starts == 0 && desk.button == null); return }
    if (scenario == "replacement") { Core.dead = newer; AlertDialog.retry(); check(desk.starts == 0); return }
    if (scenario == "switch") { Scope.local = false; AlertDialog.retry(); check(desk.starts == 0); return }
    if (scenario == "timeout" || scenario == "late-switch") {
        Scope.fresh = false
        AlertDialog.retry()
        check(desk.starts == 0)
        if (scenario == "late-switch") Scope.local = false
        repeat(18) { SystemClock.advance(100) }
        check(desk.starts == 0)
        return
    }
    AlertDialog.retry()
    expectOrdinary(desk.opened, MainActivity::class.java, animated = false)
    check(desk.starts == 1 && desk.isFinishing && Scope.dispatched == 1)
    AlertDialog.retry()
    TaskMonitor.childExited(old)
    check(desk.starts == 1 && desk.button == null)
}
fun windowScenario(scenario: String) {
    val old = Process()
    val desk = DesktopActivity()
    Core.ready = true
    check(Core.bindDesktop(desk))
    TaskMonitor.attach(desk, old)
    desk.onResume()
    val tap = Intent(desk, DesktopActivity::class.java).apply {
        action = Intent.ACTION_VIEW
        data = OLD_ROUTE
    }
    val runeNotice = Intent(desk, DesktopActivity::class.java).apply {
        action = "dev.rune.notify.ACTION_CLICK"
        // Opaque fixture, never decode or route external data on Android's side.
        putExtra("dev.rune.notify.NOTIFICATION_PAYLOAD", "rn1:remote-fixture")
        putExtra("dev.rune.notify.NOTIFICATION_ID", "notice-remote")
        putExtra("dev.rune.notify.NOTIFICATION_ACTION", "permission-deny")
        putExtra("dev.rune.notify.NOTIFICATION_NONCE", "42")
    }
    if (scenario == "live-intents") {
        desk.onNewIntent(runeNotice)
        check(desk.handledNotifications == 1 && desk.lastNotice === runeNotice)
        check(runeNotice.getStringExtra("dev.rune.notify.NOTIFICATION_NONCE") == "42")
        desk.onNewIntent(shareIntent(desk))
        check(desk.handledShares == 1)
        expectCleanShare(desk.lastShare, DesktopActivity::class.java, SHARE_TEXT)
        expectOrdinary(desk.intent, DesktopActivity::class.java, animated = false)
        desk.onNewIntent(tap)
        check(desk.handledViews == 1)
        expectOrdinary(desk.intent, DesktopActivity::class.java, animated = false)
        return
    }
    Core.dead = old
    Core.ready = false
    TaskMonitor.detach(desk, old)
    TaskMonitor.childExited(old)
    val toast = android.widget.Toast.shown
    if (scenario == "share-dead" || scenario == "remote-launch") {
        Scope.local = scenario != "remote-launch"
        val launch = MainActivity()
        launch.intent = shareIntent(launch)
        launch.show()
        expectCleanShare(launch.opened, DesktopActivity::class.java, SHARE_TEXT, animated = true)
        check(Core.startCalls == 0)
        desk.onNewIntent(checkNotNull(launch.opened))
        check(desk.handledShares == 0 && desk.handledViews == 0 && !desk.isFinishing)
        check(android.widget.Toast.shown == toast + 1)
        check(android.widget.Toast.last.contains("Text was not received"))
        expectOrdinary(desk.intent, DesktopActivity::class.java, animated = false)
        val ordinary = MainActivity()
        ordinary.show()
        expectOrdinary(ordinary.opened, DesktopActivity::class.java)
        check(Core.startCalls == 0)
        desk.onNewIntent(checkNotNull(ordinary.opened))
        check(android.widget.Toast.shown == toast + 1)
        return
    }
    if (scenario == "native-notification-dead") {
        Scope.local = false // A remote chat is visible while embedded child is dead.
        desk.onNewIntent(runeNotice)
        check(desk.handledNotifications == 0 && desk.handledViews == 0 && desk.handledShares == 0)
        check(android.widget.Toast.shown == toast + 1)
        check(android.widget.Toast.last.contains("Notification was not handled"))
        expectOrdinary(desk.intent, DesktopActivity::class.java, animated = false)
        check(!desk.isFinishing && Core.startCalls == 0)
        check(!desk.dispatchNotificationIntent(runeNotice))
        check(android.widget.Toast.shown == toast + 2 && desk.handledNotifications == 0)
        desk.onNewIntent(runeNotice.addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        check(!desk.dispatchNotificationIntent(runeNotice))
        check(android.widget.Toast.shown == toast + 2 && desk.handledNotifications == 0)
        val publicFallback = MainActivity()
        publicFallback.intent = Intent(publicFallback, MainActivity::class.java).apply {
            putExtra("dev.rune.notify.NOTIFICATION_ID", "fresh-fallback")
        }
        publicFallback.show()
        expectOrdinary(publicFallback.opened, DesktopActivity::class.java)
        check(android.widget.Toast.shown == toast + 3 && Core.startCalls == 0)
        return
    }
    if (scenario == "tap-dead") {
        desk.onNewIntent(tap)
        check(desk.handledViews == 0 && desk.handledShares == 0)
        check(android.widget.Toast.shown == toast + 1)
        check(android.widget.Toast.last.contains("Chat was not opened"))
        expectOrdinary(desk.intent, DesktopActivity::class.java, animated = false)
        desk.onNewIntent(tap.addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        check(android.widget.Toast.shown == toast + 1)
        check(TaskMonitor.takeTarget(desk) == null)
        check(!desk.dispatchShareIntent(shareIntent(desk)))
        check(android.widget.Toast.shown == toast + 2 && desk.handledShares == 0)
        return
    }
    Core.allowColdStart = true
    check(runCatching { Core.start(desk) }.isFailure && Core.startCalls == 0)
    if (scenario == "retained") {
        desk.isChangingConfigurations = true
        desk.onPause()
        desk.onDestroy()
        check(Core.hasRetainedDesktop() && Core.desktopOwner() == null)
        check(runCatching { Core.start(desk) }.isFailure)
        val main = MainActivity()
        main.show()
        expectOrdinary(main.opened, DesktopActivity::class.java)
        check(Core.startCalls == 0)
        val rebound = ActivityFactory().instantiateActivity(
            DesktopActivity::class.java.classLoader, DesktopActivity::class.java.name, main.opened) as DesktopActivity
        check(Core.desktopOwner() === rebound && !Core.hasRetainedDesktop())
        return
    }
    checkNotNull(desk.button).click()
    AlertDialog.retry()
    check(desk.isFinishing && Core.desktopOwner() === desk)
    val main = MainActivity()
    main.intent = desk.opened
    main.show()
    check(main.opened == null && Core.startCalls == 0)
    SystemClock.advance(400)
    check(main.opened == null && Core.startCalls == 0)
    desk.onPause()
    if (scenario == "wait-background") main.onPause()
    desk.onDestroy()
    check(Core.desktopOwner() == null)
    SystemClock.advance(400)
    if (scenario == "wait-background") {
        check(Core.startCalls == 0 && main.opened == null)
        main.onResume()
    }
    expectOrdinary(main.opened, DesktopActivity::class.java)
    check(Core.startCalls == 1)
    val fresh = ActivityFactory().instantiateActivity(
        DesktopActivity::class.java.classLoader, DesktopActivity::class.java.name, main.opened)
    check(fresh is DesktopActivity && Core.desktopOwner() === fresh)
    desk.onDestroy() // A duplicate old destroy cannot clear the new owner.
    check(Core.desktopOwner() === fresh)
}
fun main(args: Array<String>) {
    val scenario = args.single()
    if (scenario.startsWith("window-")) return windowScenario(scenario.removePrefix("window-"))
    if (scenario.startsWith("recover-")) return recovery(scenario.removePrefix("recover-"))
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
        var last = ""
        fun makeText(context: Context, text: CharSequence, duration: Int) = Toast().also { last = text.toString() }
    }
    fun show() { shown++ }
}
`)
  writeFileSync(join(dir, "Ui.kt"), `
package android.widget
import Activity
class Button(ctx: Activity) {
    var text = ""
    var parent: Any? = null
    private var action: (() -> Unit)? = null
    fun setOnClickListener(fn: () -> Unit) { action = fn }
    fun click() { action?.invoke() }
}
class FrameLayout { class LayoutParams(w: Int, h: Int, gravity: Int) }
`)
  writeFileSync(join(dir, "View.kt"), `
package android.view
import android.widget.Button
class ViewGroup(private val detach: () -> Unit) {
    object LayoutParams { const val WRAP_CONTENT = -2 }
    fun removeView(button: Button) { button.parent = null; detach() }
}
object Gravity { const val BOTTOM = 80; const val CENTER_HORIZONTAL = 1 }
`)
  run([
    "java", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
    "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", stdlib, "Probe.kt", "Toast.kt", "Ui.kt", "View.kt", "-d", "probe.jar",
  ], dir)
}, 60000)

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

for (const scenario of ["live-intents", "share-dead", "remote-launch", "tap-dead", "native-notification-dead", "retained", "wait-close", "wait-background"]) {
  test(`Android recovery window ownership: ${scenario}`, () => {
    expect(run(["java", "-cp", ["probe.jar", stdlib].join(delimiter), "ProbeKt", "window-" + scenario], dir)).toBe("")
  })
}
for (const scenario of ["success", "background", "stale", "remote", "cancel", "pause", "replacement", "switch", "timeout", "late-switch", "late-ready"]) {
  test(`Android explicit local service recovery: ${scenario}`, () => {
    expect(run(["java", "-cp", ["probe.jar", stdlib].join(delimiter), "ProbeKt", "recover-" + scenario], dir)).toBe("")
  })
}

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
