package dev.ocmobile.safnamescheck;

import android.app.Instrumentation;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.stream.Stream;
import static java.nio.charset.StandardCharsets.UTF_8;

// Standalone test-only instrumentation, NOT StorageTest. It is intentionally
// fixed to build 16 on an ARM64 emulator and must be invoked with
// `am instrument -w -e mode names-only dev.ocmobile.safnamescheck/.SafNamesTest`.
// The runner must separately verify the installed APK digest and certificate.
// Only a unique newly-created project folder is touched; no prior project,
// Workspace, provider profile, legacy data or credential operations are used.
public final class SafNamesTest extends Instrumentation {
    private static final String PREVIEW = "dev.ocmobile.app.preview";
    private boolean namesOnly;
    private String stage = "setup";
    private String fixtureName;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        namesOnly = args != null && "names-only".equals(args.getString("mode"));
        start();
    }

    private static void require(boolean condition) {
        if (!condition) throw new IllegalStateException();
    }

    private static Uri exactUri(Uri uri, String authority, String id) {
        require(uri != null && DocumentsContract.buildDocumentUri(authority, id).equals(uri));
        require(id.equals(DocumentsContract.getDocumentId(uri)));
        return uri;
    }

    // Remember the actual filesystem identity and canonical path of each entry
    // that the provider created for us. A missing fileKey, link, unexpected URI
    // or replaced entry is not authority to write or delete that entry.
    private static final class Owned {
        final Uri uri;
        final Path path;
        final Object key;
        final boolean directory;

        Owned(Uri uri, Path path, boolean directory) throws Exception {
            this.uri = uri;
            this.path = path;
            this.directory = directory;
            BasicFileAttributes attrs = read();
            key = attrs.fileKey();
            require(key != null);
        }

        private BasicFileAttributes read() throws Exception {
            BasicFileAttributes attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            require(directory ? attrs.isDirectory() : attrs.isRegularFile());
            require(path.toRealPath().equals(path));
            return attrs;
        }

        void current() throws Exception {
            require(key.equals(read().fileKey()));
        }
    }

    private static void empty(Owned directory) throws Exception {
        directory.current();
        try (Stream<Path> entries = Files.list(directory.path)) {
            require(!entries.findAny().isPresent());
        }
    }

    private static boolean validFixtureName(String name) {
        byte[] bytes = name.getBytes(UTF_8);
        return !name.isEmpty() && !name.equals(".") && !name.equals("..")
            && name.indexOf('/') < 0 && name.indexOf('\0') < 0
            && bytes.length <= 255 && name.equals(new String(bytes, UTF_8));
    }

    private static Owned create(ContentResolver resolver, String authority, Owned folder,
            String parentId, String requestedName, String expectedName, List<Owned> files) throws Exception {
        folder.current();
        require(validFixtureName(requestedName) && validFixtureName(expectedName));
        Path path = folder.path.resolve(expectedName);
        require(folder.path.equals(path.getParent()));
        require(Files.notExists(path, LinkOption.NOFOLLOW_LINKS));
        Uri uri = exactUri(DocumentsContract.createDocument(resolver, folder.uri, "text/plain", requestedName),
            authority, parentId + "/" + expectedName);
        Owned file = new Owned(uri, path, false);
        files.add(file);
        require(Files.size(file.path) == 0L);
        return file;
    }

    private static void write(ContentResolver resolver, Owned folder, Owned file, String text) throws Exception {
        folder.current();
        file.current();
        try (OutputStream out = resolver.openOutputStream(file.uri, "wt")) {
            require(out != null);
            out.write(text.getBytes(UTF_8));
        }
        file.current();
    }

    private static void verify(ContentResolver resolver, Owned folder, Owned file, String text) throws Exception {
        folder.current();
        file.current();
        try (InputStream in = resolver.openInputStream(file.uri)) {
            require(in != null);
            for (byte value : text.getBytes(UTF_8)) require(in.read() == (value & 255));
            require(in.read() == -1);
        }
        file.current();
    }

    private void names(Context app) throws Exception {
        String authority = PREVIEW + ".projects";
        ContentResolver resolver = app.getContentResolver();
        ProviderInfo provider = app.getPackageManager().resolveContentProvider(authority, 0);
        require(provider != null && provider.exported && provider.grantUriPermissions);
        require("android.permission.MANAGE_DOCUMENTS".equals(provider.readPermission));
        require(provider.readPermission.equals(provider.writePermission));

        stage = "owned fixture creation";
        Path projects = app.getFilesDir().toPath().toRealPath().resolve("projects");
        require(Files.isDirectory(projects, LinkOption.NOFOLLOW_LINKS) && projects.toRealPath().equals(projects));
        fixtureName = "ocm-saf-names-test-" + UUID.randomUUID();
        String id = "projects/" + fixtureName;
        Path path = projects.resolve(fixtureName);
        require(projects.equals(path.getParent()) && Files.notExists(path, LinkOption.NOFOLLOW_LINKS));
        Uri root = DocumentsContract.buildDocumentUri(authority, "projects");
        Uri uri = exactUri(DocumentsContract.createDocument(resolver, root, Document.MIME_TYPE_DIR, fixtureName), authority, id);
        // Do not clean up if the provider returned anything other than the
        // exact previously absent UUID directory and it cannot be identified.
        Owned folder = new Owned(uri, path, true);
        List<Owned> files = new ArrayList<>();
        try {
            empty(folder);
            String cyrillic = "\u044f";
            String emoji = new String(Character.toChars(0x1f642));
            String[][] fixtures = {
                {"ASCII", "a".repeat(251) + ".txt", "a".repeat(247) + " (1).txt"},
                {"Cyrillic", cyrillic.repeat(125) + "x.txt", cyrillic.repeat(123) + " (1).txt"},
                {"emoji", emoji.repeat(62) + "abc.txt", emoji.repeat(61) + " (1).txt"},
            };
            for (String[] fixture : fixtures) {
                stage = "255-byte " + fixture[0] + " duplicate";
                require(fixture[1].getBytes(UTF_8).length == 255);
                require(!fixture[1].equals(fixture[2]) && fixture[2].endsWith(" (1).txt"));
                Owned original = create(resolver, authority, folder, id, fixture[1], fixture[1], files);
                String body = "original-" + fixture[0] + "\n" + fixtureName;
                write(resolver, folder, original, body);
                Owned copy = create(resolver, authority, folder, id, fixture[1], fixture[2], files);
                require(!original.key.equals(copy.key));
                verify(resolver, folder, original, body);
                String duplicate = "duplicate-" + fixture[0] + "\n" + fixtureName;
                write(resolver, folder, copy, duplicate);
                verify(resolver, folder, copy, duplicate);
                verify(resolver, folder, original, body);
            }
        } finally {
            // No recursion and no deletion by enumeration. If anything was
            // replaced or an unexpected file exists, fail closed and leave
            // the named synthetic fixture for inspection rather than erase it.
            String previous = stage;
            stage = "owned fixture cleanup";
            for (int i = files.size() - 1; i >= 0; i--) {
                Owned file = files.get(i);
                folder.current();
                file.current();
                require(DocumentsContract.deleteDocument(resolver, file.uri));
                require(Files.notExists(file.path, LinkOption.NOFOLLOW_LINKS));
            }
            empty(folder);
            require(DocumentsContract.deleteDocument(resolver, folder.uri));
            require(Files.notExists(folder.path, LinkOption.NOFOLLOW_LINKS));
            stage = previous;
        }
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            require(namesOnly);
            require("ranchu".equals(Build.HARDWARE) || "goldfish".equals(Build.HARDWARE));
            require(Arrays.asList(Build.SUPPORTED_ABIS).contains("arm64-v8a"));
            Context app = getTargetContext();
            require(PREVIEW.equals(app.getPackageName()));
            require(app.getPackageManager().getPackageInfo(PREVIEW, 0).getLongVersionCode() == 16L);
            names(app);
            report.putString("names_only", "verified");
            report.putString("fixture_cleanup", "verified");
            finish(-1, report);
        } catch (Exception | LinkageError error) {
            report.putString("failure", stage + ": " + error.getClass().getSimpleName());
            if (fixtureName != null) report.putString("fixture", fixtureName);
            finish(0, report);
        }
    }
}
