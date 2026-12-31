//! Import a source archive with the bounded ZIP reader already shipped by Desktop.
use browser_extensions::zip::{entry_path, read_zip, unpack_zip};
use std::fs;
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};

const MAX_ARCHIVE: u64 = 32 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum Error {
    Read,
    Size,
    Format,
    Metadata,
    Storage,
}

// A check followed by fs::rename could replace an empty project created in between.
#[cfg(any(target_os = "android", target_os = "linux"))]
#[allow(unsafe_code)]
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use std::ffi::{CString, c_char, c_int, c_uint};
    use std::os::unix::ffi::OsStrExt;

    const AT_FDCWD: c_int = -100;
    const RENAME_NOREPLACE: c_uint = 1;
    unsafe extern "C" {
        fn renameat2(
            src_dir: c_int,
            src: *const c_char,
            dst_dir: c_int,
            dst: *const c_char,
            flags: c_uint,
        ) -> c_int;
    }
    let src = CString::new(from.as_os_str().as_bytes())?;
    let dst = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both C strings live through the call. Same bionic API as project_documents.c.
    let rc = unsafe {
        renameat2(
            AT_FDCWD,
            src.as_ptr(),
            AT_FDCWD,
            dst.as_ptr(),
            RENAME_NOREPLACE,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(src: *const u16, dst: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> io::Result<Vec<u16>> {
        let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
        if units.contains(&0) {
            return Err(ErrorKind::InvalidInput.into());
        }
        units.push(0);
        Ok(units)
    }
    let src = wide(from)?;
    let dst = wide(to)?;
    // SAFETY: live NUL-terminated UTF-16 paths; no replacement or cross-volume copy flags.
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

struct Staging<'a> {
    projects: &'a Path,
    path: PathBuf,
    owned: bool,
}

impl<'a> Staging<'a> {
    fn new(projects: &'a Path) -> Result<Self, Error> {
        if !fs::symlink_metadata(projects).is_ok_and(|m| m.is_dir()) {
            return Err(Error::Storage);
        }
        // Private profile, outside the picker and DocumentsProvider. Never adopt or sweep
        // existing directories: a previous process may have died, or another import is active.
        let home = projects.parent().ok_or(Error::Storage)?;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(false); // An existing directory must fail creation, not count as ours.
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        for i in 1..=1000 {
            let path = home.join(format!(".ocm-zip-{}-{i}", std::process::id()));
            match builder.create(&path) {
                Ok(()) => {
                    return Ok(Self {
                        projects,
                        path,
                        owned: true,
                    });
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(_) => break,
            }
        }
        Err(Error::Storage)
    }

    fn publish(mut self, name: &str) -> Result<PathBuf, Error> {
        if !fs::symlink_metadata(self.projects).is_ok_and(|m| m.is_dir()) {
            return Err(Error::Storage);
        }
        for i in 1..=1000 {
            let path = if i == 1 {
                self.projects.join(name)
            } else {
                self.projects.join(format!("{name} ({i})"))
            };
            match rename_new(&self.path, &path) {
                Ok(()) => {
                    // The staging name can immediately be reused by a different import.
                    self.owned = false;
                    return Ok(path);
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                // Some Windows filesystems report access denied for an occupied directory.
                #[cfg(windows)]
                Err(_) if fs::symlink_metadata(&path).is_ok() => continue,
                Err(_) => break,
            }
        }
        Err(Error::Storage)
    }

    fn discard(&mut self) -> Result<(), Error> {
        if std::mem::take(&mut self.owned) {
            fs::remove_dir_all(&self.path).map_err(|_| Error::Storage)?;
        }
        Ok(())
    }
}

impl Drop for Staging<'_> {
    fn drop(&mut self) {
        // Also roll back a failed publish or an unwind. Never remove anything in projects/.
        let _ = self.discard();
    }
}

pub fn import(projects: &Path, filename: &str, reader: &mut dyn Read) -> Result<PathBuf, Error> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_ARCHIVE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::Read)?;
    if bytes.len() as u64 > MAX_ARCHIVE {
        return Err(Error::Size);
    }
    let entries = read_zip(&bytes).ok_or(Error::Format)?;
    // A source archive must not install repository-local configuration or hooks.
    if entries
        .iter()
        .flat_map(|e| &e.segments)
        .any(|s| s.eq_ignore_ascii_case(".git"))
    {
        return Err(Error::Metadata);
    }
    let first = entries
        .iter()
        .find(|e| !e.directory && !e.segments.is_empty())
        .ok_or(Error::Format)?;
    let root = &first.segments[0];
    // GitHub's source ZIPs wrap the tree in one directory. Select it in the picker.
    let inner = (first.segments.len() > 1
        && entries.iter().all(|e| e.segments.first() == Some(root)))
    .then(|| root.clone());
    drop(entries);
    let name = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    let name = if !name.starts_with('.')
        && name.len() <= 200
        && entry_path(name).is_some_and(|s| s.len() == 1)
    {
        name
    } else {
        "Project"
    };
    let mut staging = Staging::new(projects)?;
    if unpack_zip(&bytes, &staging.path).is_err() {
        staging.discard()?;
        return Err(Error::Format);
    }
    let path = staging.publish(name)?;
    Ok(match inner {
        Some(folder) => path.join(folder),
        None => path,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // scripts/project-zip.ts runs these in the same disposable directory as the ZIP fixtures.
    fn projects(home: &Path) -> PathBuf {
        fs::create_dir(home).unwrap();
        let projects = home.join("projects");
        fs::create_dir(&projects).unwrap();
        projects
    }

    #[test]
    fn interrupted_tree_is_private_and_retry_leaves_it_alone() {
        let home = Path::new("interrupted");
        let projects = projects(home);
        let partial = Staging::new(&projects).unwrap();
        assert_eq!(partial.path.parent(), Some(home));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let permissions = partial.path.metadata().unwrap().permissions();
            assert_eq!(permissions.mode() & 0o077, 0);
        }
        let note = partial.path.join("partial");
        fs::write(&note, "keep").unwrap();
        assert_eq!(fs::read_dir(&projects).unwrap().count(), 0);

        let mut archive = fs::File::open("flat.zip").unwrap();
        let path = import(&projects, "Demo.zip", &mut archive).unwrap();
        assert_eq!(path, projects.join("Demo"));
        assert!(path.join("src/app.ts").is_file());
        assert_eq!(fs::read_dir(&projects).unwrap().count(), 1);
        assert_eq!(fs::read_to_string(note).unwrap(), "keep");
        assert_eq!(fs::read_dir(home).unwrap().count(), 2);
        drop(partial);
        assert_eq!(fs::read_dir(home).unwrap().count(), 1);
    }

    #[test]
    fn names_taken_during_extraction_are_not_replaced() {
        let projects = projects(Path::new("collision"));
        let stage = Staging::new(&projects).unwrap();
        fs::write(stage.path.join("new"), "ready").unwrap();
        let empty = projects.join("Demo");
        let file = projects.join("Demo (2)");
        fs::create_dir(&empty).unwrap();
        fs::write(&file, "mine").unwrap();
        let path = stage.publish("Demo").unwrap();
        assert_eq!(path, projects.join("Demo (3)"));
        assert_eq!(fs::read_to_string(path.join("new")).unwrap(), "ready");
        assert_eq!(fs::read_dir(empty).unwrap().count(), 0);
        assert_eq!(fs::read_to_string(file).unwrap(), "mine");
    }

    #[test]
    fn failed_unpack_and_publish_leave_no_staging_tree() {
        let home = Path::new("rollback");
        let projects = projects(home);
        let mut bad = fs::File::open("bad.zip").unwrap();
        assert_eq!(import(&projects, "bad.zip", &mut bad), Err(Error::Format));
        assert_eq!(fs::read_dir(&projects).unwrap().count(), 0);
        assert_eq!(fs::read_dir(home).unwrap().count(), 1);

        let stage = Staging::new(&projects).unwrap();
        fs::write(stage.path.join("unpacked"), "ready").unwrap();
        fs::remove_dir(&projects).unwrap();
        fs::write(&projects, "mine").unwrap();
        assert_eq!(stage.publish("Demo"), Err(Error::Storage));
        assert_eq!(fs::read_to_string(projects).unwrap(), "mine");
        assert_eq!(fs::read_dir(home).unwrap().count(), 1);
    }
}
