package dev.ocmobile.app.preview

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

// Real reader protocol + worker; all child processes are in-memory fakes.
// No Android, DNS, HTTP, URLs outside this synthetic fixture, or real process launch.
private val failure = PublicReaderReply.Failure.PROTOCOL
private const val ADDRESS = "https://example.com/fixture"
private val BODY = "Пример 🌲\n<script>plain only</script>\nOCM-READER/1 ERR NETWORK"
private fun frame(body: String = BODY, truncated: Boolean = true, links: List<String> = emptyList()): ByteArray {
    val bytes = body.toByteArray(StandardCharsets.UTF_8)
    val out = ByteArrayOutputStream()
    out.write("OCM-READER/2 OK ${if (truncated) 1 else 0} ${bytes.size} ${links.size}\n".toByteArray(StandardCharsets.US_ASCII))
    out.write(bytes)
    for (link in links) {
        val linkBytes = link.toByteArray(StandardCharsets.UTF_8)
        out.write("${linkBytes.size}\n".toByteArray(StandardCharsets.US_ASCII))
        out.write(linkBytes)
    }
    return out.toByteArray()
}
private fun parse(bytes: ByteArray, base: String = ADDRESS) = PublicReaderWire.parse(bytes, base)
private fun expectText(reply: PublicReaderReply, body: String = BODY, truncated: Boolean = true, links: List<String> = emptyList()) {
    check(reply is PublicReaderReply.Text && reply.text == body && reply.truncated == truncated && reply.links == links)
    check(!reply.toString().contains(body) && links.none { reply.toString().contains(it) })
}
private fun wait(latch: CountDownLatch) { check(latch.await(5, TimeUnit.SECONDS)) { "fixture timed out" } }

private class Delivery {
    val done = CountDownLatch(1)
    val result = AtomicReference<PublicReaderReply>()
    val calls = AtomicInteger()
    fun complete(reply: PublicReaderReply) {
        calls.incrementAndGet()
        check(result.compareAndSet(null, reply)) { "duplicate result" }
        done.countDown()
    }
    fun get(): PublicReaderReply { wait(done); return result.get() }
}

private open class Child(
    bytes: ByteArray = frame(),
    private val code: Int = 0,
    private var exited: Boolean = true
) : PublicReaderChild {
    val written = ByteArrayOutputStream()
    val killed = AtomicInteger()
    override val stdin: OutputStream get() = written
    override val stdout: InputStream = ByteArrayInputStream(bytes)
    override fun waitFor(millis: Long): Boolean = exited
    override fun exitCode(): Int { check(exited); return code }
    override fun terminate() { killed.incrementAndGet(); exited = true }
}

private class Blocked(private val retain: Boolean = false) : PublicReaderChild {
    val entered = CountDownLatch(1)
    val killed = CountDownLatch(1)
    val exited = CountDownLatch(1)
    val written = ByteArrayOutputStream()
    val killCount = AtomicInteger()
    private val late = frame()
    private var offset = 0
    override val stdin: OutputStream get() = written
    override val stdout = object : InputStream() {
        override fun read(): Int {
            entered.countDown()
            wait(killed)
            return if (offset >= late.size) -1 else late[offset++].toInt() and 255
        }
        override fun read(buffer: ByteArray, off: Int, len: Int): Int {
            entered.countDown()
            wait(killed)
            if (offset >= late.size) return -1
            val n = minOf(len, late.size - offset)
            late.copyInto(buffer, off, offset, offset + n)
            offset += n
            return n
        }
    }
    override fun waitFor(millis: Long): Boolean = exited.await(millis, TimeUnit.MILLISECONDS)
    override fun exitCode(): Int { check(exited.count == 0L); return 0 }
    override fun terminate() {
        killCount.incrementAndGet()
        killed.countDown()
        if (!retain) exited.countDown()
    }
    fun finish() { exited.countDown() }
}

private fun start(worker: PublicReaderWorker, child: PublicReaderChild, done: Delivery) =
    (worker.start(ADDRESS, { child }, done::complete) as PublicReaderStart.Started).handle

private fun startWhenIdle(worker: PublicReaderWorker, done: Delivery) {
    val startTime = System.nanoTime()
    while (true) {
        when (worker.start(ADDRESS, { Child() }, done::complete)) {
            is PublicReaderStart.Started -> return
            PublicReaderStart.Busy -> {
                check(System.nanoTime() - startTime < TimeUnit.SECONDS.toNanos(5))
                Thread.sleep(25)
            }
            else -> error("new request could not begin")
        }
    }
}

