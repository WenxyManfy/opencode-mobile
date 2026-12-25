package dev.ocmobile.storagecheck;

import android.app.Instrumentation;
import android.content.ContentResolver;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.provider.DocumentsContract.Root;
import dev.ocmobile.app.preview.Commands;
import dev.ocmobile.app.preview.ProviderKey;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;
import static java.nio.charset.StandardCharsets.UTF_8;

// Compiled into a separate test-only APK. Only use a disposable emulator with the preview installed.
public final class StorageTest extends Instrumentation {
    private String stage = "setup";

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    private static void require(boolean condition) {
        if (!condition) throw new IllegalStateException();
    }

    private static void write(ContentResolver resolver, Uri uri, String mode, String text) throws Exception {
        try (OutputStream out = resolver.openOutputStream(uri, mode)) {
            out.write(text.getBytes(UTF_8));
        }
    }

    private static void verify(ContentResolver resolver, Uri uri, String text) throws Exception {
        try (InputStream in = resolver.openInputStream(uri)) {
            for (byte value : text.getBytes(UTF_8)) require(in.read() == (value & 255));
            require(in.read() == -1);
        }
    }

    private static void checkActions(ContentResolver resolver, Uri uri, boolean rename, boolean delete) {
        try (Cursor cursor = resolver.query(uri, new String[]{Document.COLUMN_FLAGS}, null, null, null)) {
            require(cursor.moveToFirst());
            int flags = cursor.getInt(0);
            require(((flags & Document.FLAG_SUPPORTS_RENAME) != 0) == rename);
            require(((flags & Document.FLAG_SUPPORTS_DELETE) != 0) == delete);
        }
    }

