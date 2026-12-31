package dev.ocmobile.app.preview

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

// No Android, WebView, model, connection, persistence or logging APIs in this
// boundary. The executable's stdin/stdout are the only communications channel.
internal sealed interface PublicReaderReply {
    class Text(val text: String, val truncated: Boolean, links: List<String> = emptyList()) : PublicReaderReply {
        val links: List<String> = links.toList()
        override fun toString(): String = "PublicReaderText(${text.length} chars, truncated=$truncated, links=${links.size})"
    }
    enum class Failure : PublicReaderReply {
        INVALID_URL, DENIED, BUSY, NETWORK, TIMEOUT, REDIRECT, HTTP_STATUS,
        CONTENT, ENCODING, TOO_LARGE, UTF8, EMPTY, PROTOCOL, CANCELLED
    }
}

internal object PublicReaderWire {
    const val MAX_URL = 2048
    const val MAX_TEXT = 16 * 1024
    const val MAX_LINKS = 8
    const val MAX_LINK = 512
    // At most eight 3-digit length headers plus newline and URL bytes.
    const val MAX_WIRE = MAX_TEXT + 64 + MAX_LINKS * (MAX_LINK + 4)
    private const val MAGIC = "OCM-READER/2"
    private val ok = Regex("OCM-READER/2 OK ([01]) ([1-9][0-9]{0,4}) ([0-8])")
    private val error = Regex("OCM-READER/2 ERR ([A-Z0-9_]{1,16})")

    // Do not trim or truncate. A truncated address could contact a different
    // path than the person chose. The broker performs authoritative validation.
    private fun authorityOf(address: String): String? {
        if (address.length !in 1..MAX_URL || !address.startsWith("https://") ||
            address.any { it.code !in 0x21..0x7e || it == '?' || it == '#' || it == '\\' }) return null
        val authority = address.substring(8).substringBefore('/')
        if (authority.isEmpty() || authority.contains('@') || authority.contains('%')) return null
        return authority
    }

    fun request(address: String): ByteArray? {
        authorityOf(address) ?: return null
        val bytes = address.toByteArray(StandardCharsets.US_ASCII)
        return "$MAGIC GET ${bytes.size}\n".toByteArray(StandardCharsets.US_ASCII) + bytes
    }

    // Independently validate the exact literal same-authority path; no URL
    // normalization. The broker still authoritatively validates every Read,
    // including the public IP/DNS/TLS checks.
    fun matchesCandidate(address: String, candidate: String): Boolean {
        val authority = authorityOf(address) ?: return false
        if (candidate.length !in 1..MAX_LINK || authorityOf(candidate) != authority) return false
        val prefix = "https://$authority"
        if (!candidate.startsWith(prefix)) return false
        val path = candidate.substring(prefix.length)
        return path.startsWith("/") && !path.contains("//") &&
            path.split('/').none { it == "." || it == ".." } &&
            path.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in "/-_.~" }
    }

    fun parse(wire: ByteArray, address: String): PublicReaderReply {
        val invalid = PublicReaderReply.Failure.PROTOCOL
        if (wire.size > MAX_WIRE) return invalid
        val newline = wire.indexOf('\n'.code.toByte())
        if (newline !in 1..63) return invalid
        for (i in 0 until newline) if ((wire[i].toInt() and 255) !in 0x20..0x7e) return invalid
        val header = String(wire, 0, newline, StandardCharsets.US_ASCII)
        error.matchEntire(header)?.let { frame ->
            if (wire.size != newline + 1) return invalid
            return when (frame.groupValues[1]) {
                "INVALID_URL" -> PublicReaderReply.Failure.INVALID_URL
                "DENIED" -> PublicReaderReply.Failure.DENIED
                "BUSY" -> PublicReaderReply.Failure.BUSY
                "NETWORK" -> PublicReaderReply.Failure.NETWORK
                "TIMEOUT" -> PublicReaderReply.Failure.TIMEOUT
                "REDIRECT" -> PublicReaderReply.Failure.REDIRECT
                "HTTP_STATUS" -> PublicReaderReply.Failure.HTTP_STATUS
                "CONTENT" -> PublicReaderReply.Failure.CONTENT
                "ENCODING" -> PublicReaderReply.Failure.ENCODING
                "TOO_LARGE" -> PublicReaderReply.Failure.TOO_LARGE
                "UTF8" -> PublicReaderReply.Failure.UTF8
                "EMPTY" -> PublicReaderReply.Failure.EMPTY
                else -> invalid
            }
        }
        val success = ok.matchEntire(header) ?: return invalid
        val length = success.groupValues[2].toIntOrNull() ?: return invalid
        val count = success.groupValues[3].toIntOrNull() ?: return invalid
        val start = newline + 1
        if (length !in 1..MAX_TEXT || count !in 0..MAX_LINKS || wire.size - start < length) return invalid
        val body = try {
            StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(wire, start, length)).toString()
        } catch (_: Exception) { return PublicReaderReply.Failure.UTF8 }
        if (body.isBlank()) return PublicReaderReply.Failure.EMPTY
        if (body.any { (Character.isISOControl(it) && it != '\n' && it != '\r' && it != '\t') ||
                it in '\u202A'..'\u202E' || it in '\u2066'..'\u2069' }) return invalid
        val links = ArrayList<String>(count)
        var at = start + length
        repeat(count) {
            val first = at
            var size = 0
            while (at < wire.size && wire[at] != '\n'.code.toByte()) {
                val digit = (wire[at].toInt() and 255) - '0'.code
                if (at - first >= 3 || digit !in 0..9 || (at == first && digit == 0)) return invalid
                size = size * 10 + digit
                at++
            }
            if (at == first || at >= wire.size || size !in 1..MAX_LINK) return invalid
            at++
            if (wire.size - at < size) return invalid
            for (i in at until at + size) if ((wire[i].toInt() and 255) !in 0x21..0x7e) return invalid
            val link = String(wire, at, size, StandardCharsets.US_ASCII)
            if (!matchesCandidate(address, link) || links.contains(link)) return invalid
            links.add(link)
            at += size
        }
        if (at != wire.size) return invalid
        // Text and source-address suggestions are inert. Only the user's
        // separate Read action may initiate navigation.
        return PublicReaderReply.Text(body, success.groupValues[1] == "1", links)
    }
}

