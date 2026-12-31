//! Prepared, source-only ZIP snapshot for one embedded project. This core is
//! intentionally not wired to a picker yet: the caller must display the exact
//! included/excluded manifest, warn that source may itself contain secrets, and
//! obtain an explicit destination/confirmation *after* preparation. Never scan
//! the profile, credential store, or a remote server; never write a destination
//! from this module.
use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
use std::path::{Component, Path};

/// Keep aligned with project_zip::MAX_ARCHIVE; a stored ZIP includes all headers.
/// The final Android adapter also validates through the actual import reader.
const MAX_ARCHIVE: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 1_000;
const MAX_VISITED: usize = 4_096;
const MAX_PATH: usize = 1_024;
const MAX_DEPTH: usize = 64;
const EOCD: usize = 22;
const UTF8: u16 = 1 << 11;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Selection,
    Storage,
    Changed,
    Size,
    Count,
    UnsafeArchive,
    Empty,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Exclusion {
    Hidden,
    CredentialOrConfig,
    Generated,
    UnsupportedType,
    Link,
    UnsafeName,
    EmptyDirectory,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Included {
    pub path: String,
    pub bytes: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Excluded {
    pub path: String,
    pub reason: Exclusion,
}

/// An immutable snapshot of the bytes previewed. No source path, URI, profile
/// data or credentials are kept. Excluded directories are not traversed; their
/// row represents the whole subtree, not a count of the files inside it.
pub(crate) struct Prepared {
    project: String,
    included: Vec<Included>,
    excluded: Vec<Excluded>,
    archive: Vec<u8>,
}

impl Prepared {
    pub fn project(&self) -> &str { &self.project }
    pub fn included(&self) -> &[Included] { &self.included }
    pub fn excluded(&self) -> &[Excluded] { &self.excluded }
    pub fn archive(&self) -> &[u8] {
        &self.archive
    }
}

// Reject invisible direction overrides and zero-width formatting in names;
// an eventual preview must show a trustworthy filename, not a bidi-spoofed
// extension or a line-break disguise. Other confusable spellings are not a
// secret detector; the final importer also checks normalized collisions.
fn unsafe_display(c: char) -> bool {
    c.is_control() || matches!(c, '\u{00ad}' | '\u{034f}' | '\u{061c}' | '\u{180e}'
        | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
        | '\u{2060}'..='\u{206f}' | '\u{feff}')
}

fn safe_component(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || matches!(name, "." | "..")
        || name.ends_with(['.', ' '])
        || name.chars().any(|c| unsafe_display(c) || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return false;
    }
    !["COM", "LPT"].into_iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(suffix, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        })
    })
}

fn safe_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= MAX_PATH
        && path.split('/').count() <= MAX_DEPTH
        && path.split('/').all(safe_component)
}

// Deliberately conservative. Hidden entries, dependency/build trees, app/project
// configuration and common credential locations are excluded without opening or
// enumerating them. A named source file can still contain an embedded secret:
// the explicit manifest/confirmation must never promise secret-free content.
fn blocked(name: &str) -> Option<Exclusion> {
    if name.starts_with('.') {
        return Some(Exclusion::Hidden);
    }
    let lower = name.to_ascii_lowercase();
    if matches!(lower.as_str(), "node_modules" | "target" | "dist" | "build" | "out"
        | "vendor" | "cache" | "caches" | "logs" | "coverage" | "data" | "tmp" | "temp"
        | "__pycache__" | "venv" | "site-packages" | "gradle" | "bin" | "obj" | "releases") {
        return Some(Exclusion::Generated);
    }
    if lower.split(|c: char| !c.is_ascii_alphanumeric()).any(|part| matches!(
        part, "credential" | "credentials" | "secret" | "secrets" | "token" | "tokens"
            | "key" | "keys" | "password" | "passwords" | "passwd" | "auth" | "keystore"
            | "config" | "configs" | "settings" | "signing" | "passphrase" | "cookie" | "cookies"
            | "oauth" | "bearer" | "ssh" | "certificate" | "certificates"
    )) || ["apikey", "apisecret", "accesstoken", "accesskey", "privatekey", "serviceaccount",
            "service-account", "provider-key", "providerkey", "opencode.json", "opencode.jsonc",
            "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "sshkey", "ssh_key", "ssh-key",
            "clientsecret", "secretkey", "appsecret", "apitoken", "authtoken", "providertoken",
            "refreshtoken", "sessiontoken", "servicetoken", "accesscredential", "clientcredential",
            "dbpassword", "walletpassword", "accountpassword", "passwordfile"]
        .into_iter().any(|pattern| lower.contains(pattern)) {
        return Some(Exclusion::CredentialOrConfig);
    }
    None
}