private fun wire() {
    val request = PublicReaderWire.request(ADDRESS)!!
    check(String(request, StandardCharsets.US_ASCII) == "OCM-READER/2 GET ${ADDRESS.length}\n$ADDRESS")
    for (bad in listOf("", "http://example.com/", " https://example.com/", "https://example.com/\n",
        "https://example.com/?token=secret", "https://example.com/#fragment", "https://user:pass@example.com/",
        "https://example.com/\\", "https://example.com/é", "https://example.com/" + "a".repeat(2048))) {
        check(PublicReaderWire.request(bad) == null)
    }
    expectText(parse(frame()))
    expectText(parse(frame("x".repeat(PublicReaderWire.MAX_TEXT), false)), "x".repeat(PublicReaderWire.MAX_TEXT), false)
    for (bad in listOf(
        "OCM-READER/2 OK 1 4 0\nx", "OCM-READER/2 OK 1 01 0\nx", "OCM-READER/2 OK 2 1 0\nx",
        "OCM-READER/2 OK 1 1 0\nxx", "OCM-READER/2 OK 0 0 0\n", "OCM-READER/2 ERR NETWORK\nhidden",
        "OCM-READER/2 ERR UNKNOWN\n", "OCM-READER/1 OK 0 1\nx", "OCM-READER/2 OK 0 1 0\r\nx",
        "OCM-READER/2 OK 0 1 9\nx", "OCM-READER/2 OK 0 1 01\nx",
        "OCM-READER/2 OK 0 1 1\nx", "OCM-READER/2 OK 0 1 1\nx0\n", "OCM-READER/2 OK 0 1 1\nx01\nz",
        "OCM-READER/2 OK 0 1 1\nx513\n", "OCM-READER/2 OK 0 1 1\nx1000\n", "X".repeat(65) + "\nx"
    )) check(parse(bad.toByteArray()) == failure)
    check(parse(ByteArray(PublicReaderWire.MAX_WIRE + 1)) == failure)
    check(parse("OCM-READER/2 OK 0 1 0\n".toByteArray() + byteArrayOf(0xff.toByte())) == PublicReaderReply.Failure.UTF8)
    check(parse(frame("Z\u202e", false)) == failure)
    check(parse(frame("A\u0000B", false)) == failure)
    check(parse(frame(" \n", false)) == PublicReaderReply.Failure.EMPTY)
    for (code in listOf("INVALID_URL", "DENIED", "BUSY", "NETWORK", "TIMEOUT", "REDIRECT", "HTTP_STATUS",
        "CONTENT", "ENCODING", "TOO_LARGE", "UTF8", "EMPTY"))
        check(parse("OCM-READER/2 ERR $code\n".toByteArray()) == PublicReaderReply.Failure.valueOf(code))

    val goodLinks = listOf("https://example.com/next", "https://example.com/another-2.html")
    expectText(parse(frame(links = goodLinks)), links = goodLinks)
    for (bad in listOf("https://example.com.evil/x", "https://other.example.com/x",
        "http://example.com/x", "https://example.com:443/x", "https://example.com@evil.com/x",
        "https://127.0.0.1/x", "https://example.com/a?secret", "https://example.com/a#x",
        "https://example.com/%2F", "https://example.com/a/../b", "https://example.com/a//b",
        "https://example.com/\u202e", "https://example.com/a\nb", "/relative", "https://example.com")) {
        check(parse(frame(links = listOf(bad))) == failure)
    }
    check(parse(frame(links = goodLinks + goodLinks[0])) == failure)
    check(parse(frame(links = goodLinks), "https://other.example.com/") == failure)
    check(parse(frame(links = goodLinks).dropLast(1).toByteArray()) == failure)
    check(parse(frame(links = goodLinks) + byteArrayOf(0)) == failure)
    val maxLinks = (0 until PublicReaderWire.MAX_LINKS).map {
        val prefix = "https://example.com/"
        prefix + "a".repeat(PublicReaderWire.MAX_LINK - prefix.length - 1) + it
    }
    val max = "x".repeat(PublicReaderWire.MAX_TEXT)
    expectText(parse(frame(max, false, maxLinks)), max, false, maxLinks)
    check(parse(frame(links = maxLinks + "https://example.com/overflow")) == failure)
    check(parse(frame(links = listOf(maxLinks[0] + "a"))) == failure)
}

