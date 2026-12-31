package dev.ocmobile.app.preview

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log

// This service and Desktop share one process. Only the private output pipe of the
// current Bun child can change task state. All transitions run on the main thread.
internal object TaskMonitor {
    private const val WORK = "agent.work"
    private const val ALERTS = "agent.alerts"
    private const val ALERT_ID = 51
    private const val ROUTE = "ocmobile://session/"
    private val session = Regex("ses_[A-Za-z0-9_-]{1,128}")
    private val event = Regex("OCM_TASK (running|holding|background|waiting|question|done|failed|stopped|seen) (ses_[A-Za-z0-9_-]{1,128})")
    private enum class State { Running, Holding, Background, Waiting, Question;
        val needsInput get() = this == Waiting || this == Question
    }
    private val active = linkedMapOf<String, State>()
    private val deferred = linkedMapOf<String, String>()
    private val handler = Handler(Looper.getMainLooper())
    private var retry: Runnable? = null
    private var owner: Process? = null
    private var visible: DesktopActivity? = null
    private var pausedAt: Long? = null
    private var pendingTap: String? = null
    private var service: AgentService? = null
    // Purely parked inbox/report work must not hold an FGS indefinitely. Keep
    // this deadline outside the Service so repeated signals/restarts do not renew it.
    private const val HOLD_GRACE = 120_000L
    private var heldSince: Long? = null
    private var starting = false
    private var requested = false
    private external fun noticeMask(session: String): Int

    private fun target(ctx: Context, id: String) = Intent(ctx, DesktopActivity::class.java).apply {
        action = Intent.ACTION_VIEW
        data = Uri.parse(ROUTE + id)
    }

