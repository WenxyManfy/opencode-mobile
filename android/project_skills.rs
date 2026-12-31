#![forbid(unsafe_code)]

// Android-only, read-only inspector. The caller must separately authenticate the
// embedded server and bind the result to the explicitly selected project/page.
// No configuration parsing, supporting-file discovery, skill registration, or execution.
use std::fmt;

const LIMIT: usize = 16 * 1024;
const MAX_ENTRIES: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Request { List, Read(String) }

#[derive(Clone, PartialEq, Eq)]
pub enum Payload {
    Names(Vec<String>),
    Text { name: String, text: String },
}

// Settings replies can be debug-logged. Never include a project's untrusted text.
impl fmt::Debug for Payload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Names(names) => f.debug_struct("Names").field("count", &names.len()).finish(),
            Self::Text { text, .. } => f.debug_struct("Text").field("bytes", &text.len()).finish(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure { Unavailable, Outside, Missing, TooLarge, Invalid, Changed }
pub type Outcome = Result<Payload, Failure>;

fn component(value: &str) -> bool {
    !value.is_empty() && value != "." && value != ".."
        && !value.chars().any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

fn absolute(value: &str) -> bool {
    value.starts_with('/') && value[1..].split('/').all(component)
}

pub(crate) fn project_name<'a>(home: &str, directory: &'a str) -> Option<&'a str> {
    if !absolute(home) || !absolute(directory) { return None; }
    let name = directory.strip_prefix(home)?.strip_prefix("/projects/")?;
    component(name).then_some(name)
}

fn slug(name: &str) -> bool {
    let edge = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let bytes = name.as_bytes();
    !bytes.is_empty() && bytes.len() <= 64
        && edge(bytes[0]) && edge(bytes[bytes.len()-1])
        && bytes.iter().all(|&b| edge(b) || b == b'-' || b == b'_')
}

