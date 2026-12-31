package dev.ocmobile.app.preview

import java.io.Closeable
import java.io.IOException
import java.nio.charset.StandardCharsets

// No Android provider API is hidden in this policy. The Activity must resolve
// a verified system document URI and use a non-truncating "rw" FD. The pure
// helper then enforces identity, empty destination, checked close and readback.
internal object ProjectZipIO {
    const val MAX_ARCHIVE = 32 * 1024 * 1024
    const val MAX_MANIFEST = 8 * 1024 * 1024
    private const val CHUNK = 64 * 1024
    const val PAGE_SIZE = 40
    // Only the primary public Documents/Download filesystem provider has a
    // path we can bind to the actual seekable descriptor. Opaque Downloads or
    // media IDs, cloud providers and the app's own source provider fail closed.
    const val AUTHORITY = "com.android.externalstorage.documents"
    const val PROVIDER_PACKAGE = "com.android.externalstorage"
    fun localAuthority(scheme: String?, authority: String?, systemProvider: Boolean, packageName: String?): Boolean =
        scheme == "content" && authority == AUTHORITY && systemProvider && packageName == PROVIDER_PACKAGE

    fun publicRelative(documentId: String): String? {
        val relative = documentId.takeIf { it.startsWith("primary:") }?.removePrefix("primary:") ?: return null
        if (!relativePath(relative)) return null
        val parts = relative.split('/')
        if (parts.first() !in setOf("Documents", "Download") || parts.any { it.startsWith(".") }) return null
        return relative
    }

    fun zipName(name: String): Boolean =
        component(name) && !name.startsWith(".") && name.endsWith(".zip", ignoreCase = true) &&
            name.toByteArray(StandardCharsets.UTF_8).size <= 255

    fun childRelative(parentId: String, childId: String, displayName: String): String? {
        val parent = publicRelative(parentId) ?: return null
        val child = publicRelative(childId) ?: return null
        if (!zipName(displayName) || child != "$parent/$displayName") return null
        return child
    }

    data class Bounds(val manifestStart: Int, val manifestLength: Int, val archiveStart: Int, val archiveLength: Int)

    fun bounds(payload: ByteArray): Bounds? {
        if (payload.size !in 9..(4 + MAX_MANIFEST + MAX_ARCHIVE)) return null
        var length = 0L
        for (i in 0..3) length = length or ((payload[i].toLong() and 255L) shl (i * 8))
        if (length !in 1L..MAX_MANIFEST.toLong()) return null
        val start = 4 + length.toInt()
        val archive = payload.size - start
        if (archive !in 4..MAX_ARCHIVE) return null
        // The real core has already validated the ZIP; this is only defensive
        // framing of the single-use JNI packet, not another archive parser.
        if (payload[start] != 0x50.toByte() || payload[start + 1] != 0x4b.toByte() ||
            payload[start + 2] != 0x03.toByte() || payload[start + 3] != 0x04.toByte()) return null
        return Bounds(4, length.toInt(), start, archive)
    }

    private fun unsafeDisplay(cp: Int): Boolean =
        Character.isISOControl(cp) || cp in 0xd800..0xdfff || cp == 0x00ad || cp == 0x034f ||
            cp == 0x061c || cp == 0x180e || cp in 0x200b..0x200f ||
            cp in 0x2028..0x202e || cp in 0x2060..0x206f || cp == 0xfeff

    fun component(name: String): Boolean {
        if (name.isEmpty() || name == "." || name == ".." ||
            name.toByteArray(StandardCharsets.UTF_8).size > 255 || name.endsWith(".") || name.endsWith(" ")) return false
        if (name.any { it in "/\\:*?\"<>|" }) return false
        var i = 0
        while (i < name.length) {
            val cp = name.codePointAt(i)
            if (unsafeDisplay(cp)) return false
            i += Character.charCount(cp)
        }
        return true
    }

    fun relativePath(name: String): Boolean =
        name.toByteArray(StandardCharsets.UTF_8).size <= 1024 &&
            name.split('/').let { parts -> parts.size in 1..64 && parts.all(::component) }