// Memory-only navigation model. Four complete pages maximum, including the
// current page. No networking, persistence, URI launch or other side effects.
// Failures/cancel/stale replies never replace a successfully rendered page.
internal class PublicReaderHistory {
    class Page(val address: String, val reply: PublicReaderReply.Text) {
        override fun toString(): String = "PublicReaderPage(redacted)"
    }
    private class Pending(val token: Long, val address: String)
    private var pending: Pending? = null
    private val older = ArrayDeque<Page>()
    var current: Page? = null
        private set
    val canBack: Boolean get() = pending == null && older.isNotEmpty()

    fun started(token: Long, address: String) {
        check(pending == null)
        pending = Pending(token, address)
    }

    fun completed(token: Long, reply: PublicReaderReply): Boolean {
        val request = pending ?: return false
        if (request.token != token) return false
        pending = null
        if (reply is PublicReaderReply.Text) {
            val last = current
            if (last != null && last.address != request.address) {
                older.addLast(last)
                if (older.size > 3) older.removeFirst()
            }
            current = Page(request.address, reply)
        }
        return true
    }

    fun cancelPending() { pending = null }

    fun choose(page: Page, address: String): String? {
        if (pending != null || current !== page || address !in page.reply.links ||
            !PublicReaderWire.matchesCandidate(page.address, address)) return null
        return address
    }

    fun back(): Page? {
        if (!canBack) return null
        return older.removeLast().also { current = it }
    }

    fun clear() {
        pending = null
        current = null
        older.clear()
    }
}

// Implemented only by the Activity's fixed packaged executable and JVM fakes.
// No command arguments carrying a URL, shell dispatch, or inherited credentials.
internal interface PublicReaderChild {
    val stdin: OutputStream
    val stdout: InputStream
    fun waitFor(millis: Long): Boolean
    fun exitCode(): Int
    fun terminate()
}

private object PublicReaderWatchdog {
    val executor = ScheduledThreadPoolExecutor(1) { runnable ->
        Thread(runnable, "ocm-reader-watchdog").apply { isDaemon = true }
    }.apply { removeOnCancelPolicy = true }

    fun terminate(target: PublicReaderChild) {
        // Cancellation is also triggered from the Activity's main thread. The
        // owned native process/pipe operation must happen off that thread.
        try { executor.execute { try { target.terminate() } catch (_: Exception) {} } }
        catch (_: Exception) { /* worker's finally still terminates the child */ }
    }
}

internal class PublicReaderHandle {
    private val lock = Any()
    private var child: PublicReaderChild? = null
    private var stopped: PublicReaderReply.Failure? = null

    fun reason(): PublicReaderReply.Failure? = synchronized(lock) { stopped }
    fun cancel() = stop(PublicReaderReply.Failure.CANCELLED)
    fun timeout() = stop(PublicReaderReply.Failure.TIMEOUT)

    private fun stop(reason: PublicReaderReply.Failure) {
        val target = synchronized(lock) {
            if (stopped != null) return
            stopped = reason
            child
        }
        // Never hold the state lock across a native process operation.
        if (target != null) PublicReaderWatchdog.terminate(target)
    }

    fun attach(target: PublicReaderChild): Boolean {
        val live = synchronized(lock) { child = target; stopped == null }
        if (!live) try { target.terminate() } catch (_: Exception) {}
        return live
    }

    fun detach(target: PublicReaderChild) = synchronized(lock) {
        if (child === target) child = null
    }
}

internal sealed interface PublicReaderStart {
    class Started(val handle: PublicReaderHandle) : PublicReaderStart
    data object Invalid : PublicReaderStart
    data object Busy : PublicReaderStart
    data object Unavailable : PublicReaderStart
}