fn text(bytes: Vec<u8>) -> Result<String, Failure> {
    if bytes.len() > LIMIT { return Err(Failure::TooLarge); }
    let value = String::from_utf8(bytes).map_err(|_| Failure::Invalid)?;
    if value.chars().any(|c| (c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        return Err(Failure::Invalid);
    }
    Ok(value)
}

#[cfg(any(target_os = "android", target_os = "linux"))]
mod native {
    use super::*;
    use std::{fs::{File, Metadata}, io::Read, os::unix::fs::MetadataExt};
    use rustix::{fs::{self, AtFlags, Dir, FileType, Mode, OFlags}, io::Errno};

    fn os_error(error: Errno) -> Failure {
        if error == Errno::NOENT { Failure::Missing } else { Failure::Outside }
    }

    fn open_dir_at(parent: &File, name: &str) -> Result<File, Failure> {
        if !component(name) { return Err(Failure::Outside); }
        fs::openat(parent, name, OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::DIRECTORY,
            Mode::empty()).map(File::from).map_err(os_error)
    }

    fn open_absolute(home: &str) -> Result<File, Failure> {
        if !absolute(home) { return Err(Failure::Outside); }
        // Traverse from '/' through held descriptors, never through an attacker-chosen
        // symlink, including HOME's ancestors. HOME is set by the Android launcher.
        let mut current = File::from(fs::open("/", OFlags::PATH | OFlags::CLOEXEC
            | OFlags::NOFOLLOW | OFlags::DIRECTORY, Mode::empty()).map_err(os_error)?);
        for component in home[1..].split('/') {
            current = open_dir_at(&current, component)?;
        }
        Ok(current)
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Identity { dev: u64, ino: u64, uid: u32 }
    impl Identity {
        fn from(meta: &Metadata) -> Self {
            Self { dev: meta.dev(), ino: meta.ino(), uid: meta.uid() }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Stamp {
        identity: Identity, size: u64, links: u64,
        modified: (i64, i64), changed: (i64, i64),
    }

    fn metadata(file: &File) -> Result<Metadata, Failure> {
        file.metadata().map_err(|_| Failure::Outside)
    }
    fn check_dir(file: &File, owner: Identity) -> Result<Identity, Failure> {
        let meta = metadata(file)?;
        let id = Identity::from(&meta);
        if !meta.is_dir() || id.dev != owner.dev || id.uid != owner.uid {
            return Err(Failure::Outside);
        }
        Ok(id)
    }
    fn check_file(meta: &Metadata, owner: Identity) -> Result<Stamp, Failure> {
        let id = Identity::from(meta);
        if !meta.is_file() || meta.nlink() != 1 || id.dev != owner.dev || id.uid != owner.uid {
            return Err(Failure::Outside);
        }
        if meta.len() > LIMIT as u64 { return Err(Failure::TooLarge); }
        Ok(Stamp { identity: id, size: meta.len(), links: meta.nlink(),
            modified: (meta.mtime(), meta.mtime_nsec()), changed: (meta.ctime(), meta.ctime_nsec()) })
    }
    fn entry_stamp(dir: &File, owner: Identity) -> Result<Stamp, Failure> {
        let raw = fs::statat(dir, "SKILL.md", AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
        let id = Identity { dev: raw.st_dev as u64, ino: raw.st_ino as u64, uid: raw.st_uid as u32 };
        if FileType::from_raw_mode(raw.st_mode) != FileType::RegularFile || raw.st_nlink != 1
            || id.dev != owner.dev || id.uid != owner.uid || raw.st_size < 0 {
            return Err(Failure::Outside);
        }
        if raw.st_size as u64 > LIMIT as u64 { return Err(Failure::TooLarge); }
        Ok(Stamp { identity: id, size: raw.st_size as u64, links: raw.st_nlink as u64,
            modified: (raw.st_mtime as i64, raw.st_mtime_nsec as i64),
            changed: (raw.st_ctime as i64, raw.st_ctime_nsec as i64) })
    }

    struct Scope { owner: Identity, directory: Identity, dir: File }
    fn scope(home: &str, directory: &str) -> Result<Scope, Failure> {
        let name = project_name(home, directory).ok_or(Failure::Outside)?;
        let mut dir = open_absolute(home)?;
        let owner = Identity::from(&metadata(&dir)?);
        if owner.uid != rustix::process::geteuid().as_raw() { return Err(Failure::Outside); }
        for part in ["projects", name, ".opencode", "skills"] {
            dir = open_dir_at(&dir, part)?;
            check_dir(&dir, owner)?;
        }
        Ok(Scope { owner, directory: check_dir(&dir, owner)?, dir })
    }
    fn same_scope(home: &str, directory: &str, old: &Scope) -> Result<Scope, Failure> {
        let fresh = scope(home, directory).map_err(|_| Failure::Changed)?;
        if fresh.owner != old.owner || fresh.directory != old.directory {
            return Err(Failure::Changed);
        }
        Ok(fresh)
    }

    pub(super) fn inspect(home: &str, directory: &str, request: Request) -> Outcome {
        let root = scope(home, directory)?;
        match request {
            Request::List => {
                let mut names = Vec::new();
                // Obtain a readable iterator from the already-held directory fd.
                // No /proc path or project-provided path is followed.
                let listing = File::from(fs::openat(&root.dir, ".", OFlags::RDONLY
                    | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::DIRECTORY | OFlags::NONBLOCK,
                    Mode::empty()).map_err(os_error)?);
                if check_dir(&listing, root.owner)? != root.directory { return Err(Failure::Changed); }
                let entries = Dir::read_from(&listing).map_err(os_error)?;
                let mut count = 0;
                for entry in entries {
                    let entry = entry.map_err(os_error)?;
                    let name = entry.file_name();
                    if matches!(name.to_bytes(), b"." | b"..") { continue; }
                    count += 1;
                    if count > MAX_ENTRIES { return Err(Failure::TooLarge); }
                    let Some(name) = name.to_str().ok().filter(|n| slug(n)) else { continue; };
                    let Ok(dir) = open_dir_at(&root.dir, name) else { continue; };
                    if check_dir(&dir, root.owner).is_ok() && entry_stamp(&dir, root.owner).is_ok() {
                        names.push(name.to_owned());
                    }
                }
                same_scope(home, directory, &root)?;
                names.sort_unstable();
                Ok(Payload::Names(names))
            }
            Request::Read(name) => {
                if !slug(&name) { return Err(Failure::Outside); }
                let dir = open_dir_at(&root.dir, &name)?;
                let dir_id = check_dir(&dir, root.owner)?;
                let before = entry_stamp(&dir, root.owner)?;
                let mut file = File::from(fs::openat(&dir, "SKILL.md", OFlags::RDONLY
                    | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
                    Mode::empty()).map_err(os_error)?);
                if check_file(&metadata(&file)?, root.owner)? != before { return Err(Failure::Changed); }
                let mut bytes = Vec::new();
                (&mut file).take((LIMIT + 1) as u64).read_to_end(&mut bytes).map_err(|_| Failure::Outside)?;
                let after = check_file(&metadata(&file)?, root.owner)?;
                let fresh = same_scope(home, directory, &root)?;
                let fresh_dir = open_dir_at(&fresh.dir, &name).map_err(|_| Failure::Changed)?;
                if before != after || bytes.len() as u64 != before.size ||
                    check_dir(&fresh_dir, fresh.owner)? != dir_id ||
                    entry_stamp(&fresh_dir, fresh.owner)? != before {
                    return Err(Failure::Changed);
                }
                Ok(Payload::Text { name, text: text(bytes)? })
            }
        }
    }
}

#[cfg(any(target_os = "android", target_os = "linux"))]
pub fn inspect(home: &str, directory: &str, request: Request) -> Outcome {
    native::inspect(home, directory, request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_shape_and_slug() {
        let home = "/data/data/dev.ocmobile.app.preview/files";
        assert_eq!(project_name(home, &format!("{home}/projects/Мой проект")), Some("Мой проект"));
        for tail in ["projects", "projects/", "projects/../config", "projects/./x",
            "projects/a/b", "projects/a\\b", "projects/a/", "projects//a", "config/a",
            "projects-bak/a", "projects/a\0b"] {
            assert!(project_name(home, &format!("{home}/{tail}")).is_none(), "{tail}");
        }
        assert!(project_name(home, "/other/projects/a").is_none());
        assert!(project_name(home, &format!("{home}-old/projects/a")).is_none());
        assert!(project_name("/a/../b", "/a/../b/projects/a").is_none());
        for ok in ["a", "skill-1", "abc_def", "0"] { assert!(slug(ok)); }
        for bad in ["", ".", "..", "A", "a/b", "a\\b", "-a", "a_", "a\0b", "а"] {
            assert!(!slug(bad), "{bad}");
        }
        assert!(slug(&"a".repeat(64)));
        assert!(!slug(&"a".repeat(65)));
    }

    #[test]
    fn utf8_limit_and_redacted_debug() {
        assert_eq!(text("Навык 🏕️\n\t".as_bytes().to_vec()).unwrap(), "Навык 🏕️\n\t");
        assert_eq!(text(vec![b'x'; LIMIT]).unwrap().len(), LIMIT);
        assert_eq!(text(vec![b'x'; LIMIT + 1]), Err(Failure::TooLarge));
        for bad in [vec![0xff], b"a\0b".to_vec(), b"x\x1by".to_vec(), "x\u{202e}y".as_bytes().to_vec()] {
            assert_eq!(text(bad), Err(Failure::Invalid));
        }
        let payload = Payload::Text { name: "private-name".into(), text: "private-body".into() };
        let printed = format!("{payload:?}");
        assert!(!printed.contains("private-name") && !printed.contains("private-body"));
    }

    // Runs on Unix with the same descriptor-based implementation as Android.
    #[cfg(any(target_os = "android", target_os = "linux"))]
    #[test]
    fn actual_filesystem_boundaries() {
        use std::{fs, os::unix::fs::symlink};
        let home = std::env::temp_dir().join(format!("ocm-skill-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&home).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
        let _cleanup = Cleanup(home.clone());
        let project = home.join("projects/example");
        let root = project.join(".opencode/skills");
        let good = root.join("good");
        fs::create_dir_all(&good).unwrap();
        fs::write(good.join("SKILL.md"), "# Safe fixture\n").unwrap();
        fs::write(good.join("scripts.sh"), "must never be opened").unwrap();
        let outside = home.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("SKILL.md"), "outside").unwrap();
        symlink(&outside, root.join("dir-link")).unwrap();
        for name in ["file-link", "hard-link", "bad", "big"] { fs::create_dir(root.join(name)).unwrap(); }
        symlink(outside.join("SKILL.md"), root.join("file-link/SKILL.md")).unwrap();
        fs::hard_link(outside.join("SKILL.md"), root.join("hard-link/SKILL.md")).unwrap();
        fs::write(root.join("bad/SKILL.md"), [0xff]).unwrap();
        fs::write(root.join("big/SKILL.md"), vec![b'x'; LIMIT+1]).unwrap();
        let run = |request| inspect(home.to_str().unwrap(), project.to_str().unwrap(), request);
        assert_eq!(run(Request::List), Ok(Payload::Names(vec!["bad".into(), "good".into()])));
        assert_eq!(run(Request::Read("good".into())), Ok(Payload::Text { name: "good".into(), text: "# Safe fixture\n".into() }));
        for name in ["dir-link", "file-link", "hard-link", ".."] {
            assert_eq!(run(Request::Read(name.into())), Err(Failure::Outside));
        }
        assert_eq!(run(Request::Read("bad".into())), Err(Failure::Invalid));
        assert_eq!(run(Request::Read("big".into())), Err(Failure::TooLarge));
        for i in 0..MAX_ENTRIES { fs::create_dir(root.join(format!("extra-{i}"))).unwrap(); }
        assert_eq!(run(Request::List), Err(Failure::TooLarge));
        fs::rename(&root, project.join(".opencode/skills-old")).unwrap();
        symlink(&outside, &root).unwrap();
        assert_eq!(run(Request::Read("good".into())), Err(Failure::Outside));
        assert_eq!(fs::read(outside.join("SKILL.md")).unwrap(), b"outside");
    }
}