fn source_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(lower.as_str(), "readme" | "license" | "notice" | "copying" | "makefile" | "dockerfile"
        | "package.json" | "package-lock.json" | "bun.lock" | "cargo.toml" | "cargo.lock"
        | "go.mod" | "go.sum" | "pyproject.toml" | "requirements.txt" | "gemfile" | "gemfile.lock"
        | "pom.xml" | "build.gradle" | "build.gradle.kts" | "tsconfig.json") {
        return true;
    }
    lower.rsplit_once('.').is_some_and(|(_, ext)| matches!(ext,
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "java" | "kt" | "kts"
        | "c" | "cc" | "cpp" | "h" | "hpp" | "cs" | "go" | "swift" | "lua" | "rb" | "php"
        | "sh" | "ps1" | "bat" | "cmd" | "html" | "htm" | "css" | "scss" | "sass" | "less"
        | "vue" | "svelte" | "sql" | "md" | "mdx" | "rst" | "txt" | "svg" | "png" | "jpg"
        | "jpeg" | "webp" | "gif" | "ico" | "ttf" | "otf" | "woff" | "woff2" | "glsl" | "wgsl"
    ))
}

/// Selection must be exactly one visible child of the *trusted app-owned*
/// HOME/projects. No parent/legacy profile, arbitrary descendant or sibling.
fn selection_name<'a>(home: &Path, selected: &'a Path) -> Result<&'a str, Error> {
    if !home.is_absolute() || !selected.is_absolute() || home.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(Error::Selection);
    }
    let projects = home.join("projects");
    let relative = selected.strip_prefix(projects).map_err(|_| Error::Selection)?;
    let mut parts = relative.components();
    let (Some(Component::Normal(name)), None) = (parts.next(), parts.next()) else {
        return Err(Error::Selection);
    };
    let name = name.to_str().ok_or(Error::Selection)?;
    if !safe_component(name) || blocked(name).is_some() {
        return Err(Error::Selection);
    }
    Ok(name)
}

