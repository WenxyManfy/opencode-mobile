package dev.ocmobile.gitcheck;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.system.Os;
import android.util.Base64;
import android.view.accessibility.AccessibilityNodeInfo;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

// Actual signed-release DEX/native code in a self-instrumented disposable package.
// Never modifies the normal preview, uses a real provider, or calls a Git commit API.
public final class GitCommitFlow extends Instrumentation {
    private static final String PKG = "dev.ocmobile.gitcheck";
    private static final String MAIN = "dev.ocmobile.app.preview.";
    private static final String FIRST = "Git QA first", SECOND = "Git QA second";
    private static final String MESSAGE = "Git QA confirmed staged only";
    private static final String TITLE = "Git QA empty session";
    private static final long UI_TIMEOUT = 120_000L;
    private static final String CLEAN_STAGED = "staged fixture\n", WORKING = "working fixture\n";
    private static final String OTHER_BASE = "other base\n", OTHER_WORKING = "other unstaged\n";
    private static final String UNTRACKED = "untracked fixture\n";
    private static final int OUTPUT_LIMIT = 1 << 20;
    private Context app;
    private String fixture, nonce;
    private Path home, repo, git, index;
    private String first, second, oldOid, newOid, expectedTree, indexHash, sessionId;
    private int oldFlags = -1;
    private String stage = "boot";
    private final Bundle report = new Bundle();

