package dev.ocmobile.taskcheck;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.Instrumentation;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.system.Os;
import android.util.Base64;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

// Runs inside a disposable package containing the release DEX, Bun and Rust library.
// It never opens the installed preview or sends its private API handshake to the host.
public final class TaskFlow extends Instrumentation {
    private static final String PKG = "dev.ocmobile.taskcheck";
    private static final String MAIN = "dev.ocmobile.app.preview.";
    private Context app;
    private String fixture;
    private String stage = "boot";
    private volatile boolean paused;
    private final Bundle report = new Bundle();

    private static void check(boolean condition) {
        if (!condition) throw new IllegalStateException();
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        fixture = args.getString("fixture");
        start();
    }

    @Override public void callActivityOnPause(Activity activity) {
        super.callActivityOnPause(activity);
        if (activity.getClass().getName().equals(MAIN + "DesktopActivity")) paused = true;
    }

    @Override public void callActivityOnResume(Activity activity) {
        super.callActivityOnResume(activity);
        if (activity.getClass().getName().equals(MAIN + "DesktopActivity")) paused = false;
    }

    private String call(String path, String payload) throws Exception {
        boolean control = path.startsWith("fixture/");
        String endpoint = control ? fixture : Os.getenv("OPENCODE_SERVER_URL");
        check(endpoint.matches("http://127\\.0\\.0\\.1:[0-9]{4,5}"));
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint + (control ? "/" : "/api/") + path).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(120_000);
        try {
            if (!control) {
                String pair = "opencode:" + Os.getenv("OPENCODE_SERVER_PASSWORD");
                conn.setRequestProperty("Authorization", "Basic " + Base64.encodeToString(pair.getBytes(UTF_8), Base64.NO_WRAP));
            }
            if (payload != null) {
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (var out = conn.getOutputStream()) { out.write(payload.getBytes(UTF_8)); }
            }
            check(conn.getResponseCode() / 100 == 2);
            try (var in = conn.getInputStream()) { return new String(in.readAllBytes(), UTF_8); }
        } finally { conn.disconnect(); }
    }

    private void screen(boolean on) throws Exception {
        String key = on ? "KEYCODE_WAKEUP" : "KEYCODE_SLEEP";
        try (var in = new ParcelFileDescriptor.AutoCloseInputStream(getUiAutomation().executeShellCommand("input keyevent " + key))) {
            in.readAllBytes();
        }
        long end = SystemClock.elapsedRealtime() + 15_000;
        while (app.getSystemService(PowerManager.class).isInteractive() != on || (!on && !paused)) {
            check(SystemClock.elapsedRealtime() < end);
            SystemClock.sleep(150);
        }
        if (on) try (var in = new ParcelFileDescriptor.AutoCloseInputStream(getUiAutomation().executeShellCommand("wm dismiss-keyguard"))) {
            in.readAllBytes();
        }
    }

    private void checkPower(boolean expected) throws Exception {
        waitForIdleSync();
        check(paused && !app.getSystemService(PowerManager.class).isInteractive());
        try (var in = new ParcelFileDescriptor.AutoCloseInputStream(getUiAutomation().executeShellCommand("dumpsys power"))) {
            String power = new String(in.readAllBytes(), UTF_8);
            check(power.contains("Wake Locks: size="));
            boolean active = power.lines().anyMatch(line -> line.contains("PARTIAL_WAKE_LOCK") && line.contains("OpenCode:Agent"));
            check(expected == active);
        }
    }

    // Put a different conversation on screen first so an ignored notification
    // cannot pass visual review just by foregrounding the existing Activity.
    private void showOther(String id, String capture) throws Exception {
        app.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("ocmobile://session/" + id))
            .setClassName(PKG, MAIN + "DesktopActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        waitForIdleSync();
        SystemClock.sleep(18_000);
        call("fixture/" + capture, "{}");
    }

    private Notification awaitNotice(int id, String session, boolean present) {
        long end = SystemClock.elapsedRealtime() + 150_000;
        while (SystemClock.elapsedRealtime() < end) {
            Notification result = null;
            for (StatusBarNotification entry: app.getSystemService(NotificationManager.class).getActiveNotifications()) {
                if (entry.getId() != id || !java.util.Objects.equals(session, entry.getTag())) continue;
                result = entry.getNotification();
                check(!result.extras.toString().contains("task-note.txt"));
                check(!result.extras.toString().contains("Private fixture"));
                check(result.contentIntent != null && PKG.equals(result.contentIntent.getCreatorPackage()));
                check(result.visibility == Notification.VISIBILITY_PRIVATE);
            }
            if ((result != null) == present) return result;
            SystemClock.sleep(350);
        }
        throw new IllegalStateException();
    }

    private void open(Notification notification) throws Exception {
        PendingIntent tap = notification.contentIntent;
        check(tap.isImmutable());
        ActivityOptions options = ActivityOptions.makeBasic();
        if (Build.VERSION.SDK_INT >= 34) options.setPendingIntentBackgroundActivityStartMode(
            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
        tap.send(app, 0, null, null, null, null, options.toBundle());
        waitForIdleSync();
        // The native SurfaceView renders after Android's main queue is idle. Allow the
        // mobile workspace to fetch and draw the target before the host takes its PNG.
        SystemClock.sleep(18_000);
    }

    @Override public void onStart() {
        boolean asleep = false;
        try {
            app = getTargetContext();
            check(PKG.equals(app.getPackageName()) && Build.VERSION.SDK_INT >= 34);
            check("ranchu".equals(Build.HARDWARE) || "goldfish".equals(Build.HARDWARE));
            check(fixture.matches("http://127\\.0\\.0\\.1:[0-9]{4,5}"));
            Path home = app.getFilesDir().toPath();
            check(!Files.exists(home.resolve("sessions.sqlite")));
            Files.createDirectories(home.resolve("config"));
            Files.write(home.resolve("config/opencode.json"), call("fixture/config", null).getBytes(UTF_8));
            ActivityMonitor monitor = addMonitor(MAIN + "DesktopActivity", null, false);
            app.startActivity(new Intent().setClassName(PKG, MAIN + "MainActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            Activity window = waitForMonitorWithTimeout(monitor, 900_000);
            check(window != null);
            stage = "catalog";
            long end = SystemClock.elapsedRealtime() + 180_000;
            while (!call("model", null).contains("test-chat")) {
                check(SystemClock.elapsedRealtime() < end);
                SystemClock.sleep(500);
            }
            Path dir = home.resolve("projects/Workspace");
            JSONObject session = new JSONObject().put("title", "Private fixture")
                .put("location", new JSONObject().put("directory", dir.toString()))
                .put("model", new JSONObject().put("providerID", "xingchi").put("id", "test-chat"))
                .put("agent", "build");
            String id = new JSONObject(call("session", session.toString())).getJSONObject("data").getString("id");
            check(id.matches("ses_[A-Za-z0-9_-]+"));
            String route = "session/" + id;
            stage = "control";
            String other = new JSONObject(call("session", session.put("title", "Control chat").toString()))
                .getJSONObject("data").getString("id");
            check(!other.equals(id) && other.matches("ses_[A-Za-z0-9_-]+"));
            call("session/" + other + "/prompt", "{\"text\":\"Control message\"}");
            call("experimental/session/" + other + "/wait", "{}");
            showOther(other, "control");
            stage = "foreground";
            call(route + "/prompt", "{\"text\":\"Mobile task fixture\"}");
            Notification work = awaitNotice(50, null, true);
            check((work.flags & Notification.FLAG_FOREGROUND_SERVICE) != 0);
            report.putString("service", "foreground");
            stage = "sleep";
            asleep = true;
            screen(false);
            checkPower(true);
            call("fixture/request", "{}");
            stage = "request";
            Notification request = awaitNotice(51, id, true);
            check(!Files.exists(dir.resolve("task-note.txt")));
            checkPower(false);
            report.putString("permission", "whileAsleep");
            screen(true);
            asleep = false;
            stage = "tap";
            open(request);
            call("fixture/tap", "{}");
            String permission = new JSONObject(call(route + "/permission", null)).getJSONArray("data").getJSONObject(0).getString("id");
            check(permission.matches("per_[A-Za-z0-9_-]+"));
            stage = "reply";
            call(route + "/permission/" + permission + "/reply", "{\"decision\":\"once\"}");
            awaitNotice(51, id, false);
            showOther(other, "switch");
            asleep = true;
            screen(false);
            checkPower(true);
            call("fixture/finish", "{}");
            stage = "result";
            Notification finished = awaitNotice(51, id, true);
            check(!finished.extras.getCharSequence(Notification.EXTRA_TEXT).equals(request.extras.getCharSequence(Notification.EXTRA_TEXT)));
            checkPower(false);
            awaitNotice(50, null, false);
            checkPower(false);
            report.putString("cpu", "held-released-twice");
            check("OpenCode".equals(new String(Files.readAllBytes(dir.resolve("task-note.txt")), UTF_8)));
            check(call(route + "/message", null).contains("Mobile fixture finished"));
            report.putString("result", "complete");
            screen(true);
            asleep = false;
            stage = "return";
            open(finished);
            call("fixture/return", "{}");
            check(!window.isDestroyed());
            report.putString("activity", "retained");
            finish(-1, report);
        } catch (Throwable problem) {
            if (asleep) try { screen(true); } catch (Throwable ignored) { }
            report.putString("stage", stage);
            report.putString("errorType", problem.getClass().getSimpleName());
            for (StackTraceElement line: problem.getStackTrace()) if (getClass().getName().equals(line.getClassName())) {
                report.putInt("line", line.getLineNumber()); break;
            }
            finish(0, report);
        }
    }
}