private fun explicitNavigationHistory() {
    val worker = PublicReaderWorker(2000, 100)
    val history = PublicReaderHistory()
    val calls = AtomicInteger()
    val chosen = "https://example.com/next"
    val initial = Child(frame(links = listOf(chosen)))
    val first = Delivery()
    check(worker.start(ADDRESS, { calls.incrementAndGet(); initial }, first::complete) is PublicReaderStart.Started)
    history.started(1, ADDRESS)
    check(history.completed(1, first.get()))
    val page = history.current!!
    check(page.address == ADDRESS && page.reply.text == BODY && !history.canBack)
    check(!page.toString().contains(ADDRESS))
    check(history.choose(page, "https://example.com/unsuggested") == null)
    // Candidate selection is not a request, does not alter current/history.
    check(history.choose(page, chosen) == chosen)
    check(calls.get() == 1 && history.current === page)
    check(initial.written.toByteArray().contentEquals(PublicReaderWire.request(ADDRESS)))

    val child = Child(frame("Next document", false))
    val second = Delivery()
    check(worker.start(chosen, { calls.incrementAndGet(); child }, second::complete) is PublicReaderStart.Started)
    history.started(2, chosen)
    check(!history.canBack && history.choose(page, chosen) == null)
    check(!history.completed(1, PublicReaderReply.Text("stale", false)))
    check(history.completed(2, second.get()))
    val next = history.current!!
    check(next.address == chosen && next.reply.text == "Next document" && history.canBack)
    check(child.written.toByteArray().contentEquals(PublicReaderWire.request(chosen)))
    check(history.choose(page, chosen) == null)
    // Back restores the exact cached first snapshot and makes no request.
    check(history.back() === page && history.current === page && calls.get() == 2)
    check(history.back() == null)
    history.started(3, chosen)
    check(history.completed(3, PublicReaderReply.Failure.NETWORK))
    check(history.current === page && !history.canBack)
    history.started(4, chosen)
    history.cancelPending()
    check(!history.completed(4, PublicReaderReply.Text("late canceled result", false)))
    check(history.current === page && history.choose(page, chosen) == chosen)
    history.started(5, chosen)
    history.clear()
    check(history.current == null && !history.canBack && history.choose(page, chosen) == null)
    check(!history.completed(5, PublicReaderReply.Text("late background result", false)))
    check(calls.get() == 2)
}

private fun boundedHistory() {
    val history = PublicReaderHistory()
    for (i in 0L..6L) {
        history.started(i, "https://example.com/$i")
        check(history.completed(i, PublicReaderReply.Text("page $i", false)))
    }
    check(history.current?.reply?.text == "page 6")
    // Refreshing the same exact address replaces current, without consuming
    // a history slot; only four snapshots total are ever retained.
    history.started(7, "https://example.com/6")
    check(history.completed(7, PublicReaderReply.Text("refreshed", false)))
    check(history.current?.reply?.text == "refreshed")
    for (i in 5 downTo 3) check(history.back()?.reply?.text == "page $i")
    check(history.back() == null && !history.canBack)
    history.clear()
    check(history.current == null)
}
private fun normalAndBounds() {
    val worker = PublicReaderWorker(2000, 100)
    val calls = AtomicInteger()
    check(worker.start("http://example.com/", { calls.incrementAndGet(); Child() }, { error("invalid callback") }) == PublicReaderStart.Invalid)
    check(calls.get() == 0)
    val child = Child()
    val done = Delivery()
    start(worker, child, done)
    expectText(done.get())
    check(child.written.toByteArray().contentEquals(PublicReaderWire.request(ADDRESS)))
    check(child.killed.get() == 0)
    val invalidExit = Delivery()
    start(worker, Child(code = 2), invalidExit)
    check(invalidExit.get() == PublicReaderReply.Failure.NETWORK)
    val hugeChild = Child(ByteArray(PublicReaderWire.MAX_WIRE + 1), exited = false)
    val huge = Delivery()
    start(worker, hugeChild, huge)
    check(huge.get() == failure && hugeChild.killed.get() > 0)
    val after = Delivery()
    start(worker, Child(), after)
    expectText(after.get())
}