    private void documents(Context app) throws Exception {
        stage = "document root";
        String authority = app.getPackageName() + ".projects";
        ContentResolver resolver = app.getContentResolver();
        ProviderInfo provider = app.getPackageManager().resolveContentProvider(authority, 0);
        require(provider != null && provider.exported && provider.grantUriPermissions);
        require("android.permission.MANAGE_DOCUMENTS".equals(provider.readPermission));
        require(provider.readPermission.equals(provider.writePermission));
        try (Cursor c = resolver.query(DocumentsContract.buildRootsUri(authority), null, null, null, null)) {
            require(c.moveToFirst());
            require("projects".equals(c.getString(c.getColumnIndexOrThrow(Root.COLUMN_DOCUMENT_ID))));
            require("OpenCode".equals(c.getString(c.getColumnIndexOrThrow(Root.COLUMN_TITLE))));
            if (c.moveToNext()) {
                require("legacy".equals(c.getString(c.getColumnIndexOrThrow(Root.COLUMN_DOCUMENT_ID))));
                require(!c.moveToNext());
            }
        }
        stage = "project creation";
        String name = "Проект-" + UUID.randomUUID();
        Uri root = DocumentsContract.buildDocumentUri(authority, "projects");
        Uri dir = DocumentsContract.createDocument(resolver, root, Document.MIME_TYPE_DIR, name);
        String id = DocumentsContract.getDocumentId(dir);
        require(id.equals("projects/" + name));
        Path folder = app.getFilesDir().toPath().resolve(id);
        try {
            stage = "project folder actions";
            checkActions(resolver, root, false, false);
            if (Files.isDirectory(app.getFilesDir().toPath().resolve("projects/Workspace"))) {
                checkActions(resolver, DocumentsContract.buildDocumentUri(authority, "projects/Workspace"), false, false);
            }
            checkActions(resolver, dir, true, true);
            stage = "document write and append";
            Uri file = DocumentsContract.createDocument(resolver, dir, "text/plain", "Пример.txt");
            checkActions(resolver, dir, true, false);
            checkActions(resolver, file, true, true);
            write(resolver, file, "wt", "Привет\n");
            write(resolver, file, "wa", "Android");
            String text = "Привет\nAndroid";
            verify(resolver, file, text);
            require(Arrays.equals(Files.readAllBytes(folder.resolve("Пример.txt")), text.getBytes(UTF_8)));
            stage = "tree access";
            require(DocumentsContract.isChildDocument(resolver, dir, file));
            require(!DocumentsContract.isChildDocument(resolver, dir, root));
            Uri tree = DocumentsContract.buildTreeDocumentUri(authority, id);
            verify(resolver, DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getDocumentId(file)), text);
            stage = "duplicate, overwrite and delete";
            Uri copy = DocumentsContract.createDocument(resolver, dir, "text/plain", "Пример.txt");
            require(!file.equals(copy));
            write(resolver, copy, "w", "large");
            write(resolver, copy, "rwt", "xy");
            verify(resolver, copy, "xy");
            stage = "rename collision";
            try {
                require(DocumentsContract.renameDocument(resolver, copy, "Пример.txt") == null);
            } catch (FileNotFoundException expected) {}
            verify(resolver, file, text);
            verify(resolver, copy, "xy");
            stage = "rename document";
            copy = DocumentsContract.renameDocument(resolver, copy, "Копия 📂.txt");
            require(DocumentsContract.getDocumentId(copy).equals(id + "/Копия 📂.txt"));
            require(Files.exists(folder.resolve("Копия 📂.txt")));
            verify(resolver, copy, "xy");
            require(DocumentsContract.deleteDocument(resolver, copy));
            stage = "listing and metadata";
            Uri children = DocumentsContract.buildChildDocumentsUri(authority, id);
            try (Cursor c = resolver.query(children, null, null, null, null)) {
                require(c.getCount() == 1 && c.moveToFirst());
                require("Пример.txt".equals(c.getString(c.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME))));
                require("text/plain".equals(c.getString(c.getColumnIndexOrThrow(Document.COLUMN_MIME_TYPE))));
                require(c.getLong(c.getColumnIndexOrThrow(Document.COLUMN_SIZE)) == text.getBytes(UTF_8).length);
            }
            verify(resolver, file, text);
            require(DocumentsContract.deleteDocument(resolver, file));
            stage = "rename folder and retain contents";
            Uri sub = DocumentsContract.createDocument(resolver, dir, Document.MIME_TYPE_DIR, "Глава");
            Uri page = DocumentsContract.createDocument(resolver, sub, "text/plain", "page.txt");
            write(resolver, page, "wt", text);
            sub = DocumentsContract.renameDocument(resolver, sub, "Глава 1");
            require(DocumentsContract.getDocumentId(sub).equals(id + "/Глава 1"));
            page = DocumentsContract.buildDocumentUri(authority, id + "/Глава 1/page.txt");
            checkActions(resolver, sub, true, false);
            require(DocumentsContract.isChildDocument(resolver, sub, page));
            verify(resolver, DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getDocumentId(page)), text);
            stage = "reject nonempty folder deletion";
            try {
                require(!DocumentsContract.deleteDocument(resolver, sub));
            } catch (FileNotFoundException expected) {}
            verify(resolver, page, text);
            stage = "delete empty folder";
            require(DocumentsContract.deleteDocument(resolver, page));
            checkActions(resolver, sub, true, true);
            require(DocumentsContract.deleteDocument(resolver, sub));
            require(DocumentsContract.deleteDocument(resolver, dir));
            require(!Files.exists(folder));
        } finally {
            for (String sub : new String[]{"Глава", "Глава 1"}) {
                Files.deleteIfExists(folder.resolve(sub).resolve("page.txt"));
                Files.deleteIfExists(folder.resolve(sub));
            }
            Files.deleteIfExists(folder.resolve("Копия 📂.txt"));
            Files.deleteIfExists(folder.resolve("Пример (1).txt"));
            Files.deleteIfExists(folder.resolve("Пример.txt"));
            Files.deleteIfExists(folder);
        }
    }

    private static Uri child(ContentResolver resolver, String authority, String parent, String name) {
        Uri list = DocumentsContract.buildChildDocumentsUri(authority, parent);
        try (Cursor c = resolver.query(list, null, null, null, null)) {
            while (c.moveToNext()) {
                if (!name.equals(c.getString(c.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME)))) continue;
                String id = c.getString(c.getColumnIndexOrThrow(Document.COLUMN_DOCUMENT_ID));
                require(id.equals(parent + "/" + name));
                return DocumentsContract.buildDocumentUri(authority, id);
            }
        }
        throw new IllegalStateException("Missing document");
    }

    private void legacyDocuments(Context app) throws Exception {
        stage = "existing Desktop project";
        String authority = app.getPackageName() + ".projects";
        ContentResolver resolver = app.getContentResolver();
        Path desktop = app.getFilesDir().toPath().resolve("desktop");
        Path old = desktop.resolve("Documents");
        boolean makeDesktop = !Files.exists(desktop, LinkOption.NOFOLLOW_LINKS);
        if (makeDesktop) Files.createDirectory(desktop);
        require(Files.isDirectory(desktop, LinkOption.NOFOLLOW_LINKS));
        boolean makeDocs = !Files.exists(old, LinkOption.NOFOLLOW_LINKS);
        if (makeDocs) Files.createDirectory(old);
        require(Files.isDirectory(old, LinkOption.NOFOLLOW_LINKS));
        Path dir = Files.createTempDirectory(old, "Старый проект ");
        Path file = dir.resolve("Пример.txt");
        Path link = dir.resolve("link");
        String parent = "legacy/" + dir.getFileName();
        try {
            Files.write(file, "До обновления\n".getBytes(UTF_8));
            try (Cursor c = resolver.query(DocumentsContract.buildRootsUri(authority), null, null, null, null)) {
                require(c.getCount() == 2 && c.moveToLast());
                require("legacy".equals(c.getString(c.getColumnIndexOrThrow(Root.COLUMN_DOCUMENT_ID))));
            }
            Uri root = DocumentsContract.buildDocumentUri(authority, "legacy");
            Uri main = DocumentsContract.buildDocumentUri(authority, "projects");
            Uri listed = child(resolver, authority, "legacy", dir.getFileName().toString());
            Uri doc = child(resolver, authority, DocumentsContract.getDocumentId(listed), "Пример.txt");
            Uri workspace = child(resolver, authority, "projects", "Workspace");
            checkActions(resolver, workspace, false, false);
            checkActions(resolver, root, false, false);
            require(DocumentsContract.isChildDocument(resolver, root, doc));
            require(!DocumentsContract.isChildDocument(resolver, main, doc));
            stage = "legacy document round trip";
            verify(resolver, doc, "До обновления\n");
            stage = "copy from old project into Workspace";
            Uri copy = DocumentsContract.createDocument(resolver, workspace, "text/plain", "Копия-" + UUID.randomUUID() + ".txt");
            require(copy != null);
            try {
                try (InputStream in = resolver.openInputStream(doc); OutputStream out = resolver.openOutputStream(copy, "wt")) {
                    byte[] bytes = new byte[1024];
                    for (int n; (n = in.read(bytes)) != -1;) out.write(bytes, 0, n);
                }
                require(DocumentsContract.isChildDocument(resolver, main, copy));
                require(!DocumentsContract.isChildDocument(resolver, root, copy));
                write(resolver, doc, "wt", "Из Файлов\n");
                require(Arrays.equals(Files.readAllBytes(file), "Из Файлов\n".getBytes(UTF_8)));
                verify(resolver, copy, "До обновления\n");
            } finally {
                require(DocumentsContract.deleteDocument(resolver, copy));
            }
            stage = "legacy directory boundary";
            Files.createSymbolicLink(link, desktop);
            Uri alias = DocumentsContract.buildDocumentUri(authority, parent + "/link/Documents/" + dir.getFileName() + "/Пример.txt");
            require(!DocumentsContract.isChildDocument(resolver, root, alias));
            try (Cursor c = resolver.query(DocumentsContract.buildChildDocumentsUri(authority, parent), null, null, null, null)) {
                require(c.getCount() == 1 && c.moveToFirst());
                require("Пример.txt".equals(c.getString(c.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME))));
            }
        } finally {
            Files.deleteIfExists(link);
            Files.deleteIfExists(file);
            Files.deleteIfExists(dir);
            if (makeDocs) Files.deleteIfExists(old);
            if (makeDesktop) Files.deleteIfExists(desktop);
        }
    }

    private void credentials(Context app, Path scratch) throws Exception {
        stage = "isolated provider profile";
        File home = Files.createDirectory(scratch.resolve("profile")).toFile().getCanonicalFile();
        Files.createDirectory(home.toPath().resolve("config"));
        try (InputStream in = app.getAssets().open("server.mjs")) {
            Files.copy(in, scratch.resolve("server.mjs"));
        }
        try (InputStream in = getContext().getAssets().open("check.mjs")) {
            Files.copy(in, scratch.resolve("check.mjs"));
        }
        // Use the app's Keystore implementation with a separate wrapped test key. Never read
        // the installation's actual wrapped key, settings or chat database.
        Context isolated = new ContextWrapper(app) {
            @Override public File getNoBackupFilesDir() { return scratch.toFile(); }
        };
        String libs = app.getApplicationInfo().nativeLibraryDir;
        for (String phase : new String[]{"create", "restore"}) {
            stage = "Keystore " + phase;
            byte[] key = ProviderKey.INSTANCE.load(isolated);
            try {
                require(key.length == 32 && Files.size(scratch.resolve("provider-key.v1")) == 60);
                stage = "service " + phase;
                ProcessBuilder builder = new ProcessBuilder(libs + "/libbun.so", "--no-env-file", "--no-install",
                    scratch.resolve("check.mjs").toString(), phase).directory(home);
                Map<String,String> env = builder.environment();
                env.put("OCM_HOME", home.getPath());
                env.put("HOME", home.getPath());
                env.put("TMPDIR", scratch.toString());
                env.put("OCM_KEY_STDIN", "1");
                env.put("OPENCODE_RIPGREP_PATH", libs + "/librg.so");
                env.put("SHELL", "/system/bin/sh");
                env.putAll(Commands.INSTANCE.environment(scratch.toFile(), libs));
                env.put("GIT_TERMINAL_PROMPT", "0");
                env.put("OCM_RESUME_SESSIONS", "1");
                for (String dir : new String[]{"config", "data", "cache", "state"})
                    env.put("XDG_" + dir.toUpperCase(java.util.Locale.ROOT) + "_HOME", new File(home, dir).getPath());
                builder.redirectError(new File("/dev/null")).redirectOutput(new File("/dev/null"));
                Process process = builder.start();
                try {
                    try (OutputStream pipe = process.getOutputStream()) { pipe.write(key); }
                    Arrays.fill(key, (byte) 0);
                    require(process.waitFor(12, TimeUnit.MINUTES));
                    stage += " exit " + process.exitValue();
                    require(process.exitValue() == 0);
                } finally { if (process.isAlive()) process.destroyForcibly(); }
            } finally { Arrays.fill(key, (byte) 0); }
        }
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            require("ranchu".equals(Build.HARDWARE) || "goldfish".equals(Build.HARDWARE));
            Context app = getTargetContext();
            documents(app);
            report.putString("documents", "verified");
            if (app.getPackageManager().getPackageInfo(app.getPackageName(), 0).getLongVersionCode() >= 11) {
                legacyDocuments(app);
                report.putString("legacy", "verified");
                report.putString("copy", "verified");
            }
            Path temp = Files.createTempDirectory(app.getCacheDir().toPath(), "ocm-check-").toRealPath();
            try {
                credentials(app, temp);
                int elapsed = Integer.parseInt(new String(Files.readAllBytes(temp.resolve("git-init-ms")), UTF_8));
                require(elapsed >= 0);
                report.putInt("git_init_ms", elapsed);
                report.putString("keystore", "verified");
                report.putString("git", "verified");
            } finally {
                try (Stream<Path> paths = Files.walk(temp)) {
                    for (Path path : paths.sorted(Comparator.reverseOrder()).toArray(Path[]::new)) Files.delete(path);
                }
            }
            finish(-1, report);
        } catch (Exception | LinkageError error) {
            report.putString("failure", stage + ": " + error.getClass().getSimpleName());
            finish(0, report);
        }
    }
}
