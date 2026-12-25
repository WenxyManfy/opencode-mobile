package dev.ocmobile.app.preview

import android.system.Os
import android.system.OsConstants
import java.io.File
import java.util.UUID

// Android installs executable files under lib/<abi>/lib*.so. Keep only aliases here:
// the executable pages always come from PackageManager's read-only installation.
internal object Commands {
    private val aliases = mapOf(
        "git" to "libgit.so",
        "git-upload-pack" to "libgit.so",
        "git-upload-archive" to "libgit.so",
        "git-receive-pack" to "libgit.so",
        "git-remote-http" to "libgit_remote_http.so",
        "git-remote-https" to "libgit_remote_http.so",
        "rg" to "librg.so",
        "bun" to "libbun.so"
    )

    fun environment(parent: File, libraries: String): Map<String, String> {
        val bin = File(parent, "commands")
        bin.mkdir()
        check(OsConstants.S_ISDIR(Os.lstat(bin.path).st_mode))
        for ((name, library) in aliases) {
            val target = File(libraries, library)
            check(target.canExecute())
            val link = File(bin, name)
            if (runCatching { Os.readlink(link.path) }.getOrNull() == target.path) continue
            // The installation path changes on updates. Replace a stale link atomically.
            val temp = File(bin, ".${UUID.randomUUID()}")
            Os.symlink(target.path, temp.path)
            try { Os.rename(temp.path, link.path) } finally { temp.delete() }
        }
        val apex = File("/apex/com.android.conscrypt/cacerts")
        val certs = if (apex.list()?.isNotEmpty() == true) apex.path else "/system/etc/security/cacerts"
        return mapOf(
            "PATH" to "${bin.path}:/system/bin:/system/xbin",
            "GIT_EXEC_PATH" to bin.path,
            "GIT_TEMPLATE_DIR" to "",
            "GIT_SSL_CAPATH" to certs,
            "GIT_CONFIG_NOSYSTEM" to "1",
            "GIT_PAGER" to "cat"
        )
    }
}
