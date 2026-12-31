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
private fun frame(body: String = BODY, truncated: Boolean = true): ByteArray {
    val bytes = body.toByteArray(StandardCharsets.UTF_8)
    return "OCM-READER/1 OK ${if (truncated) 1 else 0} ${bytes.size}\n".toByteArray(StandardCharsets.US_ASCII) + bytes
}
private fun expectText(reply: PublicReaderReply, body: String = BODY, truncated: Boolean = true) {
    check(reply is PublicReaderReply.Text && reply.text == body && reply.truncated == truncated)
    check(!reply.toString().contains(body))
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
    check(String(request, StandardCharsets.US_ASCII) == "OCM-READER/1 GET ${ADDRESS.length}\n$ADDRESS")
    for (bad in listOf("", "http://example.com/", " https://example.com/", "https://example.com/\n",
        "https://example.com/?token=secret", "https://example.com/#fragment", "https://user:pass@example.com/",
        "https://example.com/\\", "https://example.com/é", "https://example.com/" + "a".repeat(2048))) {
        check(PublicReaderWire.request(bad) == null)
    }
    expectText(PublicReaderWire.parse(frame()))
    expectText(PublicReaderWire.parse(frame("x".repeat(PublicReaderWire.MAX_TEXT), false)), "x".repeat(PublicReaderWire.MAX_TEXT), false)
    for (bad in listOf(
        "OCM-READER/1 OK 1 4\nx", "OCM-READER/1 OK 1 01\nx", "OCM-READER/1 OK 2 1\nx",
        "OCM-READER/1 OK 1 1\nxx", "OCM-READER/1 OK 0 0\n", "OCM-READER/1 ERR NETWORK\nhidden",
        "OCM-READER/1 ERR UNKNOWN\n", "OCM-READER/2 OK 0 1\nx", "OCM-READER/1 OK 0 1\r\nx",
        "X".repeat(65) + "\nx"
    )) check(PublicReaderWire.parse(bad.toByteArray()) == failure)
    check(PublicReaderWire.parse(ByteArray(PublicReaderWire.MAX_WIRE + 1)) == failure)
    check(PublicReaderWire.parse("OCM-READER/1 OK 0 1\n".toByteArray() + byteArrayOf(0xff.toByte())) == PublicReaderReply.Failure.UTF8)
    check(PublicReaderWire.parse(frame("Z\u202e", false)) == failure)
    check(PublicReaderWire.parse(frame("A\u0000B", false)) == failure)
    check(PublicReaderWire.parse(frame(" \n", false)) == PublicReaderReply.Failure.EMPTY)
    for (code in listOf("INVALID_URL", "DENIED", "BUSY", "NETWORK", "TIMEOUT", "REDIRECT", "HTTP_STATUS",
        "CONTENT", "ENCODING", "TOO_LARGE", "UTF8", "EMPTY"))
        check(PublicReaderWire.parse("OCM-READER/1 ERR $code\n".toByteArray()) == PublicReaderReply.Failure.valueOf(code))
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
    normalAndBounds()
    cancelAndBusy()
    cancelDuringLaunch()
    timeout()
    timeoutDuringLaunch()
    timeoutDuringPipeClose()
    retainLeaseUntilConfirmedExit()
    println("8 reader wire/worker scenarios passed")
}