// Pure PKZIP store writer: bounded archive, no ZIP64, no data descriptor,
// fixed DOS date (no local file timestamps), UTF-8 names, CRC32 and two
// matching headers. Do not copy Unix permission bits, links, or extra fields.
const fn crc_table() -> [u32; 256] {
    let mut out = [0; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut bit = 0;
        while bit < 8 {
            c = if c & 1 == 1 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
            bit += 1;
        }
        out[i] = c;
        i += 1;
    }
    out
}
const CRC_TABLE: [u32; 256] = crc_table();
fn crc32(bytes: &[u8]) -> u32 {
    let mut c = !0u32;
    for &byte in bytes {
        c = CRC_TABLE[((c ^ u32::from(byte)) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}
fn u16le(out: &mut Vec<u8>, v: u16) { out.extend_from_slice(&v.to_le_bytes()); }
fn u32le(out: &mut Vec<u8>, v: u32) { out.extend_from_slice(&v.to_le_bytes()); }
fn header(out: &mut Vec<u8>, name_len: u16, crc: u32, size: u32) {
    u16le(out, 20); // PKZIP 2.0
    u16le(out, UTF8);
    u16le(out, 0); // Store
    u16le(out, 0); // time
    u16le(out, 33); // 1980-01-01
    u32le(out, crc);
    u32le(out, size);
    u32le(out, size);
    u16le(out, name_len);
    u16le(out, 0); // extra length
}

struct Builder {
    project: String,
    included: Vec<Included>,
    excluded: Vec<Excluded>,
    seen: BTreeSet<String>,
    visited: usize,
    bytes: Vec<u8>,
    central: Vec<u8>,
}

impl Builder {
    fn new(project: &str) -> Result<Self, Error> {
        if !safe_component(project) || blocked(project).is_some() {
            return Err(Error::Selection);
        }
        Ok(Self {
            project: project.to_owned(), included: Vec::new(), excluded: Vec::new(),
            seen: BTreeSet::new(), visited: 0, bytes: Vec::new(), central: Vec::new(),
        })
    }
    fn name(&self, relative: &str) -> String {
        format!("{}/{}", self.project, relative)
    }
    fn budget(&self, relative: &str) -> Result<usize, Error> {
        if self.included.len() >= MAX_FILES {
            return Err(Error::Count);
        }
        let name = self.name(relative);
        if !safe_path(&name) || !relative.split('/').all(|part| blocked(part).is_none())
            || !relative.rsplit('/').next().is_some_and(source_file) {
            return Err(Error::UnsafeArchive);
        }
        // Every offset is bounded by the same archive cap before conversion.
        let overhead = self.bytes.len() + self.central.len() + 30 + 46 + 2 * name.len() + EOCD;
        MAX_ARCHIVE.checked_sub(overhead).ok_or(Error::Size)
    }
    fn skip(&mut self, path: String, reason: Exclusion) {
        self.excluded.push(Excluded { path, reason });
    }
    fn add(&mut self, relative: String, data: &[u8]) -> Result<(), Error> {
        if data.len() > self.budget(&relative)? {
            return Err(Error::Size);
        }
        let name = self.name(&relative);
        if !self.seen.insert(name.to_lowercase()) {
            return Err(Error::UnsafeArchive);
        }
        let n = name.len() as u16;
        let size = data.len() as u32;
        let crc = crc32(data);
        let offset = self.bytes.len() as u32;
        u32le(&mut self.bytes, 0x0403_4b50);
        header(&mut self.bytes, n, crc, size);
        self.bytes.extend_from_slice(name.as_bytes());
        self.bytes.extend_from_slice(data);

        u32le(&mut self.central, 0x0201_4b50);
        u16le(&mut self.central, 20); // made by DOS; no Unix ownership bits
        header(&mut self.central, n, crc, size);
        self.central.extend_from_slice(&[0; 10]); // comment length, disk, attributes
        u32le(&mut self.central, offset);
        self.central.extend_from_slice(name.as_bytes());
        self.included.push(Included { path: relative, bytes: data.len() });
        Ok(())
    }
    fn finish(mut self) -> Result<Prepared, Error> {
        if self.included.is_empty() { return Err(Error::Empty); }
        let offset = self.bytes.len() as u32;
        let size = self.central.len() as u32;
        let count = self.included.len() as u16;
        self.bytes.append(&mut self.central);
        u32le(&mut self.bytes, 0x0605_4b50);
        u16le(&mut self.bytes, 0); u16le(&mut self.bytes, 0);
        u16le(&mut self.bytes, count); u16le(&mut self.bytes, count);
        u32le(&mut self.bytes, size); u32le(&mut self.bytes, offset);
        u16le(&mut self.bytes, 0);
        if self.bytes.len() > MAX_ARCHIVE { return Err(Error::Size); }
        Ok(Prepared { project: self.project, included: self.included,
            excluded: self.excluded, archive: self.bytes })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Directory,
    Regular(u64),
    Link,
    Other,
}

/// The walker is shared by the device implementation and deterministic fixture.
/// Implementations must pin directories, check identity and never follow a child
/// link. Stat/read errors abort the entire snapshot; there is no "partial OK".
trait Directory: Sized {
    type Info;
    fn names(&self, remaining: usize) -> Result<Vec<OsString>, Error>;
    fn stat(&self, name: &OsStr) -> Result<Self::Info, Error>;
    fn kind(info: &Self::Info) -> Kind;
    fn enter(&self, name: &OsStr, expected: &Self::Info) -> Result<Self, Error>;
    fn read(&self, name: &OsStr, expected: &Self::Info, cap: usize) -> Result<Vec<u8>, Error>;
    fn recheck(&self, name: &OsStr, expected: &Self::Info) -> Result<(), Error>;
    fn unchanged(&self) -> Result<(), Error>;
    fn import_path(path: &str) -> bool;
}

fn joined(prefix: &str, name: &str) -> String {
    if prefix.is_empty() { name.to_owned() } else { format!("{prefix}/{name}") }
}

fn walk<D: Directory>(dir: &D, prefix: &str, builder: &mut Builder) -> Result<(), Error> {
    let remaining = MAX_VISITED - builder.visited;
    let mut names = dir.names(remaining)?;
    if names.len() > remaining { return Err(Error::Count); }
    builder.visited += names.len();
    names.sort();
    for raw in names {
        let Some(name) = raw.to_str().filter(|name| safe_component(name)) else {
            builder.skip(joined(prefix, "[unsafe name]"), Exclusion::UnsafeName);
            continue;
        };
        let relative = joined(prefix, name);
        let archive_name = builder.name(&relative);
        if !safe_path(&archive_name) || !D::import_path(&archive_name) {
            // Do not display an oversized, control-character or invalid name.
            builder.skip(joined(prefix, "[unsafe path]"), Exclusion::UnsafeName);
            continue;
        }
        if let Some(reason) = blocked(name) {
            // This row represents an entire excluded subtree without inspecting it.
            builder.skip(relative, reason);
            continue;
        }
        let info = dir.stat(&raw)?;
        match D::kind(&info) {
            Kind::Directory => {
                let child = dir.enter(&raw, &info)?;
                let before = (builder.included.len(), builder.excluded.len());
                walk(&child, &relative, builder)?;
                dir.recheck(&raw, &info)?;
                if before == (builder.included.len(), builder.excluded.len()) {
                    builder.skip(relative, Exclusion::EmptyDirectory);
                }
            }
            Kind::Regular(size) if source_file(name) => {
                let budget = builder.budget(&relative)?;
                if size > budget as u64 { return Err(Error::Size); }
                let data = dir.read(&raw, &info, budget)?;
                if data.len() as u64 != size { return Err(Error::Changed); }
                dir.recheck(&raw, &info)?;
                builder.add(relative, &data)?;
            }
            Kind::Link => builder.skip(relative, Exclusion::Link),
            Kind::Regular(_) | Kind::Other => builder.skip(relative, Exclusion::UnsupportedType),
        }
    }
    dir.unchanged()
}

fn snapshot<D: Directory>(root: &D, project: &str) -> Result<Prepared, Error> {
    let mut builder = Builder::new(project)?;
    walk(root, "", &mut builder)?;
    builder.finish()
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use std::fs::{self, File, Metadata, OpenOptions};
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::path::PathBuf;

    // Compare identity, type, link count, content size, mtime and ctime. Atime
    // is deliberately excluded: reading the file itself may update it.
    #[derive(Debug, PartialEq, Eq)]
    struct Stamp {
        kind: Kind,
        dev: u64,
        ino: u64,
        mode: u32,
        links: u64,
        size: u64,
        mtime: (i64, i64),
        ctime: (i64, i64),
    }
    impl Stamp {
        fn from(meta: Metadata) -> Self {
            let kind = if meta.file_type().is_symlink() || (meta.is_file() && meta.nlink() != 1) {
                Kind::Link
            } else if meta.is_dir() {
                Kind::Directory
            } else if meta.is_file() {
                Kind::Regular(meta.len())
            } else {
                Kind::Other
            };
            Self { kind, dev: meta.dev(), ino: meta.ino(), mode: meta.mode(), links: meta.nlink(),
                size: meta.size(), mtime: (meta.mtime(), meta.mtime_nsec()),
                ctime: (meta.ctime(), meta.ctime_nsec()) }
        }
        fn path(path: &Path) -> Result<Self, Error> {
            fs::symlink_metadata(path).map(Self::from).map_err(|_| Error::Storage)
        }
        fn file(file: &File) -> Result<Self, Error> {
            file.metadata().map(Self::from).map_err(|_| Error::Storage)
        }
    }

    fn open(path: &Path, expected: &Stamp, directory: bool) -> Result<File, Error> {
        if (directory && expected.kind != Kind::Directory)
            || (!directory && !matches!(expected.kind, Kind::Regular(_))) {
            return Err(Error::Changed);
        }
        let flags = libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
            | if directory { libc::O_DIRECTORY } else { 0 };
        // Open the FINAL child without following a link. Its parent is already
        // held open by the directory descriptor, never a re-resolved user path.
        let file = OpenOptions::new().read(true).custom_flags(flags)
            .open(path).map_err(|_| Error::Changed)?;
        if Stamp::file(&file)? != *expected { return Err(Error::Changed); }
        Ok(file)
    }

    struct HeldDirectory { file: File, original: Stamp }
    impl HeldDirectory {
        fn new(path: &Path, expected: Stamp) -> Result<Self, Error> {
            Ok(Self { file: open(path, &expected, true)?, original: expected })
        }
        fn path(&self) -> PathBuf {
            PathBuf::from(format!("/proc/self/fd/{}", self.file.as_raw_fd()))
        }
        fn child(&self, name: &OsStr) -> Result<PathBuf, Error> {
            // Defense in depth: no slash, traversal, or non-UTF8 components
            // can be appended even if a future scanner calls this directly.
            let name = name.to_str().filter(|name| safe_component(name)).ok_or(Error::UnsafeArchive)?;
            Ok(self.path().join(name))
        }
        fn child_dir(&self, name: &OsStr) -> Result<Self, Error> {
            let path = self.child(name)?;
            let expected = Stamp::path(&path)?;
            if expected.dev != self.original.dev { return Err(Error::Changed); }
            Self::new(&path, expected)
        }
    }

    impl Directory for HeldDirectory {
        type Info = Stamp;
        fn names(&self, remaining: usize) -> Result<Vec<OsString>, Error> {
            let mut names = Vec::new();
            for entry in fs::read_dir(self.path()).map_err(|_| Error::Storage)? {
                if names.len() >= remaining { return Err(Error::Count); }
                names.push(entry.map_err(|_| Error::Storage)?.file_name());
            }
            Ok(names)
        }
        fn stat(&self, name: &OsStr) -> Result<Stamp, Error> {
            let info = Stamp::path(&self.child(name)?)?;
            if info.dev != self.original.dev { return Err(Error::Changed); }
            Ok(info)
        }
        fn kind(info: &Stamp) -> Kind { info.kind }
        fn enter(&self, name: &OsStr, expected: &Stamp) -> Result<Self, Error> {
            // Re-read and compare before opening, then fstat the actual opened handle.
            let path = self.child(name)?;
            let actual = Stamp::path(&path)?;
            if actual != *expected || actual.dev != self.original.dev { return Err(Error::Changed); }
            Self::new(&path, actual)
        }
        fn read(&self, name: &OsStr, expected: &Stamp, cap: usize) -> Result<Vec<u8>, Error> {
            let Kind::Regular(size) = expected.kind else { return Err(Error::Changed); };
            if size > cap as u64 { return Err(Error::Size); }
            if expected.dev != self.original.dev { return Err(Error::Changed); }
            let mut file = open(&self.child(name)?, expected, false)?;
            // Read no more than the expected amount + one byte, even if an
            // untrusted project file grows after its size check.
            let mut bytes = Vec::new();
            (&mut file).take(size + 1).read_to_end(&mut bytes).map_err(|_| Error::Storage)?;
            if bytes.len() as u64 != size || Stamp::file(&file)? != *expected {
                return Err(Error::Changed);
            }
            Ok(bytes)
        }
        fn recheck(&self, name: &OsStr, expected: &Stamp) -> Result<(), Error> {
            if Stamp::path(&self.child(name)?)? != *expected { return Err(Error::Changed); }
            Ok(())
        }
        fn unchanged(&self) -> Result<(), Error> {
            if Stamp::file(&self.file)? != self.original { return Err(Error::Changed); }
            Ok(())
        }
        fn import_path(path: &str) -> bool {
            browser_extensions::zip::entry_path(path)
                .is_some_and(|parts| parts.join("/") == path)
        }
    }

    pub(super) fn prepare(home: &Path, selected: &Path) -> Result<Prepared, Error> {
        let name = selection_name(home, selected)?;
        // HOME originates from the app's canonical filesDir at startup. Hold
        // that descriptor, its projects child, and the selected project while
        // traversing; no profile sibling is opened or inspected.
        let root = HeldDirectory::new(home, Stamp::path(home)?)?;
        let projects = root.child_dir(OsStr::new("projects"))?;
        let project = projects.child_dir(OsStr::new(name))?;
        let prepared = snapshot(&project, name)?;
        projects.recheck(OsStr::new(name), &project.original)?;
        root.recheck(OsStr::new("projects"), &projects.original)?;
        if Stamp::path(home)? != root.original { return Err(Error::Changed); }

        // Reuse the production ZIP importer's actual central/local header,
        // Unicode collision and portability checks before exposing any bytes.
        let entries = browser_extensions::zip::read_zip(prepared.archive())
            .ok_or(Error::UnsafeArchive)?;
        if entries.len() != prepared.included.len() { return Err(Error::UnsafeArchive); }
        for (entry, file) in entries.iter().zip(&prepared.included) {
            let end = entry.data_start.checked_add(entry.compressed).ok_or(Error::UnsafeArchive)?;
            if entry.directory || entry.method != 0 || entry.segments.join("/") != format!("{name}/{}", file.path)
                || entry.size != file.bytes as u64 || entry.compressed != file.bytes
                || !prepared.archive().get(entry.data_start..end).is_some_and(|body| rune_deflate::crc32(body) == entry.crc32) {
                return Err(Error::UnsafeArchive);
            }
        }
        Ok(prepared)
    }

    #[cfg(test)]
    mod device_tests {
        use super::*;

        // For the future disposable Android test gate. The host cannot run
        // Android descriptor or importer code; this is metadata-checked only
        // until that gate explicitly runs the fixture in its own scratch cwd.
        #[test]
        fn actual_descriptors_and_import_reader_reject_links_and_a_replaced_file() {
            use std::os::unix::fs::symlink;
            let home = std::env::current_dir().unwrap().join("android-export-fixture");
            fs::create_dir(&home).unwrap();
            let projects = home.join("projects");
            fs::create_dir(&projects).unwrap();
            let selected = projects.join("Проект");
            fs::create_dir(&selected).unwrap();
            fs::write(selected.join("main.rs"), "fn main() {}").unwrap();
            fs::write(selected.join(".env"), "SYNTHETIC-EXCLUDED-CREDENTIAL").unwrap();
            let outside = home.join("outside.txt");
            fs::write(&outside, "SYNTHETIC-OUTSIDE-FIXTURE").unwrap();
            symlink(&outside, selected.join("alias.txt")).unwrap();
            fs::hard_link(&outside, selected.join("hardlink.txt")).unwrap();
            let outside_dir = home.join("private-fixture");
            fs::create_dir(&outside_dir).unwrap();
            fs::write(outside_dir.join("private.txt"), "SYNTHETIC-OUTSIDE-FIXTURE").unwrap();
            symlink(&outside_dir, selected.join("alias-dir")).unwrap();

            let result = prepare(&home, &selected).unwrap();
            assert_eq!(result.project(), "Проект");
            assert_eq!(result.included(), [Included { path: "main.rs".into(), bytes: 12 }]);
            assert_eq!(result.excluded().len(), 4);
            for name in ["alias.txt", "hardlink.txt", "alias-dir"] {
                assert!(result.excluded().iter().any(|entry| entry.path == name && entry.reason == Exclusion::Link));
            }
            for marker in ["SYNTHETIC-OUTSIDE-FIXTURE", "SYNTHETIC-EXCLUDED-CREDENTIAL"] {
                assert!(!result.archive().windows(marker.len()).any(|bytes| bytes == marker.as_bytes()));
            }
            assert!(matches!(prepare(&home, &projects), Err(Error::Selection)));
            assert!(matches!(prepare(&home, &outside_dir), Err(Error::Selection)));

            // Use the real descriptor and no-follow opener, not a mock stat:
            // a previously regular child must never be followed if replaced
            // by a symlink, another inode, or an unexpected hard link.
            let held = HeldDirectory::new(&selected, Stamp::path(&selected).unwrap()).unwrap();
            let name = OsStr::new("main.rs");
            let info = held.stat(name).unwrap();
            fs::rename(selected.join(name), selected.join("old.rs")).unwrap();
            symlink(&outside, selected.join(name)).unwrap();
            assert!(matches!(held.read(name, &info, 1_024), Err(Error::Changed)));
            fs::remove_file(selected.join(name)).unwrap();
            fs::write(selected.join(name), "fn main() {}").unwrap();
            assert!(matches!(held.read(name, &info, 1_024), Err(Error::Changed)));
            let current = held.stat(name).unwrap();
            fs::hard_link(selected.join(name), selected.join("new-hardlink.rs")).unwrap();
            assert!(matches!(held.read(name, &current, 1_024), Err(Error::Changed)));
        }
    }
}

/// Future Android UI must pass the canonical app-owned HOME, never a caller-
/// chosen home directory. This returns verified bytes only, no destination I/O.
#[cfg(target_os = "android")]
pub(crate) fn prepare(home: &Path, selected: &Path) -> Result<Prepared, Error> {
    android::prepare(home, selected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    #[derive(Clone)]
    enum Node {
        Dir(BTreeMap<OsString, Node>),
        File(Vec<u8>),
        Link,
        Other,
        Changed,
    }
    impl Node {
        fn dir<const N: usize>(entries: [(&str, Node); N]) -> Self {
            Self::Dir(entries.into_iter().map(|(name, node)| (name.into(), node)).collect())
        }
        fn file(text: &str) -> Self { Self::File(text.as_bytes().to_vec()) }
    }
    #[derive(Clone)]
    struct Fixture {
        tree: Node,
        prefix: String,
        opened: Arc<Mutex<Vec<String>>>,
        inspected: Arc<Mutex<Vec<String>>>,
    }
    impl Fixture {
        fn new(tree: Node) -> Self {
            Self { tree, prefix: String::new(), opened: Arc::new(Mutex::new(Vec::new())),
                inspected: Arc::new(Mutex::new(Vec::new())) }
        }
        fn record(&self, name: &OsStr) -> String { joined(&self.prefix, name.to_str().unwrap()) }
    }
    impl Directory for Fixture {
        type Info = Node;
        fn names(&self, remaining: usize) -> Result<Vec<OsString>, Error> {
            let Node::Dir(entries) = &self.tree else { return Err(Error::Storage); };
            if entries.len() > remaining { return Err(Error::Count); }
            Ok(entries.keys().cloned().collect())
        }
        fn stat(&self, name: &OsStr) -> Result<Node, Error> {
            self.inspected.lock().unwrap().push(self.record(name));
            let Node::Dir(entries) = &self.tree else { return Err(Error::Storage); };
            entries.get(name).cloned().ok_or(Error::Changed)
        }
        fn kind(node: &Node) -> Kind {
            match node {
                Node::Dir(_) => Kind::Directory,
                Node::File(data) => Kind::Regular(data.len() as u64),
                Node::Link => Kind::Link,
                Node::Other => Kind::Other,
                Node::Changed => Kind::Regular(3),
            }
        }
        fn enter(&self, name: &OsStr, expected: &Node) -> Result<Self, Error> {
            self.opened.lock().unwrap().push(self.record(name));
            Ok(Self { tree: expected.clone(), prefix: self.record(name), opened: self.opened.clone(),
                inspected: self.inspected.clone() })
        }
        fn read(&self, name: &OsStr, expected: &Node, cap: usize) -> Result<Vec<u8>, Error> {
            self.opened.lock().unwrap().push(self.record(name));
            match expected {
                Node::File(data) if data.len() <= cap => Ok(data.clone()),
                _ => Err(Error::Changed),
            }
        }
        fn recheck(&self, _: &OsStr, _: &Node) -> Result<(), Error> { Ok(()) }
        fn unchanged(&self) -> Result<(), Error> { Ok(()) }
        fn import_path(path: &str) -> bool { safe_path(path) }
    }

    #[test]
    fn only_a_direct_visible_project_child_and_portable_names() {
        let home = std::env::current_dir().unwrap().join("fixture-home");
        let project = home.join("projects/Проект");
        assert_eq!(selection_name(&home, &project), Ok("Проект"));
        for bad in [home.clone(), home.join("projects"), home.join("projects/Project/src"),
            home.join("projects/../profile"), home.join("projects/.hidden"), home.join("projects/credentials"), home.join("projects/spoof\u{202e}txt"),
            home.join("other/Project"), Path::new("relative").to_owned()] {
            assert_eq!(selection_name(&home, &bad), Err(Error::Selection));
        }
        for bad in ["..", ".", "CON.txt", "COM¹", "a\\b", "a/b", "a:b", "name.", "name ", "a\u{0007}b"] {
            assert!(!safe_component(bad), "{bad:?}");
        }
        for mark in ['\u{061c}', '\u{200e}', '\u{200f}', '\u{2028}', '\u{2029}', '\u{202a}',
            '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}', '\u{2066}', '\u{2067}', '\u{2068}',
            '\u{2069}', '\u{feff}', '\u{200b}', '\u{200c}', '\u{200d}', '\u{2060}'] {
            assert!(!safe_component(&format!("readme{mark}.txt")));
        }
        assert!(!safe_path(&"a/".repeat(MAX_DEPTH)));
        assert!(!safe_path(&"a".repeat(256)));
    }

    #[test]
    fn source_manifest_excludes_private_subtrees_links_special_and_unsupported_files() {
        let secret = Node::file("TEST-ONLY-UNREADABLE-CREDENTIAL");
        let tree = Fixture::new(Node::dir([
            ("README.md", Node::file("# Demo")),
            ("Cargo.toml", Node::file("[package]")),
            ("src", Node::dir([("Привет.rs", Node::file("fn main() {}")), ("empty.txt", Node::file(""))])),
            (".git", Node::dir([("config", secret.clone())])),
            (".env", secret.clone()),
            (".opencode", Node::dir([("auth.json", secret.clone())])),
            ("node_modules", Node::dir([("dep.js", secret.clone())])),
            ("credentials", Node::dir([("secret.txt", secret.clone())])),
            ("ProviderKey.txt", secret.clone()),
            ("clientSecret.ts", secret.clone()),
            ("secretKey.ts", secret.clone()),
            ("apiToken.ts", secret.clone()),
            ("readme\u{202e}.txt", secret.clone()),
            ("config.json", secret.clone()),
            ("signing.pem", secret.clone()),
            ("Notes.db", secret.clone()),
            ("link.rs", Node::Link),
            ("hardlink.md", Node::Link),
            ("special.txt", Node::Other),
            ("bad:name.txt", secret),
            ("empty", Node::dir([])),
        ]));
        let result = snapshot(&tree, "Проект").unwrap();
        assert_eq!(result.project(), "Проект");
        assert_eq!(result.included().iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            ["Cargo.toml", "README.md", "src/empty.txt", "src/Привет.rs"]);
        assert_eq!(result.excluded().len(), 18);
        assert!(result.excluded.iter().any(|e| e.path == "link.rs" && e.reason == Exclusion::Link));
        assert!(result.excluded.iter().any(|e| e.path == "hardlink.md" && e.reason == Exclusion::Link));
        assert!(result.excluded.iter().any(|e| e.path == "empty" && e.reason == Exclusion::EmptyDirectory));
        assert!(result.excluded.iter().any(|e| e.reason == Exclusion::UnsafeName));
        let inspected = tree.inspected.lock().unwrap();
        for blocked_path in [".git", ".env", ".opencode", "node_modules", "credentials", "ProviderKey.txt",
            "clientSecret.ts", "secretKey.ts", "apiToken.ts", "readme\u{202e}.txt", "config.json",
            "signing.pem", "bad:name.txt"] {
            assert!(!inspected.iter().any(|path| path.starts_with(blocked_path)));
        }
        let opened = tree.opened.lock().unwrap();
        assert_eq!(&*opened, &["Cargo.toml", "README.md", "empty", "src", "src/empty.txt", "src/Привет.rs"]);
        assert!(!result.archive().windows(b"TEST-ONLY-UNREADABLE-CREDENTIAL".len())
            .any(|bytes| bytes == b"TEST-ONLY-UNREADABLE-CREDENTIAL"));
        // Test harness invokes this only with an isolated scratch cwd.
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open("fixture.zip").unwrap();
        file.write_all(result.archive()).unwrap();
    }

    #[test]
    fn fail_closed_on_change_only_excluded_or_case_collision() {
        let changed = Fixture::new(Node::dir([("readme.md", Node::Changed)]));
        assert!(matches!(snapshot(&changed, "Project"), Err(Error::Changed)));
        let only_excluded = Fixture::new(Node::dir([(".env", Node::file("synthetic"))]));
        assert!(matches!(snapshot(&only_excluded, "Project"), Err(Error::Empty)));
        let mut builder = Builder::new("Project").unwrap();
        builder.add("A.ts".into(), b"a").unwrap();
        assert_eq!(builder.add("a.ts".into(), b"b"), Err(Error::UnsafeArchive));
        assert_eq!(builder.add("../outside.ts".into(), b"x"), Err(Error::UnsafeArchive));
        assert_eq!(builder.add("secret.txt".into(), b"x"), Err(Error::UnsafeArchive));
    }

    #[test]
    fn exact_archive_byte_cap_includes_all_headers_and_count_caps() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        let mut builder = Builder::new("Project").unwrap();
        let limit = builder.budget("file.rs").unwrap();
        let bytes = vec![b'x'; limit + 1];
        assert_eq!(builder.add("file.rs".into(), &bytes), Err(Error::Size));
        assert!(builder.included.is_empty());
        builder.add("file.rs".into(), &bytes[..limit]).unwrap();
        assert_eq!(builder.finish().unwrap().archive().len(), MAX_ARCHIVE);
        let mut builder = Builder::new("Count").unwrap();
        for n in 0..MAX_FILES { builder.add(format!("file-{n}.rs"), b"").unwrap(); }
        assert_eq!(builder.add("extra.rs".into(), b""), Err(Error::Count));
        let too_many = Node::Dir((0..=MAX_VISITED).map(|i| (format!("f-{i}.rs").into(), Node::file(""))).collect());
        assert!(matches!(snapshot(&Fixture::new(too_many), "Project"), Err(Error::Count)));
    }
}
