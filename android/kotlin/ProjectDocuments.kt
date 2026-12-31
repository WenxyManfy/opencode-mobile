package dev.ocmobile.app.preview

import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants.*
import android.system.StructStat
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException
import java.nio.file.Files
import java.nio.file.Paths

// Android's Files app can copy projects in and out even when the Desktop service is stopped.
// Keep projects/... URIs stable. Older Desktop versions created a separate Documents folder.
// Only that child of desktop is exposed, never the Desktop profile itself.
class ProjectDocuments : DocumentsProvider() {
    private val root = "projects"
    private val legacy = "legacy"
    private val legacyNames = listOf("desktop", "Documents")
    private val legacyTitle = "OpenCode · Documents"
    private val authority get() = requireContext().packageName + ".projects"
    private val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME,
        Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED)

    override fun onCreate(): Boolean {
        System.loadLibrary("project_documents")
        return true
    }

    // An atomic same-directory rename which never replaces an existing project entry.
    private external fun renameEntry(parent: Int, from: ByteArray, to: ByteArray): Boolean

    private fun missing(): Nothing = throw FileNotFoundException("Project document unavailable")
    private fun valid(name: String) = name.isNotEmpty() && name != "." && name != ".." &&
        '/' !in name && '\u0000' !in name && name.toByteArray().let { it.size <= 255 && it.decodeToString() == name }

    // Generated collision names must obey the same filesystem byte limit as
    // the requested name. Truncate only the stem and only at a Unicode code
    // point boundary; keep the extension (if any) and the entire suffix.
    private fun uniqueName(displayName: String, directory: Boolean, attempt: Int): String? {
        if (!valid(displayName) || attempt !in 0..999) return null
        if (attempt == 0) return displayName
        val dot = if (directory) -1 else displayName.lastIndexOf('.')
        val split = if (dot > 0) dot else displayName.length
        val extension = displayName.substring(split)
        val suffix = " ($attempt)"
        val budget = 255 - extension.toByteArray(Charsets.UTF_8).size - suffix.toByteArray(Charsets.UTF_8).size
        var end = 0
        var bytes = 0
        while (end < split) {
            val codePoint = displayName.codePointAt(end)
            val width = when {
                codePoint <= 0x7f -> 1
                codePoint <= 0x7ff -> 2
                codePoint <= 0xffff -> 3
                else -> 4
            }
            if (bytes + width > budget) break
            bytes += width
            end += Character.charCount(codePoint)
        }
        // Never discard the entire stem or silently shorten an extension. A
        // collision at this limit is a clear failure rather than a replacement.
        if (end == 0) return null
        return (displayName.substring(0, end) + suffix + extension).takeIf(::valid)
    }

    private fun isRoot(id: String) = id == root || id == legacy
    private fun protectedFolder(id: String) = isRoot(id) || id == "$root/Workspace"

    private fun parts(id: String): List<String> {
        if (id.length > 4096) missing()
        val parts = id.split('/')
        if (!parts.all(::valid)) missing()
        return when (parts.first()) {
            root -> parts
            legacy -> legacyNames + parts.drop(1)
            else -> missing()
        }
    }

    private fun regular(stat: StructStat) = S_ISREG(stat.st_mode) && stat.st_nlink == 1L

    private fun open(path: String, flags: Int, directory: Boolean): ParcelFileDescriptor {
        val fd = Os.open(path, flags or O_NOFOLLOW or O_CLOEXEC or O_NONBLOCK, S_IRUSR or S_IWUSR)
        try {
            val stat = Os.fstat(fd)
            if (directory) {
                if (!S_ISDIR(stat.st_mode)) missing()
            } else if (!regular(stat)) missing()
            return ParcelFileDescriptor.dup(fd)
        } finally { Os.close(fd) }
    }

    // Hold each parent open while resolving its child. A concurrent shell rename must not
    // make a validated path follow a symlink. Os.openat isn't part of the Android Java API.
    private fun <T> directory(names: List<String>, block: (File, Int) -> T): T {
        var held: ParcelFileDescriptor? = null
        try {
            var dir = requireContext().filesDir
            File(dir, root).mkdir()
            for (name in names) {
                val next = open(File(dir, name).path, O_RDONLY, true)
                held?.close()
                held = next
                dir = File("/proc/self/fd/${next.fd}")
            }
            return block(dir, held?.fd ?: -1)
        } catch (_: ErrnoException) {
            missing()
        } finally { held?.close() }
    }

    private fun <T> document(id: String, block: (File) -> T): T {
        val names = parts(id)
        return directory(names.dropLast(1)) { parent, _ -> block(File(parent, names.last())) }
    }

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: arrayOf(Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID,
            Root.COLUMN_TITLE, Root.COLUMN_ICON, Root.COLUMN_FLAGS, Root.COLUMN_MIME_TYPES, Root.COLUMN_AVAILABLE_BYTES))
        fun addRoot(id: String, title: String) = cursor.newRow().apply {
            add(Root.COLUMN_ROOT_ID, id)
            add(Root.COLUMN_DOCUMENT_ID, id)
            add(Root.COLUMN_TITLE, title)
            add(Root.COLUMN_ICON, requireContext().applicationInfo.icon)
            add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY or Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_IS_CHILD)
            add(Root.COLUMN_MIME_TYPES, "*/*")
            add(Root.COLUMN_AVAILABLE_BYTES, requireContext().filesDir.usableSpace)
        }
        addRoot(root, "OpenCode")
        try {
            directory(legacyNames) { _, _ -> addRoot(legacy, legacyTitle) }
        } catch (_: FileNotFoundException) {
            // No old projects on a fresh installation. Don't create the old directory.
        }
        return cursor
    }

    private fun emptyDirectory(file: File) = open(file.path, O_RDONLY, true).use { fd ->
        Files.newDirectoryStream(Paths.get("/proc/self/fd/${fd.fd}")).use { !it.iterator().hasNext() }
    }

    private fun include(cursor: MatrixCursor, id: String, file: File) {
        val stat = Os.lstat(file.path)
        val dir = S_ISDIR(stat.st_mode)
        if (!dir && (protectedFolder(id) || !regular(stat))) missing()
        val type = if (dir) Document.MIME_TYPE_DIR else
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
        val flags = when {
            isRoot(id) -> Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_DIR_BLOCKS_OPEN_DOCUMENT_TREE
            dir && protectedFolder(id) -> Document.FLAG_DIR_SUPPORTS_CREATE
            dir -> Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_SUPPORTS_RENAME or
                (if (emptyDirectory(file)) Document.FLAG_SUPPORTS_DELETE else 0)
            else -> Document.FLAG_SUPPORTS_WRITE or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
        }
        cursor.newRow().apply {
            add(Document.COLUMN_DOCUMENT_ID, id)
            add(Document.COLUMN_DISPLAY_NAME, when (id) { root -> "OpenCode"; legacy -> legacyTitle; else -> file.name })
            add(Document.COLUMN_MIME_TYPE, type)
            add(Document.COLUMN_FLAGS, flags)
            add(Document.COLUMN_SIZE, if (dir) null else stat.st_size)
            add(Document.COLUMN_LAST_MODIFIED, stat.st_mtime * 1000L)
        }
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor =
        MatrixCursor(projection ?: columns).apply { document(documentId) { include(this, documentId, it) } }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
        val cursor = MatrixCursor(projection ?: columns)
        directory(parts(parentDocumentId)) { dir, _ ->
            // The system picker can be the first client after installation, before Bun starts.
            // Use the same pinned parent as enumeration. Never replace an existing entry.
            if (parentDocumentId == root) File(dir, "Workspace").mkdir()
            for (file in dir.listFiles() ?: missing()) {
                if (!valid(file.name)) continue
                try { include(cursor, "$parentDocumentId/${file.name}", file) }
                catch (_: ErrnoException) { continue } // Removed while enumerating.
                catch (_: FileNotFoundException) { continue } // Links and special files.
            }
        }
        cursor.setNotificationUri(requireContext().contentResolver,
            DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId))
        return cursor
    }

    override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
        if (!documentId.startsWith("$parentDocumentId/")) return false
        return try {
            parts(parentDocumentId)
            document(documentId) { val stat = Os.lstat(it.path); S_ISDIR(stat.st_mode) || regular(stat) }
        } catch (_: FileNotFoundException) { false }
    }

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        signal?.throwIfCanceled()
        if (protectedFolder(documentId)) missing()
        val flags = when (mode) {
            "r" -> O_RDONLY
            "w", "wt" -> O_WRONLY
            "wa" -> O_WRONLY or O_APPEND
            "rw", "rwt" -> O_RDWR
            else -> missing()
        }
        return document(documentId) { file ->
            if (!regular(Os.lstat(file.path))) missing()
            val fd = open(file.path, flags, false)
            // Truncate only after fstat has confirmed a regular file with a single link.
            if (mode == "w" || mode.endsWith('t')) {
                try { Os.ftruncate(fd.fileDescriptor, 0) }
                catch (e: ErrnoException) { fd.close(); throw e }
            }
            fd
        }
    }

    private fun changed(parent: String) = requireContext().contentResolver.notifyChange(
        DocumentsContract.buildChildDocumentsUri(authority, parent), null)

    override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
        if (!valid(displayName)) missing()
        val dir = mimeType == Document.MIME_TYPE_DIR
        return directory(parts(parentDocumentId)) { parent, _ ->
            for (i in 0..999) {
                val name = uniqueName(displayName, dir, i)
                    ?: throw FileNotFoundException("Cannot create a unique project document name within 255 UTF-8 bytes")
                val id = "$parentDocumentId/$name"
                if (id.length > 4096) missing()
                if (!dir && protectedFolder(id)) continue
                val path = File(parent, name).path
                try {
                    if (dir) Os.mkdir(path, S_IRUSR or S_IWUSR or S_IXUSR)
                    else open(path, O_CREAT or O_EXCL or O_WRONLY, false).close()
                } catch (e: ErrnoException) {
                    if (e.errno == EEXIST) continue
                    throw e
                }
                changed(parentDocumentId)
                return@directory id
            }
            missing()
        }
    }

    override fun renameDocument(documentId: String, displayName: String): String? {
        val names = parts(documentId)
        val parent = documentId.substringBeforeLast('/')
        val next = "$parent/$displayName"
        if (protectedFolder(documentId) || protectedFolder(next) || !valid(displayName) || next.length > 4096) missing()
        directory(names.dropLast(1)) { dir, fd ->
            val stat = Os.lstat(File(dir, names.last()).path)
            if (!regular(stat) && !S_ISDIR(stat.st_mode)) missing()
            if (next != documentId && !renameEntry(fd, names.last().toByteArray(), displayName.toByteArray())) missing()
        }
        if (next == documentId) return null
        changed(parent)
        return next
    }

    override fun deleteDocument(documentId: String) {
        if (protectedFolder(documentId)) missing()
        document(documentId) {
            val stat = Os.lstat(it.path)
            if (!regular(stat) && !S_ISDIR(stat.st_mode)) missing()
            // remove(3) fails for nonempty directories. Never recurse through project contents.
            Os.remove(it.path)
        }
        changed(documentId.substringBeforeLast('/'))
    }
}
