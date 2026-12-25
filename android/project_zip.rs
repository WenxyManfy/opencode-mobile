//! Import a source archive with the bounded ZIP reader already shipped by Desktop.
use browser_extensions::zip::{entry_path, read_zip, unpack_zip};
use std::fs;
use std::io::{ErrorKind, Read};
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

// Only create fresh children. Repeated imports must never merge into a working copy.
fn reserve(projects: &Path, name: &str) -> Result<PathBuf, Error> {
    if !fs::symlink_metadata(projects).is_ok_and(|m| m.is_dir()) {
        return Err(Error::Storage);
    }
    for i in 1..=1000 {
        let path = if i == 1 {
            projects.join(name)
        } else {
            projects.join(format!("{name} ({i})"))
        };
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => break,
        }
    }
    Err(Error::Storage)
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
    let path = reserve(projects, name)?;
    if unpack_zip(&bytes, &path).is_err() {
        // The unpacker removes only its own entries on error. Never recursively delete here.
        let _ = fs::remove_dir(&path);
        return Err(Error::Format);
    }
    Ok(match inner {
        Some(folder) => path.join(folder),
        None => path,
    })
}
