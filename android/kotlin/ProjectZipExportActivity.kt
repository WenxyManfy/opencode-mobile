package dev.ocmobile.app.preview

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.system.Os
import android.system.OsConstants
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.FileDescriptor
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Private, one-shot local source ZIP preview. The intent carries only a short
 * capability token, never the archive/manifest or a project path. Nothing is
 * written until the human reviews the immutable packet, confirms, picks a new
 * local document, and the same generation is checked before the first byte.
 */
class ProjectZipExportActivity : Activity() {
    private external fun takeProjectZip(token: String): ByteArray?
    private external fun canSaveProjectZip(token: String): Boolean
    private external fun releaseProjectZip(token: String)

    private enum class Phase { INERT, PREVIEW, CHOOSING, WRITING, DONE }
    private data class Entry(val path: String, val size: Int?, val reason: String?)
    private data class Preview(val project: String, val packet: ByteArray, val bounds: ProjectZipIO.Bounds,
        val included: Int, val excluded: Int, val entries: List<Entry>)

    private var phase = Phase.INERT
    private var token = ""
    @Volatile private var ownsPacket = false
    private var preview: Preview? = null
    private var page = 0
    private val alive = AtomicBoolean(true)
    private val working = AtomicBoolean(false)
    private lateinit var consent: CheckBox
    private lateinit var filename: EditText
    private var requestedName: String? = null
    private lateinit var save: Button
    private lateinit var close: Button
    private lateinit var previous: Button
    private lateinit var next: Button
    private lateinit var pageLabel: TextView
    private lateinit var inventory: LinearLayout
    private lateinit var scroll: ScrollView
    private lateinit var status: TextView