private fun cancelAndBusy() {
    val worker = PublicReaderWorker(3000, 100)
    val child = Blocked()
    val done = Delivery()
    val handle = start(worker, child, done)
    wait(child.entered)
    check(worker.start(ADDRESS, { error("concurrent launch") }, { error("concurrent completion") }) == PublicReaderStart.Busy)
    handle.cancel()
    check(done.get() == PublicReaderReply.Failure.CANCELLED)
    wait(child.exited)
    check(child.killCount.get() > 0)
    val next = Delivery()
    start(worker, Child(), next)
    expectText(next.get())
}

private fun cancelDuringLaunch() {
    val worker = PublicReaderWorker(3000, 100)
    val launchEntered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val child = Child(exited = false)
    val done = Delivery()
    val handle = (worker.start(ADDRESS, {
        launchEntered.countDown()
        wait(release)
        child
    }, done::complete) as PublicReaderStart.Started).handle
    wait(launchEntered)
    handle.cancel()
    release.countDown()
    check(done.get() == PublicReaderReply.Failure.CANCELLED)
    check(child.written.size() == 0 && child.killed.get() > 0)
}

private fun timeout() {
    val worker = PublicReaderWorker(500, 100)
    val child = Blocked()
    val done = Delivery()
    start(worker, child, done)
    wait(child.entered)
    check(done.get() == PublicReaderReply.Failure.TIMEOUT)
    wait(child.exited)
    check(child.killCount.get() > 0)
    val next = Delivery()
    startWhenIdle(worker, next)
    expectText(next.get())
    check(done.calls.get() == 1)
}

private fun timeoutDuringLaunch() {
    val worker = PublicReaderWorker(500, 100)
    val launchEntered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val child = Child(exited = false)
    val done = Delivery()
    check(worker.start(ADDRESS, {
        launchEntered.countDown()
        wait(release)
        child
    }, done::complete) is PublicReaderStart.Started)
    wait(launchEntered)
    // The launcher has not returned a child; the timeout is still delivered
    // promptly and the global lease remains occupied.
    check(done.get() == PublicReaderReply.Failure.TIMEOUT)
    check(release.count == 1L)
    check(worker.start(ADDRESS, { error("overlapping launch") }, { error("busy callback") }) == PublicReaderStart.Busy)
    release.countDown()
    val next = Delivery()
    startWhenIdle(worker, next)
    expectText(next.get())
    check(child.written.size() == 0 && child.killed.get() > 0)
    check(done.calls.get() == 1)
}

private fun timeoutDuringPipeClose() {
    val worker = PublicReaderWorker(500, 100)
    val closing = CountDownLatch(1)
    val release = CountDownLatch(1)
    val child = object : Child() {
        override val stdout: InputStream = object : ByteArrayInputStream(frame()) {
            override fun close() {
                closing.countDown()
                wait(release)
                super.close()
            }
        }
    }
    val done = Delivery()
    start(worker, child, done)
    wait(closing)
    check(done.get() == PublicReaderReply.Failure.TIMEOUT)
    check(worker.start(ADDRESS, { error("overlapping cleanup") }, { error("busy callback") }) == PublicReaderStart.Busy)
    release.countDown()
    val next = Delivery()
    startWhenIdle(worker, next)
    expectText(next.get())
    check(done.calls.get() == 1)
}

private fun retainLeaseUntilConfirmedExit() {
    val worker = PublicReaderWorker(3000, 50)
    val child = Blocked(retain = true)
    val done = Delivery()
    val handle = start(worker, child, done)
    wait(child.entered)
    handle.cancel()
    check(done.get() == PublicReaderReply.Failure.CANCELLED)
    check(worker.start(ADDRESS, { error("unconfirmed old child") }, { error("busy completion") }) == PublicReaderStart.Busy)
    child.finish()
    wait(child.exited)
    val next = Delivery()
    startWhenIdle(worker, next)
    expectText(next.get())
}

fun main() {
    wire()
    explicitNavigationHistory()
    boundedHistory()
    normalAndBounds()
    cancelAndBusy()
    cancelDuringLaunch()
    timeout()
    timeoutDuringLaunch()
    timeoutDuringPipeClose()
    retainLeaseUntilConfirmedExit()
    println("10 reader wire/worker/history scenarios passed")
}