    fun suggestedName(project: String): String {
        if (!component(project)) return "OpenCode-project.zip"
        val stem = StringBuilder()
        var bytes = 0
        var i = 0
        while (i < project.length) {
            val cp = project.codePointAt(i)
            val chars = String(Character.toChars(cp))
            val size = chars.toByteArray(StandardCharsets.UTF_8).size
            if (bytes + size > 200) break
            stem.append(chars)
            bytes += size
            i += Character.charCount(cp)
        }
        return "OpenCode-project-" + stem.toString().trimEnd(' ', '.') + ".zip"
    }

    fun pageCount(entries: Int): Int = if (entries <= 0) 0 else (entries + PAGE_SIZE - 1) / PAGE_SIZE

    data class Stamp(val device: Long, val inode: Long, val bytes: Long, val links: Long, val regular: Boolean) {
        fun safe(): Boolean = regular && links == 1L && bytes >= 0
        fun sameFile(other: Stamp): Boolean = device == other.device && inode == other.inode
    }
    interface ReadHandle : Closeable {
        fun stamp(): Stamp
        fun read(buffer: ByteArray, offset: Int, count: Int): Int
    }
    interface WriteHandle : Closeable {
        fun stamp(): Stamp
        fun write(buffer: ByteArray, offset: Int, count: Int)
        /** Flush the stream and synchronously check the local FD. close() is separate and checked. */
        fun flushAndSync()
    }
    interface Destination {
        fun openRead(): ReadHandle
        /** Existing document in read/write mode WITHOUT truncation or append. */
        fun openRwNoTruncate(): WriteHandle
    }
    enum class Outcome {
        VERIFIED,
        // The system picker may have created an empty document, even though no ZIP bytes were written.
        NOT_WRITTEN,
        STALE,
        // At least the attempt reached write. A complete, partial or unverified file may remain.
        UNVERIFIED,
    }
    private class Stale : IOException()

    private fun requireIo(ok: Boolean) {
        if (!ok) throw IOException("ZIP destination verification failed")
    }

    fun save(packet: ByteArray, start: Int, length: Int, destination: Destination, canSave: () -> Boolean): Outcome {
        if (length !in 1..MAX_ARCHIVE || start < 0 || start > packet.size - length) return Outcome.NOT_WRITTEN
        var started = false
        try {
            if (!canSave()) throw Stale()
            // Read-zero preflight, including a checked close. If read permission
            // or trustworthy local metadata is unavailable, do NOT open a writer.
            val initial = destination.openRead().use { reader ->
                val before = reader.stamp()
                requireIo(before.safe() && before.bytes == 0L)
                val one = ByteArray(1)
                requireIo(reader.read(one, 0, 1) == -1)
                requireIo(reader.stamp() == before)
                before
            }
            if (!canSave()) throw Stale()
            val written = destination.openRwNoTruncate().use { writer ->
                val before = writer.stamp()
                // Recheck the actual opened handle, not merely provider metadata;
                // rw must never truncate an existing nonempty file.
                requireIo(before.safe() && before.bytes == 0L && before.sameFile(initial))
                if (!canSave()) throw Stale()
                started = true
                writer.write(packet, start, length)
                writer.flushAndSync()
                val after = writer.stamp()
                requireIo(after.safe() && after.sameFile(before) && after.bytes == length.toLong())
                after
            } // checked close. A close error is not successful, even after sync.
            // Verify exactly the written immutable bytes, bounded to length + 1,
            // through a newly opened handle on the same local file.
            destination.openRead().use { reader ->
                val before = reader.stamp()
                requireIo(before.safe() && before.sameFile(written) && before.bytes == length.toLong())
                val buffer = ByteArray(CHUNK)
                var compared = 0
                while (compared < length) {
                    val request = minOf(buffer.size, length - compared)
                    val n = reader.read(buffer, 0, request)
                    requireIo(n in 1..request)
                    for (i in 0 until n) requireIo(buffer[i] == packet[start + compared + i])
                    compared += n
                }
                requireIo(reader.read(buffer, 0, 1) == -1)
                requireIo(reader.stamp() == before)
            } // checked readback close
            return Outcome.VERIFIED
        } catch (_: Stale) {
            return if (started) Outcome.UNVERIFIED else Outcome.STALE
        } catch (_: Exception) {
            // No provider exception, URI, source name, token or contents are logged.
            return if (started) Outcome.UNVERIFIED else Outcome.NOT_WRITTEN
        }
    }
}