    private fun tapId(intent: Intent?): String? {
        if (intent?.action != Intent.ACTION_VIEW || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return null
        val url = intent.dataString ?: return null
        return if (url.startsWith(ROUTE)) url.substring(ROUTE.length).takeIf { session.matches(it) } else null
    }

    fun isFreshTap(intent: Intent?) = tapId(intent) != null

    fun rememberTap(intent: Intent?) {
        tapId(intent)?.let { pendingTap = it }
    }

    fun takeTarget(ctx: Context): Intent? {
        val id = pendingTap ?: return null
        pendingTap = null
        return target(ctx, id)
    }

    fun attach(ctx: Context, proc: Process) {
        owner?.let { detach(ctx, it) }
        owner = proc
    }

    fun detach(ctx: Context, proc: Process) {
        if (proc !== owner) return
        owner = null
        for (id in active.keys) cancel(ctx, id)
        active.clear()
        deferred.clear()
        retry?.let { handler.removeCallbacks(it) }
        retry = null
        refresh(ctx)
    }

    // EOF can precede waitFor. Only the exact dead child may offer recovery;
    // a replaced child or a paused Activity must never be relaunched.
    fun isVisible(activity: DesktopActivity) = activity === visible
    fun childExited(proc: Process) {
        if ((owner == null || owner === proc) && Core.exitedChild() === proc) visible?.serviceStopped(proc)
    }

    fun resume(activity: DesktopActivity) {
        visible = activity
        pausedAt = null
        refresh(activity)
        drain(activity.applicationContext)
    }

    fun pause(activity: DesktopActivity) {
        if (activity !== visible) return
        visible = null
        pausedAt = SystemClock.elapsedRealtime()
        service?.refreshPower()
        for ((id, state) in active) if (state.needsInput) {
            alert(activity, id, if (state == State.Waiting) "waiting" else "question")
        }
    }

    private fun requestNotices(activity: DesktopActivity) {
        if (requested || Build.VERSION.SDK_INT < 33) return
        requested = true
        val pref = activity.getSharedPreferences("service", 0)
        if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED ||
            pref.getBoolean("askedForNotifications", false)) return
        // One request in context, after the first task starts. Declining never blocks work.
        runCatching {
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 0x4f43)
            pref.edit().putBoolean("askedForNotifications", true).apply()
        }.onFailure { requested = false }
    }

    fun receive(ctx: Context, proc: Process, line: String) {
        if (proc !== owner) return
        val (signal, id) = event.matchEntire(line)?.destructured ?: return
        val wasActive = id in active
        if (signal != "seen" || !wasActive) deferred.remove(id)
        when (signal) {
            "running", "holding", "background" -> {
                active[id] = when (signal) {
                    "running" -> State.Running
                    "background" -> State.Background
                    else -> State.Holding
                }
                cancel(ctx, id)
            }
            "waiting" -> active[id] = State.Waiting
            "question" -> active[id] = State.Question
            "seen" -> { if (!wasActive) cancel(ctx, id); return }
            else -> { active.remove(id); cancel(ctx, id) }
        }
        if (visible == null && signal in listOf("done", "failed", "question", "waiting")) alert(ctx, id, signal)
        // An inactive session may still need an alert or cancellation (e.g. on
        // deletion), but it cannot start or extend another task's handoff.
        if (!wasActive && id !in active) return
        refresh(ctx, allowHandoff = visible == null && active.isEmpty())
    }

    private fun refresh(ctx: Context, allowHandoff: Boolean = false) {
        if (active.isNotEmpty() && active.values.all { it == State.Holding }) {
            if (heldSince == null) heldSince = SystemClock.elapsedRealtime()
        } else heldSince = null
        val running = service
        if (running != null) running.refresh(allowHandoff)
        else if (active.isNotEmpty() && !starting && holdRemaining() != 0L &&
            (visible != null || pausedAt?.let { SystemClock.elapsedRealtime() - it < 5000 } == true)) {
            // Android 12+ may reject starts from the background. Never wake a stopped
            // app, spin on a rejection, or create a second coding agent.
            starting = true
            try {
                if (ctx.startForegroundService(Intent(ctx, AgentService::class.java)) == null) starting = false
            } catch (e: RuntimeException) {
                starting = false
                Log.w("OpenCode", "Task service unavailable: ${e.javaClass.simpleName}")
            }
        }
        if (active.isNotEmpty()) visible?.let { requestNotices(it) }
    }

    fun started(instance: AgentService) {
        starting = false
        service = instance
    }
    fun stopped(instance: AgentService) {
        if (service === instance) service = null
    }
    fun needsCpu() = visible == null && active.containsValue(State.Running)
    fun idle() = active.isEmpty()
    fun holdRemaining(): Long? = heldSince?.let {
        (HOLD_GRACE - (SystemClock.elapsedRealtime() - it)).coerceAtLeast(0L)
    }

    private fun cancel(ctx: Context, id: String) {
        runCatching { ctx.getSystemService(NotificationManager::class.java).cancel(id, ALERT_ID) }
    }

    private fun notification(ctx: Context, channel: String, id: String?, text: String): Notification.Builder {
        val intent = if (id == null) Intent(ctx, MainActivity::class.java) else target(ctx, id)
        val tap = PendingIntent.getActivity(ctx, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(ctx, channel)
            .setContentTitle("OpenCode").setContentText(text)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentIntent(tap).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true).setShowWhen(channel != WORK)
    }

    private fun text(ctx: Context, ru: String, en: String) =
        if (ctx.resources.configuration.locales[0].language == "ru") ru else en

    fun progress(ctx: Context): Notification {
        val manager = ctx.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(WORK,
            text(ctx, "Фоновая работа", "Background work"), NotificationManager.IMPORTANCE_LOW))
        val first = active.entries.firstOrNull { it.value.needsInput }
            ?: active.entries.firstOrNull { it.value == State.Running } ?: active.entries.firstOrNull()
        val msg = when {
            first == null -> text(ctx, "Завершение работы", "Finishing work")
            first.value.needsInput -> text(ctx, "Агент ждёт вашего ответа", "Agent needs your input")
            first.value == State.Holding || first.value == State.Background -> text(ctx, "Ожидание результата подзадачи", "Waiting for a subtask")
            active.size == 1 -> text(ctx, "Агент выполняет задачу", "Agent is working")
            else -> text(ctx, "Активных задач: ${active.size}", "Active tasks: ${active.size}")
        }
        val builder = notification(ctx, WORK, first?.key, msg).setOngoing(true).setCategory(Notification.CATEGORY_SERVICE)
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return builder.build()
    }

    // A recovered task can settle before Rune loads preferences. Keep the latest
    // event per chat, dropping it on a read receipt, restart or superseding event.
    // Limit startup retries; the first frame and the next resume also retry.
    fun drain(ctx: Context, attempts: Int = 6) {
        if (deferred.isEmpty()) return
        val pending = deferred.toMap()
        deferred.clear()
        for ((id, signal) in pending) {
            if (visible == null || id !in active) alert(ctx, id, signal, attempts)
        }
    }

    private fun alert(ctx: Context, id: String, signal: String, attempts: Int = 6) {
        val mask = try { noticeMask(id) } catch (_: UnsatisfiedLinkError) { -1 }
        if (mask < 0) {
            deferred[id] = signal
            if (deferred.size > 64) deferred.remove(deferred.keys.first())
            if (attempts > 0 && retry == null) {
                val app = ctx.applicationContext
                val next = Runnable { retry = null; drain(app, attempts - 1) }
                retry = next
                handler.postDelayed(next, 500L)
            }
            return
        }
        val (bit, message) = when (signal) {
            "done" -> 1 to text(ctx, "Задача выполнена", "Task completed")
            "failed" -> 2 to text(ctx, "Задача завершилась с ошибкой", "Task failed")
            "waiting" -> 4 to text(ctx, "Требуется ваше разрешение", "Permission needed")
            "question" -> 8 to text(ctx, "Агент задал вопрос", "The agent has a question")
            else -> return
        }
        if (mask and bit == 0) return cancel(ctx, id)
        runCatching {
            val manager = ctx.getSystemService(NotificationManager::class.java)
            if (!manager.areNotificationsEnabled()) return
            manager.createNotificationChannel(NotificationChannel(ALERTS,
                text(ctx, "Ответы и запросы агента", "Agent results and requests"), NotificationManager.IMPORTANCE_DEFAULT))
            manager.notify(id, ALERT_ID, notification(ctx, ALERTS, id, message)
                .setCategory(Notification.CATEGORY_MESSAGE).setAutoCancel(true).build())
        }.onFailure { Log.w("OpenCode", "Task alert unavailable: ${it.javaClass.simpleName}") }
    }
}