    private static final class QaFailure extends Exception {
        QaFailure(String reason) { super(reason); }
    }
    private static void check(boolean ok, String reason) throws QaFailure {
        if (!ok) throw new QaFailure(reason);
    }
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        fixture = args.getString("fixture");
        nonce = args.getString("nonce");
        start();
    }

    private String call(String path, String payload) throws Exception {
        boolean control = path.startsWith("fixture/");
        String endpoint = control ? fixture : Os.getenv("OPENCODE_SERVER_URL");
        check(endpoint != null && endpoint.matches("http://127\\.0\\.0\\.1:[0-9]{4,5}"), "endpoint-not-loopback");
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint + (control ? "/" : "/api/") + path).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(180_000);
        try {
            if (control) {
                conn.setRequestProperty("X-OCM-Git-QA", nonce);
            } else {
                // Disposable local API handshake stays inside the probe process.
                String password = Os.getenv("OPENCODE_SERVER_PASSWORD");
                check(password != null && !password.isEmpty(), "probe-local-auth-unavailable");
                conn.setRequestProperty("Authorization", "Basic " + Base64.encodeToString(
                    ("opencode:" + password).getBytes(UTF_8), Base64.NO_WRAP));
            }
            if (payload != null) {
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (var out = conn.getOutputStream()) { out.write(payload.getBytes(UTF_8)); }
            }
            check(conn.getResponseCode() / 100 == 2, control ? "fixture-http-failed" : "local-api-http-failed");
            try (var in = conn.getInputStream()) {
                byte[] bytes = in.readNBytes(OUTPUT_LIMIT + 1);
                check(bytes.length <= OUTPUT_LIMIT, "response-too-large");
                return new String(bytes, UTF_8);
            }
        } finally { conn.disconnect(); }
    }
    private void mark(String name, JSONObject evidence) throws Exception {
        call("fixture/stage", new JSONObject().put("stage", name).put("evidence", evidence).toString());
    }
    private static String hash(Path path) throws Exception {
        StringBuilder text = new StringBuilder(64);
        for (byte b : MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(path))) {
            text.append(Character.forDigit((b & 0xff) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
        }
        return text.toString();
    }
    private static boolean oid(String value) { return value != null && value.matches("[a-f0-9]{40}"); }

    private String git(String... args) throws Exception {
        check(repo.toRealPath().equals(repo) && repo.startsWith(home.resolve("projects")), "git-project-not-contained");
        List<String> command = new ArrayList<>(List.of(git.toString(), "--no-pager", "--no-replace-objects",
            "-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
            "-c", "core.fsmonitor=false", "-c", "gc.auto=0"));
        command.addAll(Arrays.asList(args));
        ProcessBuilder pb = new ProcessBuilder(command).directory(repo.toFile()).redirectErrorStream(true);
        var env = pb.environment();
        env.clear();
        env.put("HOME", home.toString());
        env.put("GIT_CONFIG_NOSYSTEM", "1");
        env.put("GIT_CONFIG_GLOBAL", "/dev/null");
        env.put("GIT_OPTIONAL_LOCKS", "0");
        env.put("GIT_TERMINAL_PROMPT", "0");
        env.put("GIT_NO_LAZY_FETCH", "1");
        env.put("GIT_ALLOW_PROTOCOL", "");
        env.put("GIT_TEMPLATE_DIR", "");
        env.put("GIT_EXEC_PATH", git.getParent().toString());
        env.put("PATH", git.getParent() + ":/system/bin");
        env.put("LC_ALL", "C.UTF-8");
        Process process = pb.start();
        try {
            // All fixture Git commands produce a bounded small result.
            check(process.waitFor(30, TimeUnit.SECONDS), "fixture-git-timeout");
            byte[] out = process.getInputStream().readNBytes(OUTPUT_LIMIT + 1);
            check(out.length <= OUTPUT_LIMIT && process.exitValue() == 0, "fixture-git-failed");
            return new String(out, UTF_8).stripTrailing();
        } finally {
            if (process.isAlive()) { process.destroyForcibly(); process.waitFor(5, TimeUnit.SECONDS); }
            process.getInputStream().close();
        }
    }

    private void file(String name, String content) throws Exception {
        check(name.equals("staged.txt") || name.equals("unstaged.txt") || name.equals("untracked.txt"), "fixture-file-name");
        Files.write(repo.resolve(name), content.getBytes(UTF_8));
    }
    private boolean contents(String name, String value) throws Exception {
        return Arrays.equals(Files.readAllBytes(repo.resolve(name)), value.getBytes(UTF_8));
    }

    private void seed() throws Exception {
        check(home.equals(Path.of(Os.getenv("HOME")).toRealPath()), "probe-home-mismatch");
        Path bin = app.getNoBackupFilesDir().toPath().toRealPath().resolve("commands");
        check(bin.equals(Path.of(Os.getenv("GIT_EXEC_PATH")).toRealPath()), "git-bin-not-probe");
        git = bin.resolve("git");
        check(git.toRealPath().equals(Path.of(app.getApplicationInfo().nativeLibraryDir, "libgit.so").toRealPath()), "git-not-release-executable");
        Path projects = home.resolve("projects");
        Files.createDirectories(projects);
        check(projects.toRealPath().equals(projects), "project-root-link");
        repo = projects.resolve("Git-UI-QA");
        Files.createDirectory(repo);
        git("init", "--initial-branch=main", "--template=");
        git("config", "--local", "user.name", "Git QA Fixture");
        git("config", "--local", "user.email", "gitqa@local.invalid");
        file("staged.txt", "first base\n");
        file("unstaged.txt", OTHER_BASE);
        git("add", "--", "staged.txt", "unstaged.txt");
        git("commit", "-m", FIRST);
        first = git("rev-parse", "HEAD");
        file("staged.txt", "second base\n");
        git("add", "--", "staged.txt");
        git("commit", "-m", SECOND);
        second = git("rev-parse", "HEAD");
        check(oid(first) && oid(second) && !first.equals(second) && git("rev-parse", "HEAD^").equals(first), "fixture-two-commits");
        oldOid = git("rev-parse", "HEAD:staged.txt");
        file("staged.txt", CLEAN_STAGED);
        git("add", "--", "staged.txt");
        newOid = git("rev-parse", ":staged.txt");
        file("staged.txt", WORKING);
        file("unstaged.txt", OTHER_WORKING);
        file("untracked.txt", UNTRACKED);
        // write-tree may update cache-tree metadata: snapshot the original index afterwards.
        expectedTree = git("write-tree");
        index = repo.resolve(".git/index");
        indexHash = hash(index);
        check(oid(oldOid) && oid(newOid) && oid(expectedTree) && !oldOid.equals(newOid), "fixture-object-ids");
        assertBefore();
    }

    private void assertCommon() throws Exception {
        check(git("symbolic-ref", "HEAD").equals("refs/heads/main") && git("remote").isEmpty(), "branch-or-remotes-changed");
        check(hash(index).equals(indexHash) && !Files.exists(repo.resolve(".git/index.lock")), "index-bytes-changed");
        check(contents("staged.txt", WORKING) && contents("unstaged.txt", OTHER_WORKING) &&
            contents("untracked.txt", UNTRACKED), "working-files-changed");
        check(git("ls-files", "--", "untracked.txt").isEmpty(), "untracked-file-staged");
    }
    private void assertBefore() throws Exception {
        assertCommon();
        check(git("rev-parse", "HEAD").equals(second), "head-changed-before-confirmation");
        check(git("diff", "--cached", "--name-only").equals("staged.txt"), "wrong-staged-files");
        check(git("status", "--porcelain=v1", "--untracked-files=all")
            .equals("MM staged.txt\n M unstaged.txt\n?? untracked.txt"), "wrong-initial-status");
    }
    private String assertAfter() throws Exception {
        assertCommon();
        String id = git("rev-parse", "HEAD");
        check(oid(id) && !id.equals(second) && git("rev-parse", "HEAD^").equals(second), "wrong-new-commit-parent");
        check(git("rev-parse", "HEAD^{tree}").equals(expectedTree), "wrong-commit-tree");
        check(git("log", "-1", "--format=%s").equals(MESSAGE) && git("rev-list", "--count", "HEAD").equals("3"), "wrong-commit-subject-or-count");
        check(git("show", "HEAD:staged.txt").equals(CLEAN_STAGED.stripTrailing()) &&
            git("show", "HEAD:unstaged.txt").equals(OTHER_BASE.stripTrailing()), "wrong-committed-content");
        check(git("ls-tree", "--name-only", "HEAD").equals("staged.txt\nunstaged.txt") &&
            git("diff", "--cached", "--name-only").isEmpty() &&
            git("status", "--porcelain=v1", "--untracked-files=all").equals(" M staged.txt\n M unstaged.txt\n?? untracked.txt"), "wrong-final-status");
        check(hash(index).equals(indexHash), "index-readback-changed");
        return id;
    }

    private void session() throws Exception {
        JSONObject request = new JSONObject().put("title", TITLE)
            .put("location", new JSONObject().put("directory", repo.toString()))
            .put("model", new JSONObject().put("providerID", "xingchi").put("id", "test-chat"))
            .put("agent", "build");
        JSONObject data = new JSONObject(call("session", request.toString())).getJSONObject("data");
        sessionId = data.getString("id");
        check(sessionId.matches("ses_[A-Za-z0-9_-]{1,128}") && TITLE.equals(data.getString("title")) &&
            repo.toString().equals(data.getJSONObject("location").getString("directory")), "wrong-created-session");
        assertEmptySession();
        app.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("ocmobile://session/" + sessionId))
            .setClassName(PKG, MAIN + "DesktopActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        waitForIdleSync();
    }
    private void assertEmptySession() throws Exception {
        JSONObject saved = new JSONObject(call("session/" + sessionId, null)).getJSONObject("data");
        check(sessionId.equals(saved.getString("id")) && TITLE.equals(saved.getString("title")) &&
            repo.toString().equals(saved.getJSONObject("location").getString("directory")), "session-route-mismatch");
        check(new JSONObject(call("session/" + sessionId + "/message", null)).getJSONArray("data").length() == 0, "session-not-empty");
    }

    private List<AccessibilityNodeInfo> nodes() throws QaFailure {
        AccessibilityNodeInfo root = getUiAutomation().getRootInActiveWindow();
        List<AccessibilityNodeInfo> list = new ArrayList<>();
        if (root == null || !PKG.contentEquals(String.valueOf(root.getPackageName()))) return list;
        ArrayDeque<AccessibilityNodeInfo> pending = new ArrayDeque<>();
        pending.add(root);
        while (!pending.isEmpty()) {
            AccessibilityNodeInfo n = pending.removeFirst();
            if (!PKG.contentEquals(String.valueOf(n.getPackageName()))) continue;
            check(list.size() < 2048, "accessibility-tree-too-large");
            list.add(n);
            for (int i = 0; i < n.getChildCount(); i++) {
                AccessibilityNodeInfo child = n.getChild(i);
                if (child != null) pending.addLast(child);
            }
        }
        return list;
    }
    private static boolean action(AccessibilityNodeInfo n, int id) {
        return n.getActionList().stream().anyMatch(a -> a.getId() == id);
    }
    private static boolean label(AccessibilityNodeInfo n, Predicate<String> test) {
        return (n.getText() != null && test.test(n.getText().toString())) ||
            (n.getContentDescription() != null && test.test(n.getContentDescription().toString())) ||
            (n.getHintText() != null && test.test(n.getHintText().toString()));
    }
    private boolean visible(Predicate<String> test) throws QaFailure {
        for (var n : nodes()) if (n.isVisibleToUser() && label(n, test)) return true;
        return false;
    }
    private boolean visible(String value) throws QaFailure { return visible(value::equals); }
    private void awaitText(String value) throws Exception {
        long end = SystemClock.elapsedRealtime() + UI_TIMEOUT;
        while (SystemClock.elapsedRealtime() < end) {
            if (visible(value)) return;
            SystemClock.sleep(350);
        }
        throw new QaFailure("visible-label-missing:" + value);
    }
    private AccessibilityNodeInfo matching(String text, int action, boolean editable) throws QaFailure {
        AccessibilityNodeInfo match = null;
        for (var n : nodes()) {
            if (!n.isVisibleToUser() || !n.isEnabled() || (editable && !n.isEditable()) ||
                !label(n, text::equals) || !action(n, action)) continue;
            check(match == null || match.equals(n), "ambiguous-accessibility-target:" + text);
            match = n;
        }
        return match;
    }
    private AccessibilityNodeInfo waitAction(String text, int action, boolean editable) throws Exception {
        long end = SystemClock.elapsedRealtime() + UI_TIMEOUT;
        while (SystemClock.elapsedRealtime() < end) {
            AccessibilityNodeInfo n = matching(text, action, editable);
            if (n != null) return n;
            SystemClock.sleep(350);
        }
        throw new QaFailure("accessibility-action-missing:" + text);
    }
    private void click(String text) throws Exception {
        var node = waitAction(text, AccessibilityNodeInfo.ACTION_CLICK, false);
        check(node.performAction(AccessibilityNodeInfo.ACTION_CLICK), "accessibility-click-rejected:" + text);
        waitForIdleSync();
    }
    private boolean scrollForward() throws Exception {
        AccessibilityNodeInfo found = null;
        for (var n : nodes()) {
            if (!n.isVisibleToUser() || !n.isEnabled() || !n.isScrollable() ||
                !action(n, AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) continue;
            check(found == null || found.equals(n), "ambiguous-preview-scroller");
            found = n;
        }
        if (found == null) return false;
        boolean moved = found.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD);
        waitForIdleSync();
        SystemClock.sleep(350);
        return moved;
    }
    private void rejectNonstaged() throws Exception {
        // Check all accessible nodes, including offscreen nodes when the renderer exports them.
        for (var n : nodes()) {
            check(!label(n, s -> s.contains("unstaged.txt") || s.contains("untracked.txt")), "nonstaged-file-in-preview");
        }
    }
    private boolean historyPair(String subject, String prefix) throws QaFailure {
        List<AccessibilityNodeInfo> all = nodes();
        for (int i = 0; i < all.size(); i++) {
            var n = all.get(i);
            if (!n.isVisibleToUser() || !label(n, s -> s.equals(subject) || (s.contains(subject) && s.contains(prefix)))) continue;
            if (label(n, s -> s.contains(subject) && s.contains(prefix))) return true;
            // A row's subject and object ID are adjacent text nodes in Rune. Do not
            // accept an unrelated hash elsewhere in the view or another row.
            for (int j = i + 1; j < all.size(); j++) {
                var next = all.get(j);
                if (!next.isVisibleToUser() || !label(next, s -> !s.isBlank())) continue;
                if (label(next, s -> s.startsWith(prefix + " "))) return true;
                break;
            }
        }
        return false;
    }
    private void historyRow(String subject, String id) throws Exception {
        long end = SystemClock.elapsedRealtime() + UI_TIMEOUT;
        while (SystemClock.elapsedRealtime() < end) {
            if (historyPair(subject, id.substring(0, 10))) return;
            SystemClock.sleep(350);
        }
        throw new QaFailure("history-subject-hash-pair-missing:" + subject);
    }
    private void stagedPreview() throws Exception {
        awaitText("Only staged changes");
        awaitText("Branch: main"); // Await a resolved preview, not merely its loading header.
        boolean path = false, branch = false, parent = false, author = false, staged = false, oldObject = false, newObject = false, previewRecorded = false;
        for (int step = 0; step < 8; step++) {
            rejectNonstaged();
            path |= visible(repo.toString());
            branch |= visible("Branch: main");
            parent |= visible("Parent commit: " + second);
            author |= visible("Author: Git QA Fixture <gitqa@local.invalid>");
            boolean rowVisible = visible(s -> s.startsWith("M staged.txt:") || s.equals("M  staged.txt"));
            staged |= rowVisible;
            oldObject |= visible(s -> s.contains(oldOid.substring(0, 12)));
            newObject |= visible(s -> s.contains(newOid.substring(0, 12)));
            if (!previewRecorded && rowVisible && path && branch && parent && author && staged && oldObject && newObject) {
                assertBefore();
                // Capture while the actual staged row is visible, before entering any message.
                mark("preview", new JSONObject().put("tree", expectedTree).put("index", indexHash).put("old", oldOid).put("staged", newOid));
                previewRecorded = true;
            }
            if (matching("Commit message", AccessibilityNodeInfo.ACTION_SET_TEXT, true) != null) {
                check(previewRecorded, "incomplete-staged-preview");
                return;
            }
            check(scrollForward(), "preview-message-not-accessible");
        }
        throw new QaFailure("preview-scroll-bound");
    }

    @Override public void onStart() {
        try {
            app = getTargetContext();
            check(PKG.equals(app.getPackageName()) && Build.VERSION.SDK_INT >= 34, "not-disposable-probe");
            check("ranchu".equals(Build.HARDWARE) || "goldfish".equals(Build.HARDWARE), "not-emulator");
            check(fixture != null && fixture.matches("http://127\\.0\\.0\\.1:[0-9]{4,5}") && nonce != null && nonce.matches("[a-f0-9]{32}"), "invalid-loopback-fixture");
            home = app.getFilesDir().toPath().toRealPath();
            check(!Files.exists(home.resolve("sessions.sqlite")) && !Files.exists(home.resolve("projects/Git-UI-QA")), "probe-not-fresh");
            Files.createDirectories(home.resolve("config"));
            Files.write(home.resolve("config/opencode.json"), call("fixture/config", null).getBytes(UTF_8));
            UiAutomation ui = getUiAutomation();
            AccessibilityServiceInfo info = ui.getServiceInfo();
            check(info != null, "accessibility-service-unavailable");
            oldFlags = info.flags;
            info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
            ui.setServiceInfo(info);
            ActivityMonitor monitor = addMonitor(MAIN + "DesktopActivity", null, false);
            app.startActivity(new Intent().setClassName(PKG, MAIN + "MainActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            Activity window = waitForMonitorWithTimeout(monitor, 900_000);
            check(window != null, "desktop-boot-timeout");
            stage = "catalog";
            long end = SystemClock.elapsedRealtime() + UI_TIMEOUT;
            while (!call("model", null).contains("test-chat")) {
                check(SystemClock.elapsedRealtime() < end, "fixture-model-missing");
                SystemClock.sleep(500);
            }
            stage = "seed";
            seed();
            stage = "session";
            session();
            waitAction("Changes", AccessibilityNodeInfo.ACTION_CLICK, false);
            mark("session", new JSONObject().put("id", sessionId).put("empty", true).put("parent", second));
            stage = "history";
            click("Changes");
            click("Commit history");
            historyRow(SECOND, second);
            historyRow(FIRST, first);
            assertBefore();
            mark("history", new JSONObject().put("first", first).put("second", second));
            stage = "staged-preview";
            click("Back to changes");
            click("Commit staged changes");
            stagedPreview();
            assertBefore();
            stage = "message";
            AccessibilityNodeInfo edit = waitAction("Commit message", AccessibilityNodeInfo.ACTION_SET_TEXT, true);
            Bundle value = new Bundle();
            value.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, MESSAGE);
            check(edit.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, value), "accessibility-set-text-rejected");
            waitForIdleSync();
            awaitText(MESSAGE);
            assertBefore(); // Setting text must never itself commit.
            stage = "confirmation";
            AccessibilityNodeInfo confirm = matching("Create local commit", AccessibilityNodeInfo.ACTION_CLICK, false);
            for (int step = 0; confirm == null && step < 3; step++) {
                rejectNonstaged();
                check(scrollForward(), "confirmation-not-accessible");
                confirm = matching("Create local commit", AccessibilityNodeInfo.ACTION_CLICK, false);
            }
            check(confirm != null, "explicit-confirmation-missing");
            rejectNonstaged();
            assertBefore();
            mark("before-confirm", new JSONObject().put("parent", second).put("message", MESSAGE));
            // Host capture can be slow. Revalidate the snapshot, reacquire the exact
            // enabled node in the probe, then perform the only third-commit action.
            assertBefore();
            rejectNonstaged();
            var actual = matching("Create local commit", AccessibilityNodeInfo.ACTION_CLICK, false);
            check(actual != null, "confirmation-changed-after-capture");
            check(actual.performAction(AccessibilityNodeInfo.ACTION_CLICK), "confirmation-rejected");
            waitForIdleSync(); // No shell/API commit fallback.
            stage = "commit-result";
            awaitText("Local commit created");
            String id = assertAfter();
            awaitText(id);
            assertEmptySession();
            mark("committed", new JSONObject().put("commit", id).put("tree", expectedTree).put("index", indexHash));
            stage = "history-refresh";
            click("Back to changes");
            click("Commit history");
            historyRow(MESSAGE, id);
            historyRow(SECOND, second);
            assertAfter();
            assertEmptySession();
            mark("history-refreshed", new JSONObject().put("commit", id).put("session", sessionId));
            check(!window.isDestroyed(), "desktop-destroyed");
            report.putString("session", "empty-exact-project");
            report.putString("history", "two-matched");
            report.putString("preview", "staged-only");
            report.putString("confirmation", "accessibility-click");
            report.putString("commit", "exact-tree");
            report.putString("index", "unchanged");
            report.putString("working", "unchanged");
            report.putString("historyRefresh", "matched");
            finish(-1, report);
        } catch (Throwable problem) {
            report.putString("stage", stage);
            report.putString("errorType", problem.getClass().getSimpleName());
            if (problem instanceof QaFailure) report.putString("reason", problem.getMessage());
            for (StackTraceElement line : problem.getStackTrace()) if (getClass().getName().equals(line.getClassName())) {
                report.putInt("line", line.getLineNumber()); break;
            }
            finish(0, report);
        } finally {
            if (oldFlags >= 0) try {
                UiAutomation ui = getUiAutomation();
                AccessibilityServiceInfo info = ui.getServiceInfo();
                if (info != null) { info.flags = oldFlags; ui.setServiceInfo(info); }
            } catch (Throwable ignored) { }
        }
    }
}
