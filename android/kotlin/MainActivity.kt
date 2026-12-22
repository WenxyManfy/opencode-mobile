package dev.ocmobile.app.preview

import android.os.Bundle
import android.system.Os
import dev.rune.RuneActivity

class MainActivity : RuneActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // These are private OS paths, never supplied by a launch intent.
        Os.setenv("OCM_HOME", filesDir.absolutePath, true)
        Os.setenv("OCM_NATIVE", applicationInfo.nativeLibraryDir, true)
        Os.setenv("OCM_CACHE", codeCacheDir.absolutePath, true)
        super.onCreate(savedInstanceState)
    }
}