class AgentService : Service() {
    private var cpu: PowerManager.WakeLock? = null
    private val handler = Handler(Looper.getMainLooper())
    private val finishHandoff = Runnable { if (TaskMonitor.idle()) stopWork() }
    private val finishHolding = Runnable { if (TaskMonitor.holdRemaining() == 0L) stopWork() }
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // A short run can finish before Android creates the service. Promote first
        // even in that case, then immediately remove the progress notification.
        try {
            startForeground(50, TaskMonitor.progress(this))
            TaskMonitor.started(this)
            refresh()
        } catch (e: RuntimeException) {
            Log.w("OpenCode", "Task service not promoted: ${e.javaClass.simpleName}")
            TaskMonitor.started(this)
            stopWork()
        }
        return START_NOT_STICKY
    }

    internal fun refresh(allowHandoff: Boolean = false) {
        handler.removeCallbacks(finishHandoff)
        handler.removeCallbacks(finishHolding)
        val remaining = TaskMonitor.holdRemaining()
        if (remaining == 0L) return stopWork()
        if (remaining != null) handler.postDelayed(finishHolding, remaining)
        if (TaskMonitor.idle()) {
            if (!allowHandoff) return stopWork()
            // The child's terminal event precedes report delivery. The pipe has
            // no parent ID, so bridge only a bounded gap with the existing FGS;
            // starting a replacement from the background can be denied.
            handler.postDelayed(finishHandoff, 10_000L)
        }
        refreshPower()
        runCatching { getSystemService(NotificationManager::class.java).notify(50, TaskMonitor.progress(this)) }
    }

    internal fun refreshPower() {
        if (!TaskMonitor.needsCpu()) return releaseCpu()
        if (cpu != null) return
        // Bound the screen-off budget even if a model stops replying. No renewal
        // from progress events, and no lock while waiting for a person.
        cpu = runCatching {
            getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OpenCode:Agent")
                .apply { setReferenceCounted(false); acquire(15 * 60_000L) }
        }.getOrNull()
    }

    private fun releaseCpu() {
        cpu?.let { if (it.isHeld) it.release() }
        cpu = null
    }

    private fun stopWork() {
        handler.removeCallbacks(finishHandoff)
        handler.removeCallbacks(finishHolding)
        TaskMonitor.stopped(this)
        releaseCpu()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        handler.removeCallbacks(finishHandoff)
        handler.removeCallbacks(finishHolding)
        TaskMonitor.stopped(this)
        releaseCpu()
        super.onDestroy()
    }
}