// At most one child/worker even if an Activity closes/reopens while a prior
// process is still being killed. A stuck launch/kill retains the lease instead
// of permitting unbounded subprocesses. No Activity/UI reference is stored here.
internal class PublicReaderWorker(
    private val timeoutMillis: Long = 15_000,
    private val cleanupMillis: Long = 1_500
) {
    private val busy = AtomicBoolean(false)

    fun start(
        address: String,
        launch: () -> PublicReaderChild,
        complete: (PublicReaderReply) -> Unit
    ): PublicReaderStart {
        val request = PublicReaderWire.request(address) ?: return PublicReaderStart.Invalid
        if (!busy.compareAndSet(false, true)) {
            request.fill(0)
            return PublicReaderStart.Busy
        }
        val handle = PublicReaderHandle()
        return try {
            Thread({ perform(address, request, handle, launch, complete) }, "ocm-public-reader").apply {
                isDaemon = true
                start()
            }
            PublicReaderStart.Started(handle)
        } catch (_: Exception) {
            request.fill(0)
            busy.set(false)
            PublicReaderStart.Unavailable
        }
    }

    private fun perform(
        address: String, request: ByteArray, handle: PublicReaderHandle,
        launch: () -> PublicReaderChild, complete: (PublicReaderReply) -> Unit
    ) {
        var child: PublicReaderChild? = null
        var result: PublicReaderReply = PublicReaderReply.Failure.NETWORK
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
        var alarm: java.util.concurrent.ScheduledFuture<*>? = null
        val delivered = AtomicBoolean(false)
        fun deliver(reply: PublicReaderReply) {
            if (delivered.compareAndSet(false, true)) {
                try { complete(reply) } catch (_: Exception) {}
            }
        }
        fun expire() {
            handle.timeout()
            // Report the deadline independently of a stuck launch/cleanup,
            // without releasing the child lease. A late worker result cannot
            // replace it. The OS may still delay actual process termination.
            deliver(handle.reason() ?: PublicReaderReply.Failure.TIMEOUT)
        }
        fun live(): Boolean {
            if (System.nanoTime() - deadline >= 0) expire()
            return handle.reason() == null
        }
        fun remaining(): Long = TimeUnit.NANOSECONDS.toMillis((deadline - System.nanoTime()).coerceAtLeast(0)).coerceAtLeast(1)
        try {
            alarm = PublicReaderWatchdog.executor.schedule({ expire() }, timeoutMillis, TimeUnit.MILLISECONDS)
            if (live()) {
                val started = launch()
                child = started
                if (handle.attach(started) && live()) {
                    started.stdin.use { sink ->
                        // Only the complete length-framed request can start a fetch.
                        if (live()) {
                            sink.write(request)
                            sink.flush()
                        }
                    }
                    if (live()) {
                        val bytes = started.stdout.use { source -> bounded(source, ::live) }
                        try {
                            if (bytes != null && live()) {
                                if (!started.waitFor(remaining())) expire()
                                if (live() && started.exitCode() == 0) result = PublicReaderWire.parse(bytes, address)
                            } else if (live()) {
                                result = PublicReaderReply.Failure.PROTOCOL
                            }
                        } finally { bytes?.fill(0) }
                    }
                }
            }
        } catch (_: Exception) {
            // Neither OS exceptions nor the input/output bytes enter diagnostics.
            result = PublicReaderReply.Failure.NETWORK
        } finally {
            request.fill(0)
            val target = child
            val stopped = target == null || terminateAndConfirm(target)
            if (target != null && stopped) handle.detach(target)
            if (stopped) busy.set(false)
            // Bound success independently of the watchdog's scheduling. Never
            // allow an old canceled/expired result to become visible.
            if (System.nanoTime() - deadline >= 0) expire()
            deliver(handle.reason() ?: if (stopped) result else PublicReaderReply.Failure.NETWORK)
            alarm?.cancel(false)
            if (target != null && !stopped) {
                // Kernel/process failure: keep exactly one lease until the exact
                // child is confirmed dead. No retry/fork, even after UI dismissal.
                while (!terminateAndConfirm(target)) {
                    try { Thread.sleep(250) } catch (_: InterruptedException) {}
                }
                handle.detach(target)
                busy.set(false)
            }
        }
    }

    private fun terminateAndConfirm(child: PublicReaderChild): Boolean {
        return try {
            if (!child.waitFor(0)) {
                child.terminate()
                if (!child.waitFor(cleanupMillis)) return false
            }
            try { child.stdin.close() } catch (_: Exception) {}
            try { child.stdout.close() } catch (_: Exception) {}
            true
        } catch (_: Exception) { false }
    }

    private fun bounded(source: InputStream, live: () -> Boolean): ByteArray? {
        val out = ByteArrayOutputStream()
        val chunk = ByteArray(4096)
        while (live()) {
            val n = source.read(chunk)
            if (!live()) return null
            if (n == -1) return out.toByteArray()
            if (n <= 0 || out.size() + n > PublicReaderWire.MAX_WIRE) return null
            out.write(chunk, 0, n)
        }
        return null
    }

    companion object {
        val shared = PublicReaderWorker()

    }
}