    private fun words(ru: String, en: String): String =
        if (resources.configuration.locales[0].language == "ru") ru else en
    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + .5f).toInt()
    private fun live(): Boolean = alive.get() && ownsPacket &&
        runCatching { canSaveProjectZip(token) }.getOrDefault(false)
    private fun release() {
        // Idempotent exact token release; never release another Activity's packet.
        if (ownsPacket) {
            runCatching { releaseProjectZip(token) }
        }
        ownsPacket = false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setDecorFitsSystemWindows(false)
        token = intent.getStringExtra(TOKEN_EXTRA) ?: ""
        // No archive, URI or pending action survives process/Activity recreation.
        // A duplicate Intent cannot claim an already consumed token.
        if (savedInstanceState != null || !Regex("[0-9a-f]{32}").matches(token)) { finish(); return }
        val payload = runCatching {
            System.loadLibrary("opencode_mobile")
            takeProjectZip(token)
        }.getOrNull()
        if (payload == null) { unavailable(); return }
        ownsPacket = true
        val packet = runCatching { parse(payload) }.getOrNull()
        if (packet == null || !live()) { release(); unavailable(); return }
        preview = packet
        phase = Phase.PREVIEW
        showPreview(packet)
    }

    private fun unavailable() {
        Toast.makeText(this, words("Предпросмотр ZIP устарел или недоступен. Подготовьте его заново.",
            "ZIP preview expired or is unavailable. Prepare it again."), Toast.LENGTH_LONG).show()
        finish()
    }

    private fun parse(payload: ByteArray): Preview {
        val bounds = ProjectZipIO.bounds(payload) ?: throw IOException("Invalid ZIP packet")
        val json = JSONObject(String(payload, bounds.manifestStart, bounds.manifestLength, StandardCharsets.UTF_8))
        require(json.length() == 5 && json.getInt("version") == 1)
        val project = json.getString("project")
        require(ProjectZipIO.component(project) && json.getLong("archiveBytes") == bounds.archiveLength.toLong())
        val included = json.getJSONArray("included")
        val excluded = json.getJSONArray("excluded")
        require(included.length() in 1..1000 && excluded.length() in 0..4096 &&
            included.length() + excluded.length() <= 4096)
        val rows = ArrayList<Entry>(included.length() + excluded.length())
        val seen = HashSet<String>()
        var total = 0L
        for (i in 0 until included.length()) {
            val item = included.getJSONObject(i)
            val path = item.getString("path")
            val size = item.getLong("bytes")
            require(item.length() == 2 && ProjectZipIO.relativePath(path) && seen.add(path) &&
                size in 0L..ProjectZipIO.MAX_ARCHIVE.toLong())
            total += size
            require(total <= bounds.archiveLength)
            rows.add(Entry(path, size.toInt(), null))
        }
        for (i in 0 until excluded.length()) {
            val item = excluded.getJSONObject(i)
            val path = item.getString("path")
            val reason = item.getString("reason")
            require(item.length() == 2 && ProjectZipIO.relativePath(path) && reason in REASONS)
            rows.add(Entry(path, null, reason))
        }
        return Preview(project, payload, bounds, included.length(), excluded.length(), rows)
    }

    private fun text(body: String, size: Float = 15f): TextView =
        TextView(this).apply { text = body; textSize = size; setPadding(0, dp(4), 0, dp(4)); isSaveEnabled = false }
    private fun button(label: String, click: () -> Unit): Button =
        Button(this).apply { text = label; isAllCaps = false; isSaveEnabled = false; setOnClickListener { click() } }

    private fun showPreview(packet: Preview) {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(12))
            isFocusableInTouchMode = true
            isSaveEnabled = false
        }
        root.addView(text(words("Исходный ZIP проекта", "Project source ZIP"), 22f))
        root.addView(text(packet.project, 18f).apply { textDirection = View.TEXT_DIRECTION_LTR })
        root.addView(text(words(
            "В архиве: ${packet.included}. Исключено: ${packet.excluded}. Размер: ${packet.bounds.archiveLength} байт.",
            "Included: ${packet.included}. Excluded: ${packet.excluded}. Size: ${packet.bounds.archiveLength} bytes."
        )))
        root.addView(text(words(
            "Это снимок исходных файлов, не полный и не атомарный бэкап. Известные скрытые файлы, ключи, настройки и ссылки исключены. Исходный код тоже может содержать секреты. Исключённая папка означает всё поддерево, которое не читалось. Просмотрите все страницы.",
            "Source snapshot only, not a full or atomic backup. Known hidden files, keys, settings and links are excluded. Source content can still contain secrets. An excluded folder represents its unscanned subtree. Review all pages."
        ), 14f))
        pageLabel = text("")
        root.addView(pageLabel)
        val paging = LinearLayout(this)
        previous = button(words("Назад", "Previous")) { if (page > 0) { page--; renderPage() } }
        next = button(words("Далее", "Next")) {
            if (page + 1 < ProjectZipIO.pageCount(preview?.entries?.size ?: 0)) { page++; renderPage() }
        }
        paging.addView(previous, LinearLayout.LayoutParams(0, -2, 1f))
        paging.addView(next, LinearLayout.LayoutParams(0, -2, 1f))
        root.addView(paging)
        inventory = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; isSaveEnabled = false }
        // One scroll surface keeps the manifest reachable even in landscape or
        // on a short phone when warning/confirmation rows consume more space.
        root.addView(inventory)
        consent = CheckBox(this).apply {
            text = words("Я просмотрел список и понимаю риск секретов в исходниках.",
                "I reviewed the manifest and understand source can contain secrets.")
            isSaveEnabled = false
            setOnCheckedChangeListener { _, _ -> updateActions() }
        }
        root.addView(consent)
        root.addView(text(words("Имя нового ZIP-файла", "New ZIP file name"), 14f))
        filename = EditText(this).apply {
            setSingleLine(true); isSaveEnabled = false; textDirection = View.TEXT_DIRECTION_LTR
            setText(ProjectZipIO.suggestedName(packet.project))
        }
        root.addView(filename)
        status = text(words("Выберите локальную папку Documents или подпапку Download, не папку самого OpenCode. После проверки будет создан новый ZIP. Ошибка может оставить пустой или неполный файл. Приложение не удаляет такие файлы автоматически.",
            "Choose local Documents or a Download subfolder, not an OpenCode project folder. A new ZIP is created only after checks. A failure may leave an empty or partial file. No file is deleted automatically."), 14f)
        root.addView(status)
        val actions = LinearLayout(this)
        save = button(words("Выбрать папку и сохранить", "Choose folder and save")) { choose() }
        close = button(words("Закрыть", "Close")) { leavePreview() }
        actions.addView(close, LinearLayout.LayoutParams(0, -2, 1f))
        actions.addView(save, LinearLayout.LayoutParams(0, -2, 1f))
        root.addView(actions)
        scroll = ScrollView(this).apply {
            isSaveEnabled = false; isFillViewport = true; addView(root)
            // Target SDK 36 draws edge-to-edge. Keep all filename, preview and
            // confirmation controls reachable when bars/cutout/IME are present.
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
                )
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        }
        setContentView(scroll)
        root.requestFocus()
        scroll.requestApplyInsets()
        renderPage()
    }

    private fun excludedReason(reason: String?): String = when (reason) {
        "hidden" -> words("Скрытый путь", "Hidden path")
        "credentialOrConfig" -> words("Возможные ключи или настройки", "Known credential/config path")
        "generated" -> words("Сборка или кэш", "Generated/cache path")
        "unsupportedType" -> words("Тип не входит в исходный архив", "Unsupported source type")
        "link" -> words("Ссылка", "Link")
        "unsafeName" -> words("Небезопасное имя", "Unsafe name")
        "emptyDirectory" -> words("Пустая папка", "Empty folder")
        else -> words("Исключено", "Excluded")
    }

    private fun renderPage() {
        val packet = preview ?: return
        val pages = ProjectZipIO.pageCount(packet.entries.size)
        val start = page * ProjectZipIO.PAGE_SIZE
        val end = minOf(start + ProjectZipIO.PAGE_SIZE, packet.entries.size)
        pageLabel.text = words("Страница ${page + 1}/$pages, элементы ${start + 1}–$end",
            "Page ${page + 1}/$pages, items ${start + 1}–$end")
        inventory.removeAllViews()
        for (i in start until end) {
            val entry = packet.entries[i]
            val label = if (entry.size != null) words("Включено · ${entry.size} Б", "Included · ${entry.size} B")
                else words("Исключено · ", "Excluded · ") + excludedReason(entry.reason)
            inventory.addView(text(label, 12f))
            // Exact path as plain text; never HTML, URL, truncated or bidi formatting.
            inventory.addView(text(entry.path).apply { textDirection = View.TEXT_DIRECTION_LTR })
        }
        scroll.post { scroll.scrollTo(0, 0) }
        updateActions()
    }

    private fun updateActions() {
        val packet = preview
        val canReview = phase == Phase.PREVIEW && packet != null
        previous.isEnabled = canReview && page > 0
        next.isEnabled = canReview && page + 1 < ProjectZipIO.pageCount(packet?.entries?.size ?: 0)
        consent.isEnabled = canReview
        filename.isEnabled = canReview
        save.isEnabled = canReview && consent.isChecked && live()
        close.isEnabled = phase != Phase.WRITING
    }

    private fun choose() {
        val packet = preview ?: return
        if (phase != Phase.PREVIEW || !consent.isChecked || !live()) { stale(); return }
        val name = filename.text.toString()
        if (!ProjectZipIO.zipName(name)) {
            status.text = words("Введите допустимое имя нового файла с расширением .zip.", "Enter a valid new file name ending in .zip.")
            return
        }
        // Selecting a folder never causes our app to create a placeholder in
        // an untrusted provider. Validate the tree BEFORE createDocument.
        requestedName = name
        val pick = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            putExtra(Intent.EXTRA_LOCAL_ONLY, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        }
        phase = Phase.CHOOSING
        updateActions()
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(pick, CREATE_ZIP)
        } catch (_: RuntimeException) {
            phase = Phase.PREVIEW
            status.text = words("Не удалось открыть локальный выбор файла. ZIP не записан.",
                "Could not open the local file picker. No ZIP was written.")
            updateActions()
        }
    }

    private fun trustedAuthority(uri: Uri): Boolean {
        val authority = uri.authority ?: return false
        if (uri.scheme != "content" || authority != ProjectZipIO.AUTHORITY) return false
        return runCatching {
            val info = packageManager.resolveContentProvider(authority, 0) ?: return false
            val flags = info.applicationInfo.flags
            val trusted = flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
            ProjectZipIO.localAuthority(uri.scheme, authority, trusted, info.packageName)
        }.getOrDefault(false)
    }

    private fun localTree(uri: Uri): Boolean = runCatching {
        trustedAuthority(uri) && DocumentsContract.isTreeUri(uri) &&
            ProjectZipIO.publicRelative(DocumentsContract.getTreeDocumentId(uri)) != null
    }.getOrDefault(false)

    /** Canonical shared-storage location, with no symlink/alias to app-private data. */
    @Suppress("DEPRECATION")
    private fun publicPath(relative: String): String {
        if (ProjectZipIO.publicRelative("primary:$relative") != relative)
            throw IOException("Untrusted public path")
        val root = Environment.getExternalStorageDirectory().canonicalFile
        val privateRoot = File(applicationInfo.dataDir).canonicalFile
        if (root == privateRoot || root.path.startsWith(privateRoot.path + File.separator) ||
            privateRoot.path.startsWith(root.path + File.separator))
            throw IOException("Public storage overlaps app-private storage")
        val lexical = File(root, relative)
        val resolved = lexical.canonicalFile
        if (resolved.path != lexical.path || !resolved.path.startsWith(root.path + File.separator))
            throw IOException("Ambiguous public path")
        return resolved.path
    }

    private data class Parent(val uri: Uri, val id: String, val path: String)
    private fun checkedParent(tree: Uri): Parent {
        if (!localTree(tree)) throw IOException("Untrusted local folder")
        val id = DocumentsContract.getTreeDocumentId(tree)
        val relative = ProjectZipIO.publicRelative(id) ?: throw IOException("Untrusted tree ID")
        val path = publicPath(relative) // check public/canonical confinement before creating anything
        val parent = DocumentsContract.buildDocumentUriUsingTree(tree, id)
        if (!trustedAuthority(parent) || !DocumentsContract.isDocumentUri(this, parent))
            throw IOException("Invalid local folder")
        val columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_FLAGS)
        contentResolver.query(parent, columns, null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst() || cursor.getString(0) != id ||
                cursor.getString(1) != DocumentsContract.Document.MIME_TYPE_DIR ||
                cursor.getInt(2) and DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE == 0 ||
                cursor.moveToNext()) throw IOException("Folder does not safely support new documents")
        } ?: throw IOException("Could not verify local folder")
        return Parent(parent, id, path)
    }

    private data class Child(val destination: LocalDestination, val name: String)
    private fun createFresh(parent: Parent, name: String): Child {
        val relativeParent = ProjectZipIO.publicRelative(parent.id) ?: throw IOException("Untrusted tree ID")
        if (!ProjectZipIO.zipName(name) || publicPath(relativeParent) != parent.path || !live())
            throw IOException("Stale ZIP preview or ambiguous folder")
        // The only create call: after directory, location and generation checks.
        val child = DocumentsContract.createDocument(contentResolver, parent.uri, "application/zip", name)
            ?: throw IOException("No new local document")
        if (!trustedAuthority(child) || !DocumentsContract.isDocumentUri(this, child) ||
            !DocumentsContract.isChildDocument(contentResolver, parent.uri, child))
            throw IOException("Unverified new local document")
        val id = DocumentsContract.getDocumentId(child)
        if (id == parent.id) throw IOException("Expected a distinct new child document")
        val displayName = contentResolver.query(child,
            arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) throw IOException("No local file name")
            val display = cursor.getString(0) ?: throw IOException("No local file name")
            if (cursor.moveToNext()) throw IOException("Ambiguous local file name")
            display
        } ?: throw IOException("Could not verify new file name")
        val relative = ProjectZipIO.childRelative(parent.id, id, displayName)
            ?: throw IOException("Unverified local child path")
        return Child(LocalDestination(contentResolver, child, publicPath(relative)), displayName)
    }

    @Deprecated("Android SAF Activity result")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        // Stale, canceled, duplicate or recreated Activity results cannot write.
        if (requestCode != CREATE_ZIP || phase != Phase.CHOOSING || !alive.get()) return
        val packet = preview ?: return
        val name = requestedName ?: return
        requestedName = null
        if (resultCode != RESULT_OK) {
            phase = Phase.PREVIEW
            status.text = words("Отменено. ZIP не записан.", "Canceled. No ZIP was written.")
            updateActions()
            return
        }
        if (!live()) { stale(); return }
        val uri = data?.data
        val clip = data?.clipData
        if (uri == null || (clip != null && (clip.itemCount != 1 || clip.getItemAt(0).uri != uri))
            || !localTree(uri)) {
            phase = Phase.PREVIEW
            consent.isChecked = false
            status.text = words("Выберите локальную папку Documents или Download. ZIP не создан и не записан.",
                "Choose a trusted local Documents or Download folder. No ZIP was created or written.")
            updateActions()
            return
        }
        // Exactly this user-selected local tree is checked before creating one
        // new child. No fallback, persisted grant, share or automatic retry.
        phase = Phase.WRITING
        working.set(true)
        status.text = words("Проверяю папку, создаю и проверяю ZIP… Не закрывайте приложение.", "Checking the folder, creating and verifying ZIP… Keep the app open.")
        updateActions()
        try {
            Thread({
                var savedName: String? = null
                val result = try {
                    if (!live()) ProjectZipIO.Outcome.STALE else {
                        val parent = checkedParent(uri)
                        if (!live()) ProjectZipIO.Outcome.STALE else {
                            val child = createFresh(parent, name)
                            savedName = child.name
                            ProjectZipIO.save(packet.packet, packet.bounds.archiveStart, packet.bounds.archiveLength,
                                child.destination) { live() }
                        }
                    }
                } catch (_: Throwable) {
                    // Never delete a possible provider-created child. A failed
                    // creation or verification may leave an empty/partial file.
                    ProjectZipIO.Outcome.UNVERIFIED
                } finally {
                    working.set(false)
                }
                if (!alive.get()) {
                    release()
                } else {
                    runOnUiThread {
                        if (!alive.get()) { release() } else finishSave(result, savedName)
                    }
                }
            }, "local-project-zip").start()
        } catch (_: RuntimeException) {
            working.set(false)
            finishSave(ProjectZipIO.Outcome.NOT_WRITTEN)
        }
    }

    private fun stale() {
        phase = Phase.DONE
        preview = null
        release()
        status.text = words("Предпросмотр устарел. ZIP не записан; выбранный файл мог остаться пустым.",
            "Preview expired. No ZIP was written; the selected document may be empty.")
        updateActions()
    }

    private fun finishSave(result: ProjectZipIO.Outcome, savedName: String? = null) {
        if (phase != Phase.WRITING) return
        when (result) {
            ProjectZipIO.Outcome.VERIFIED -> {
                phase = Phase.DONE
                preview = null
                release()
                status.text = words("ZIP записан, закрыт и побайтно проверен. Это архив исходников, не полный бэкап.",
                    "ZIP written, closed and verified byte for byte. Source archive, not a full backup.") +
                    (savedName?.let { "\n$it" } ?: "")
            }
            ProjectZipIO.Outcome.STALE -> { stale(); return }
            ProjectZipIO.Outcome.NOT_WRITTEN -> {
                phase = Phase.PREVIEW
                consent.isChecked = false
                status.text = words("ZIP не записан: не удалось подтвердить новый пустой локальный файл. Проверьте возможный пустой файл вручную.",
                    "No ZIP bytes written: could not verify a new empty local file. Check for an empty document manually.")
            }
            ProjectZipIO.Outcome.UNVERIFIED -> {
                phase = Phase.PREVIEW
                consent.isChecked = false
                status.text = words("Запись или проверка ZIP не удалась. Может остаться неполный или непроверенный файл. Проверьте его вручную; ничего не удалено.",
                    "ZIP write or verification failed. A partial or unverified file may remain. Check it manually; nothing was deleted.")
            }
        }
        updateActions()
    }

    private fun leavePreview() {
        if (phase == Phase.WRITING || working.get()) {
            Toast.makeText(this, words("Дождитесь проверки ZIP.", "Wait for ZIP verification."), Toast.LENGTH_SHORT).show()
            return
        }
        // Revoke and wake the exact originating picker before the Android
        // Activity transition. onDestroy may be delayed; it is only a fallback.
        phase = Phase.DONE
        alive.set(false)
        preview = null
        release()
        finish()
    }

    @Deprecated("Back handled without canceling an in-progress write")
    override fun onBackPressed() { leavePreview() }

    override fun onDestroy() {
        alive.set(false)
        preview = null
        // If the confirmed write already started, finish its sync/readback; the
        // worker releases the one-shot lease. No stale callback starts new I/O.
        if (!working.get()) release()
        super.onDestroy()
    }

    private class LocalDestination(private val resolver: ContentResolver, private val uri: Uri,
        private val expectedPath: String) : ProjectZipIO.Destination {
        private fun stamp(fd: FileDescriptor): ProjectZipIO.Stamp {
            val s = Os.fstat(fd)
            return ProjectZipIO.Stamp(s.st_dev, s.st_ino, s.st_size, s.st_nlink, OsConstants.S_ISREG(s.st_mode))
        }
        private fun open(mode: String): ParcelFileDescriptor {
            val pfd = resolver.openFileDescriptor(uri, mode) ?: throw IOException("No local descriptor")
            try {
                // Refuse ambiguous FUSE/provider aliases and symlinked paths
                // instead of ever writing through an unexpected descriptor.
                val link = File(Os.readlink("/proc/self/fd/${pfd.fd}"))
                if (!link.isAbsolute || link.canonicalPath != expectedPath)
                    throw IOException("Descriptor is not the selected public file")
                if (Os.lseek(pfd.fileDescriptor, 0L, OsConstants.SEEK_SET) != 0L)
                    throw IOException("Non-seekable local file")
                return pfd
            } catch (e: Exception) {
                try { pfd.close() } catch (close: Exception) { e.addSuppressed(close) }
                throw e
            }
        }
        override fun openRead(): ProjectZipIO.ReadHandle {
            val pfd = open("r")
            return try {
                val stream = ParcelFileDescriptor.AutoCloseInputStream(pfd)
                object : ProjectZipIO.ReadHandle {
                    override fun stamp() = this@LocalDestination.stamp(stream.fd)
                    override fun read(buffer: ByteArray, offset: Int, count: Int) = stream.read(buffer, offset, count)
                    override fun close() = stream.close() // checked Closeable.use
                }
            } catch (e: Exception) {
                try { pfd.close() } catch (close: Exception) { e.addSuppressed(close) }
                throw e
            }
        }
        override fun openRwNoTruncate(): ProjectZipIO.WriteHandle {
            val pfd = open("rw") // not wt, w, rwt, or append
            return try {
                val stream = ParcelFileDescriptor.AutoCloseOutputStream(pfd)
                object : ProjectZipIO.WriteHandle {
                    override fun stamp() = this@LocalDestination.stamp(stream.fd)
                    override fun write(buffer: ByteArray, offset: Int, count: Int) = stream.write(buffer, offset, count)
                    override fun flushAndSync() { stream.flush(); stream.fd.sync() }
                    override fun close() = stream.close() // checked PFD close
                }
            } catch (e: Exception) {
                try { pfd.close() } catch (close: Exception) { e.addSuppressed(close) }
                throw e
            }
        }
    }

    companion object {
        const val TOKEN_EXTRA = "dev.ocmobile.project_zip_token"
        private const val CREATE_ZIP = 0x5a31
        private val REASONS = setOf("hidden", "credentialOrConfig", "generated", "unsupportedType", "link", "unsafeName", "emptyDirectory")
    }
}
