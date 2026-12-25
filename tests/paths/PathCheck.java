package dev.ocmobile.pathcheck;

import android.app.Instrumentation;
import android.os.Bundle;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;

// Run the Desktop policy under Android's normal application UID, not the adb shell UID.
public final class PathCheck extends Instrumentation {
    private static native int check();

    private static int directory(String name) {
        try {
            Os.close(Os.open(name, OsConstants.O_RDONLY | OsConstants.O_CLOEXEC, 0));
            return 0;
        } catch (ErrnoException e) { return e.errno; }
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            String home = getTargetContext().getFilesDir().getCanonicalPath();
            Os.setenv("HOME", home, true);
            report.putInt("open_root_errno", directory("/"));
            report.putInt("open_data_errno", directory("/data"));
            report.putInt("open_home_errno", directory(home));
            System.loadLibrary("paths");
            int code = check();
            report.putInt("stage", code);
            if (code == 0) report.putString("paths", "verified");
            finish(code == 0 ? -1 : 0, report);
        } catch (Throwable e) {
            report.putString("failure", e.getClass().getSimpleName());
            finish(0, report);
        }
    }
}
