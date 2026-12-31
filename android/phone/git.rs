// The Review plugin uses the same explicit action in its two empty states.
// A view or a read of an ordinary folder must never initialize a repository.
use super::{ChangeMode, ReviewHost, ReviewJob};
use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::{Elevate as _, Pal};
use opencode_ui::style::{UI, UI_MED};
use rune::{El, Tx, col, el, row, text};

#[derive(Default, Hash)]
pub enum State {
    #[default]
    Ready,
    Creating { base: String, dir: String },
    Error { base: String, dir: String, message: String },
}

fn applicable(host: &dyn ReviewHost, sid: &str, base: &str, dir: &str) -> bool {
    !dir.is_empty()
        && host.route_matches_server()
        && host.live_server().is_some_and(|server| server.base == base)
        && host.session_directory(sid) == Some(dir)
        && host.review().session_for(sid, Some(base))
            .is_some_and(|sr| sr.load.no_git() && sr.mode == ChangeMode::Git)
}

pub fn action<H: ReviewHost + 'static>(host: &H, p: &Pal, sid: &str) -> El {
    let Some(server) = host.live_server() else { return el() };
    let Some(directory) = host.session_directory(sid) else { return el() };
    if !applicable(host, sid, &server.base, directory) { return el() }
    let mut view = col().key("android-git").gap(8.0).max_w(360.0).min_w(0.0);
    match &host.review().git_init {
        State::Creating { base, dir } if base == &server.base => {
            if dir != directory { return el() }
            return view.child(text(t!("ui.sessionReviewV2.empty.noGit.actionLoading")).font(UI).color(p.muted).wrap());
        }
        State::Error { base, dir, message } if base == &server.base && dir == directory => {
            view = view.child(text(message.clone()).font(UI).color(p.danger).wrap());
        }
        _ => {}
    }
    let label = t!("ui.sessionReviewV2.empty.noGit.action");
    let base = server.base.clone();
    let dir = directory.to_owned();
    let session_id = sid.to_owned();
    view.child(row().key("android-git-init").role("button").label(label)
        .min_h(44.0).px(14.0).center().radius(6.0)
        .fill(p.q.neutral).elevate(opencode_ui::toast::neutral_lift(p))
        .focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move |s: &mut H, tx: &mut Tx| {
            if !applicable(s, &session_id, &base, &dir) { return }
            if matches!(&s.review().git_init, State::Creating { base: b, .. } if b == &base) { return }
            s.review_mut().git_init = State::Creating { base: base.clone(), dir: dir.clone() };
            s.spawn_job(ReviewJob::CreateGit { session_id: session_id.clone(), base: base.clone(), dir: dir.clone() });
            tx.instant();
        }))
}

pub(super) fn completed(host: &mut dyn ReviewHost, sid: &str, base: String, dir: String,
    result: Option<Result<(), super::WireError>>, tx: &mut Tx) {
    if !matches!(&host.review().git_init, State::Creating { base: b, dir: d } if b == &base && d == &dir) { return }
    host.review_mut().git_init = State::Ready;
    let Some(result) = result else { return };
    let Some(server) = host.live_server().filter(|s| s.base == base) else { return };
    match result {
        Ok(()) => {
            opencode_kit::project::with_project_scope(server.project_scope(), || {
                opencode_kit::project::record_directory_vcs(&dir, true);
            });
            super::note_branch_updated(host, &dir, None);
            if host.route_matches_server() && host.session_directory(sid) == Some(dir.as_str()) {
                super::refresh(host, sid);
            }
        }
        Err(error) => {
            let message = host.format_wire_error(t!("ui.sessionReviewV2.empty.noGit.action"), &error);
            host.review_mut().git_init = State::Error { base, dir, message };
        }
    }
    tx.instant();
}


// Android-local commit history. The data reader is kept separate from Rune so
// the same command/path logic can be exercised on a disposable host repository.
pub use history_reader::{Commit, CommitError, CommitPreview, CommitRequest, HistoryError};
mod history_reader {
    use std::{ffi::OsStr, io::Read, path::{Path, PathBuf}, process::{Command, ExitStatus, Stdio}, time::{Duration, Instant}};

    #[derive(Debug, Clone, Hash, Eq, PartialEq)]
    pub struct Commit {
        pub hash: String,
        pub date: String,
        pub subject: String,
    }

    #[derive(Debug, Clone, Hash, Eq, PartialEq)]
    pub enum HistoryError {
        Unavailable,
        Outside,
        Timeout,
        TooLarge,
        Failed,
        Invalid,
    }

    const LIMIT: usize = 96 * 1024;
    const MAX_COUNT: usize = 12;

    fn command(git: &Path, dir: &Path, common: &str, objects: &str, args: &[&OsStr], deadline: Instant) -> Result<(ExitStatus, Vec<u8>), HistoryError> {
        command_index(git, dir, common, objects, args, None, deadline)
    }

    fn git_command(git: &Path, dir: &Path, common: &str, objects: &str, args: &[&OsStr], index: Option<&Path>) -> Result<Command, HistoryError> {
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut cmd = Command::new(git);
        // No pager, hooks, remote protocol, lazy fetch, replacement refs or
        // process/global configuration. Never start shell or credential helper.
        cmd.current_dir(dir).env_clear()
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", null)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_COMMON_DIR", common)
            .env("GIT_OBJECT_DIRECTORY", objects)
            .env("LC_ALL", "C.UTF-8")
            .args(["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false",
                "-c", "protocol.allow=never", "-c", "log.showSignature=false", "-c", "core.hooksPath="])
            .args(args);
        if let Some(index) = index { cmd.env("GIT_INDEX_FILE", git_path(index)?); }
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") { cmd.env("SystemRoot", root); }
        Ok(cmd)
    }

    fn command_index(git: &Path, dir: &Path, common: &str, objects: &str, args: &[&OsStr], index: Option<&Path>, deadline: Instant) -> Result<(ExitStatus, Vec<u8>), HistoryError> {
        if Instant::now() >= deadline { return Err(HistoryError::Timeout); }
        let mut cmd = git_command(git, dir, common, objects, args, index)?;
        let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| HistoryError::Unavailable)?;
        let pipe = child.stdout.take().ok_or(HistoryError::Failed)?;
        let reader = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            pipe.take((LIMIT + 1) as u64).read_to_end(&mut bytes).map(|_| bytes)
        });
        let result = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                Ok(None) => break Err(HistoryError::Timeout),
                Err(_) => break Err(HistoryError::Failed),
            }
        };
        if result.is_err() { let _ = child.kill(); let _ = child.wait(); }
        let bytes = reader.join().map_err(|_| HistoryError::Failed)?.map_err(|_| HistoryError::Failed)?;
        if bytes.len() > LIMIT { return Err(HistoryError::TooLarge); }
        Ok((result?, bytes))
    }

    fn inside(path: &Path, roots: &[PathBuf]) -> Result<PathBuf, HistoryError> {
        let real = path.canonicalize().map_err(|_| HistoryError::Outside)?;
        if !real.is_dir() || !roots.iter().any(|root| real.starts_with(root)) {
            return Err(HistoryError::Outside);
        }
        Ok(real)
    }

    // A symlink or Windows junction is never a plain application path.
    fn metadata(path: &Path) -> Result<Option<std::fs::Metadata>, HistoryError> {
        let meta = match std::fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(HistoryError::Outside),
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 { return Err(HistoryError::Outside); }
        }
        if meta.file_type().is_symlink() || !(meta.is_dir() || meta.is_file()) {
            return Err(HistoryError::Outside);
        }
        Ok(Some(meta))
    }

    fn actual_root(path: PathBuf) -> Option<PathBuf> {
        // Canonicalization does not grant access to a different directory,
        // even another path under HOME. Both expected names must be real.
        if path.canonicalize().ok()? != path || !metadata(&path).ok()??.is_dir() {
            return None;
        }
        Some(path)
    }

    fn small_text(path: &Path) -> Result<Option<String>, HistoryError> {
        let Some(meta) = metadata(path)? else { return Ok(None); };
        if !meta.is_file() { return Err(HistoryError::Outside); }
        if meta.len() > LIMIT as u64 { return Err(HistoryError::TooLarge); }
        let mut bytes = Vec::new();
        std::fs::File::open(path).map_err(|_| HistoryError::Outside)?
            .take((LIMIT + 1) as u64).read_to_end(&mut bytes).map_err(|_| HistoryError::Outside)?;
        if bytes.len() > LIMIT { return Err(HistoryError::TooLarge); }
        String::from_utf8(bytes).map(Some).map_err(|_| HistoryError::Invalid)
    }

    fn config_guard(path: &Path) -> Result<(), HistoryError> {
        let Some(text) = small_text(path)? else { return Ok(()); };
        // Git's section names are case insensitive. Refuse includes before
        // launching Git at all; do not parse provider/repository settings into
        // the UI, resolve conditional includes, or follow arbitrary config paths.
        let text = text.replace("\\\r\n", "").replace("\\\n", "").to_ascii_lowercase();
        for section in text.split('[').skip(1) {
            let name = section.trim_start().split(|c: char| c == ']' || c == '.' || c == '"' || c.is_ascii_whitespace())
                .next().unwrap_or_default();
            if matches!(name, "include" | "includeif") { return Err(HistoryError::Outside); }
        }
        Ok(())
    }

    fn plain_tree(path: &Path, deadline: Instant, count: &mut usize) -> Result<(), HistoryError> {
        let Some(root) = metadata(path)? else { return Ok(()); };
        if !root.is_dir() { return Err(HistoryError::Outside); }
        if path.canonicalize().map_err(|_| HistoryError::Outside)? != path { return Err(HistoryError::Outside); }
        let mut pending = vec![(path.to_path_buf(), 0usize)];
        while let Some((dir, depth)) = pending.pop() {
            if depth > 32 { return Err(HistoryError::TooLarge); }
            for entry in std::fs::read_dir(&dir).map_err(|_| HistoryError::Outside)? {
                *count += 1;
                if *count > 100_000 { return Err(HistoryError::TooLarge); }
                if Instant::now() >= deadline { return Err(HistoryError::Timeout); }
                let entry = entry.map_err(|_| HistoryError::Outside)?;
                let path = entry.path();
                let meta = metadata(&path)?.ok_or(HistoryError::Outside)?;
                if meta.is_dir() { pending.push((path, depth + 1)); }
            }
        }
        Ok(())
    }

    fn repository(dir: &Path, roots: &[PathBuf]) -> Result<(PathBuf, PathBuf, PathBuf), HistoryError> {
        // Walk only the approved application roots. Git discovery itself can
        // follow a gitfile or common directory and read its local config, so
        // validate those locations *before* running rev-parse or log.
        for tree in dir.ancestors().take_while(|path| roots.iter().any(|root| path.starts_with(root))) {
            let marker = tree.join(".git");
            let Some(meta) = metadata(&marker)? else { continue; };
            let git_dir = if meta.is_dir() { inside(&marker, roots)? } else {
                let text = small_text(&marker)?.ok_or(HistoryError::Outside)?;
                let raw = text.trim_end().strip_prefix("gitdir: ").filter(|s| !s.is_empty() && !s.contains('\0'))
                    .ok_or(HistoryError::Outside)?;
                inside(&tree.join(raw), roots)?
            };
            let common = match small_text(&git_dir.join("commondir"))? {
                Some(text) => {
                    let raw = text.trim_end();
                    if raw.is_empty() || raw.contains('\0') { return Err(HistoryError::Outside); }
                    inside(&git_dir.join(raw), roots)?
                }
                None => git_dir.clone(),
            };
            return Ok((tree.to_owned(), git_dir, common));
        }
        Err(HistoryError::Outside)
    }

    fn repository_guard(git_dir: &Path, common: &Path, deadline: Instant) -> Result<PathBuf, HistoryError> {
        let objects = common.join("objects");
        // Regardless of the gitdir/commondir location, object storage itself
        // must be physically contained, including nested loose/pack data.
        if !metadata(&objects)?.is_some_and(|meta| meta.is_dir()) ||
            objects.canonicalize().map_err(|_| HistoryError::Outside)? != objects {
            return Err(HistoryError::Outside);
        }
        // Check the parent itself before looking for alternate filenames;
        // even inspecting an entry through a redirected info/ is unnecessary.
        if metadata(&objects.join("info"))?.is_some_and(|meta| !meta.is_dir()) {
            return Err(HistoryError::Outside);
        }
        for alternate in ["info/alternates", "info/http-alternates"] {
            if metadata(&objects.join(alternate))?.is_some() { return Err(HistoryError::Outside); }
        }
        let mut seen = 0;
        plain_tree(&objects, deadline, &mut seen)?;
        for (i, dir) in [git_dir, common].into_iter().enumerate() {
            if i == 1 && common == git_dir { continue; }
            for name in ["config", "config.worktree"] { config_guard(&dir.join(name))?; }
            for name in ["HEAD", "packed-refs", "shallow"] {
                if metadata(&dir.join(name))?.is_some_and(|meta| !meta.is_file()) { return Err(HistoryError::Outside); }
            }
            for name in ["refs", "info", "reftable"] { plain_tree(&dir.join(name), deadline, &mut seen)?; }
        }
        Ok(objects)
    }

    fn git_path(path: &Path) -> Result<String, HistoryError> {
        let path = path.to_str().ok_or(HistoryError::Invalid)?;
        // Git for Windows does not accept the extended-length prefix
        // returned by Rust canonicalize. Android uses normal POSIX paths.
        #[cfg(windows)]
        {
            if let Some(unc) = path.strip_prefix(r"\\?\UNC\") { return Ok(format!("//{}", unc.replace('\\', "/"))); }
            return Ok(path.strip_prefix(r"\\?\").unwrap_or(path).replace('\\', "/"));
        }
        #[cfg(not(windows))]
        Ok(path.to_owned())
    }

    // Commit staged content only. Git plumbing avoids running the working-tree
    // filters or porcelain commit hooks. Fail closed on nonstandard metadata and
    // repository policy rather than silently skipping required hooks or signing.
    #[derive(Debug, Clone, Hash, Eq, PartialEq)]
    pub enum CommitError { Unavailable, Outside, Unsupported, Identity, NoStaged, TooLarge, Busy, Stale, Invalid, Failed, Uncertain }
    impl From<HistoryError> for CommitError {
        fn from(error: HistoryError) -> Self {
            match error {
                HistoryError::Outside => Self::Outside, HistoryError::Unavailable => Self::Unavailable,
                HistoryError::Timeout => Self::Busy, HistoryError::TooLarge => Self::TooLarge,
                HistoryError::Invalid => Self::Invalid, HistoryError::Failed => Self::Failed,
            }
        }
    }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct StagedFile {
        pub status: char, pub path: String, pub old_mode: String, pub new_mode: String,
        pub old_oid: String, pub new_oid: String,
    }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct CommitPreview {
        pub branch: String, pub parent: String, pub author: String, pub files: Vec<StagedFile>,
        name: String, email: String, raw: Vec<u8>,
    }
    #[derive(Clone)]
    pub struct CommitRequest { pub preview: CommitPreview, pub message: String }
    impl std::fmt::Debug for CommitRequest {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("CommitRequest(<private>)") }
    }
    fn printable(text: &str, maximum: usize) -> bool {
        !text.trim().is_empty() && text.len() <= maximum && !text.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    }
    pub fn valid_message(message: &str) -> bool { printable(message.trim(), 240) }
    fn oid(text: &str) -> bool { matches!(text.len(), 40 | 64) && text.bytes().all(|b| b.is_ascii_hexdigit()) }
    fn parse_staged(bytes: &[u8]) -> Result<Vec<StagedFile>, CommitError> {
        if bytes.is_empty() { return Err(CommitError::NoStaged); }
        let fields = bytes.strip_suffix(&[0]).ok_or(CommitError::Invalid)?;
        let mut parts = fields.split(|byte| *byte == 0);
        let mut files = Vec::new();
        while let Some(header) = parts.next() {
            let header = std::str::from_utf8(header).map_err(|_| CommitError::Invalid)?;
            let mut fields = header.strip_prefix(':').ok_or(CommitError::Invalid)?.split(' ');
            let safe_mode = |mode: &str| matches!(mode, "000000" | "100644" | "100755");
            let old_mode = fields.next().filter(|v| safe_mode(v)).ok_or(CommitError::Unsupported)?;
            let new_mode = fields.next().filter(|v| safe_mode(v)).ok_or(CommitError::Unsupported)?;
            let old_oid = fields.next().filter(|v| oid(v)).ok_or(CommitError::Unsupported)?;
            let new_oid = fields.next().filter(|v| oid(v)).ok_or(CommitError::Unsupported)?;
            let change = fields.next().filter(|v| matches!(*v, "A" | "M" | "D" | "T")).ok_or(CommitError::Unsupported)?;
            if fields.next().is_some() { return Err(CommitError::Invalid); }
            let path = std::str::from_utf8(parts.next().ok_or(CommitError::Invalid)?).map_err(|_| CommitError::Invalid)?;
            if files.len() == 60 { return Err(CommitError::TooLarge); }
            if !printable(path, 512) || path.contains('\\') || path.split('/').any(|p| p.is_empty() || matches!(p, "." | "..") || p.eq_ignore_ascii_case(".git")) {
                return Err(CommitError::Unsupported);
            }
            files.push(StagedFile { status: change.as_bytes()[0] as char, path: path.to_owned(), old_mode: old_mode.into(), new_mode: new_mode.into(), old_oid: old_oid.into(), new_oid: new_oid.into() });
        }
        Ok(files)
    }
    struct CommitRepo { tree: PathBuf, meta: PathBuf, objects: PathBuf }
    fn commit_repo(home: &Path, requested: &Path, deadline: Instant) -> Result<CommitRepo, CommitError> {
        let home = home.canonicalize().map_err(|_| CommitError::Outside)?;
        // Do not ignore a user's global signing/hook policy. The narrow UI
        // only supports repository-local identity and conventional config.
        for path in [home.join(".gitconfig"), home.join(".config/git/config"), home.join("config/git/config")] {
            if metadata(&path)?.is_some() { return Err(CommitError::Unsupported); }
        }
        let roots: Vec<_> = [home.join("projects"), home.join("desktop/Documents")].into_iter().filter_map(actual_root).collect();
        let dir = inside(requested, &roots)?;
        if !requested.is_absolute() || git_path(requested)? != git_path(&dir)? { return Err(CommitError::Outside); }
        let (tree, meta, common) = repository(&dir, &roots)?;
        // First cut deliberately allows only an ordinary repository root, not a
        // linked worktree, nested cwd, bare repo or external gitdir.
        if tree != dir || meta != tree.join(".git") || common != meta { return Err(CommitError::Unsupported); }
        let objects = repository_guard(&meta, &common, deadline)?;
        let mut count = 0;
        plain_tree(&meta, deadline, &mut count)?;
        for name in ["commondir", "config.worktree", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG", "reftable"] {
            if metadata(&meta.join(name))?.is_some() { return Err(CommitError::Unsupported); }
        }
        if metadata(&meta.join("index"))?.is_none_or(|m| !m.is_file()) { return Err(CommitError::NoStaged); }
        // A linked index file may refer to a shared index and reflogs can be
        // appended. Refuse linked mutable metadata rather than altering aliases.
        for entry in std::fs::read_dir(&meta).map_err(|_| CommitError::Outside)? {
            let entry = entry.map_err(|_| CommitError::Outside)?;
            if entry.file_name().to_string_lossy().starts_with("sharedindex.") { return Err(CommitError::Unsupported); }
        }
        #[cfg(unix)] {
            use std::os::unix::fs::MetadataExt;
            let mut dirs = vec![meta.clone()];
            while let Some(directory) = dirs.pop() {
                if Instant::now() >= deadline { return Err(CommitError::Busy); }
                for entry in std::fs::read_dir(&directory).map_err(|_| CommitError::Outside)? {
                    let entry = entry.map_err(|_| CommitError::Outside)?;
                    if entry.path() == objects { continue; } // object files are read or atomically created
                    let m = metadata(&entry.path())?.ok_or(CommitError::Outside)?;
                    if m.is_dir() { dirs.push(entry.path()); } else if m.nlink() != 1 { return Err(CommitError::Outside); }
                }
            }
        }
        let hooks = meta.join("hooks");
        if metadata(&hooks)?.is_some() {
            for entry in std::fs::read_dir(hooks).map_err(|_| CommitError::Unsupported)? {
                let entry = entry.map_err(|_| CommitError::Unsupported)?;
                if !entry.file_name().to_string_lossy().ends_with(".sample") { return Err(CommitError::Unsupported); }
            }
        }
        Ok(CommitRepo { tree, meta, objects })
    }
    impl CommitRepo {
        fn run(&self, git: &Path, args: &[&str], index: Option<&Path>, deadline: Instant) -> Result<Vec<u8>, CommitError> {
            let git_dir = format!("--git-dir={}", git_path(&self.meta)?);
            let worktree = format!("--work-tree={}", git_path(&self.tree)?);
            let mut command_args = vec![git_dir.as_str(), worktree.as_str(), "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
            command_args.extend_from_slice(args);
            let (status, bytes) = command_index(git, &self.tree, &git_path(&self.meta)?, &git_path(&self.objects)?, &command_args.iter().map(OsStr::new).collect::<Vec<_>>(), index, deadline)?;
            if status.success() { Ok(bytes) } else { Err(CommitError::Failed) }
        }
        fn line(&self, git: &Path, args: &[&str], index: Option<&Path>, deadline: Instant) -> Result<String, CommitError> {
            let text = String::from_utf8(self.run(git, args, index, deadline)?).map_err(|_| CommitError::Invalid)?;
            let line = text.trim_end_matches(['\r','\n']);
            if !printable(line, 512) { return Err(CommitError::Invalid); }
            Ok(line.to_owned())
        }
        fn identity(&self, git: &Path, deadline: Instant) -> Result<(String, String), CommitError> {
            // --local/--no-includes: only local identity, no global credentials,
            // aliases or hidden includes. Conservatively allow routine config.
            let data = self.run(git, &["config", "--local", "--no-includes", "--null", "--list"], None, deadline)?;
            let data = std::str::from_utf8(&data).map_err(|_| CommitError::Unsupported)?;
            let mut name = None; let mut email = None;
            for pair in data.strip_suffix('\0').unwrap_or(data).split('\0') {
                let (key, value) = pair.split_once('\n').ok_or(CommitError::Unsupported)?;
                let key = key.to_ascii_lowercase();
                match key.as_str() {
                    "user.name" if name.is_none() && printable(value, 160) && !value.contains(['<','>']) => name = Some(value.to_owned()),
                    "user.email" if email.is_none() && printable(value, 160) && value.contains('@') && !value.contains(['<','>',' ']) => email = Some(value.to_owned()),
                    "core.repositoryformatversion" if value == "0" => {},
                    "core.bare" | "commit.gpgsign" if matches!(value.to_ascii_lowercase().as_str(), "false" | "no" | "off" | "0") => {},
                    "core.filemode" | "core.logallrefupdates" | "core.ignorecase" | "core.symlinks" | "core.autocrlf" | "core.safecrlf" | "core.longpaths" | "core.quotepath" | "core.precomposeunicode" => {},
                    k if k.starts_with("remote.") && (k.ends_with(".url") || k.ends_with(".fetch") || k.ends_with(".pushurl")) => {},
                    k if k.starts_with("branch.") && (k.ends_with(".remote") || k.ends_with(".merge")) => {},
                    _ => return Err(CommitError::Unsupported),
                }
            }
            let (name, email) = (name.ok_or(CommitError::Identity)?, email.ok_or(CommitError::Identity)?);
            // Refuse raw local config whose displayed identity Git would
            // normalize. Match both canonical author and committer, ignoring
            // just Git's validated timestamp and zone suffix.
            if name.trim() != name || email.trim() != email { return Err(CommitError::Identity); }
            let prefix = format!("{name} <{email}> ");
            for variable in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
                let ident = self.line(git, &["var", variable], None, deadline).map_err(|_| CommitError::Identity)?;
                let tail = ident.strip_prefix(&prefix).ok_or(CommitError::Identity)?;
                let mut fields = tail.split(' ');
                let stamp = fields.next().filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()));
                let zone = fields.next().filter(|v| v.len() == 5 && matches!(v.as_bytes()[0], b'+' | b'-') && v.as_bytes()[1..].iter().all(u8::is_ascii_digit));
                if stamp.is_none() || zone.is_none() || fields.next().is_some() { return Err(CommitError::Identity); }
            }
            Ok((name, email))
        }
        fn preview(&self, git: &Path, index: Option<&Path>, deadline: Instant) -> Result<CommitPreview, CommitError> {
            let (name, email) = self.identity(git, deadline)?;
            let branch = self.line(git, &["symbolic-ref", "--no-recurse", "-q", "HEAD"], None, deadline).map_err(|_| CommitError::Unsupported)?;
            if !branch.starts_with("refs/heads/") || branch.len() > 320 || self.run(git, &["check-ref-format", &branch], None, deadline).is_err() { return Err(CommitError::Unsupported); }
            // No symbolic branch alias: the CAS must name a direct branch ref.
            if self.line(git, &["symbolic-ref", "-q", &branch], None, deadline).is_ok() { return Err(CommitError::Unsupported); }
            let parent = self.line(git, &["rev-parse", "--verify", "HEAD^{commit}"], None, deadline).map_err(|_| CommitError::Unsupported)?;
            if !oid(&parent) { return Err(CommitError::Invalid); }
            let raw = self.run(git, &["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", "--ita-invisible-in-index", "-z", &parent, "--"], index, deadline)?;
            let files = parse_staged(&raw)?;
            Ok(CommitPreview { branch, parent, author: format!("{name} <{email}>"), files, name, email, raw })
        }
    }
    fn direct_branch_matches(meta: &Path, snapshot: &CommitPreview) -> bool {
        // A no-deref update with an old OID may still prepare if a direct
        // branch was switched to a same-parent symbolic alias. Require the
        // actual direct ref under Git's prepared branch lock, not its resolved
        // value. Files-backed packed refs contain only OID/refname records.
        match small_text(&meta.join(&snapshot.branch)) {
            Ok(Some(loose)) => loose.strip_suffix('\n') == Some(snapshot.parent.as_str()),
            Ok(None) => {
                let Ok(Some(packed)) = small_text(&meta.join("packed-refs")) else { return false; };
                let mut matches = 0;
                for line in packed.lines() {
                    if line.starts_with('#') || line.starts_with('^') || line.is_empty() { continue; }
                    let Some((hash, name)) = line.split_once(' ') else { return false; };
                    if !oid(hash) { return false; }
                    if name == snapshot.branch {
                        if hash != snapshot.parent { return false; }
                        matches += 1;
                    }
                }
                matches == 1
            }
            Err(_) => false,
        }
    }

    // Git 2.56 prepares the explicit branch CAS while also holding HEAD.lock
    // for the active branch. Verify both locks and the symbolic HEAD while the
    // transaction is paused; without those locks refuse to publish the commit.
    // This serializes normal Git symbolic-ref/checkout and ref writes. It does
    // not claim to defend against hostile same-UID code manually swapping files.
    fn update_branch_transaction(repo: &CommitRepo, git: &Path, snapshot: &CommitPreview, new: &str,
        deadline: Instant, prepared: impl FnOnce() -> Result<(), CommitError>) -> Result<(), CommitError> {
        use std::{io::Write, sync::mpsc};
        let head_lock = repo.meta.join("HEAD.lock");
        let branch_lock = repo.meta.join(format!("{}.lock", snapshot.branch));
        if metadata(&head_lock)?.is_some() || metadata(&branch_lock)?.is_some() { return Err(CommitError::Busy); }
        if Instant::now() >= deadline { return Err(CommitError::Busy); }
        let git_dir = format!("--git-dir={}", git_path(&repo.meta)?);
        let worktree = format!("--work-tree={}", git_path(&repo.tree)?);
        let argv = [git_dir.as_str(), worktree.as_str(), "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "update-ref", "--no-deref", "-m", "OpenCode Mobile commit", "--stdin", "-z"];
        let mut cmd = git_command(git, &repo.tree, &git_path(&repo.meta)?, &git_path(&repo.objects)?, &argv.iter().map(OsStr::new).collect::<Vec<_>>(), None)?;
        let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| CommitError::Unavailable)?;
        let (Some(mut input), Some(mut output)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill(); let _ = child.wait(); return Err(CommitError::Failed);
        };
        let (send, receive) = mpsc::channel::<Vec<u8>>();
        let reader = std::thread::spawn(move || {
            // Fixed Git protocol acknowledgements only, bounded even if a
            // process returns unexpected output. No diagnostic text/log leaks.
            for _ in 0..8 {
                let mut line = Vec::new();
                loop {
                    let mut byte = [0u8; 1];
                    if output.read_exact(&mut byte).is_err() { return; }
                    if byte[0] == b'\n' { break; }
                    if line.len() >= 128 { return; }
                    line.push(byte[0]);
                }
                if send.send(line).is_err() { return; }
            }
        });
        let ack = |expected: &[u8]| -> Result<(), CommitError> {
            let line = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|_| CommitError::Busy)?;
            if line.strip_suffix(b"\r").unwrap_or(&line) != expected { return Err(CommitError::Failed); }
            Ok(())
        };
        let mut commit_sent = false;
        let attempt = (|| {
            // -z keeps the branch and two validated object IDs as data. The
            // update itself is CAS, including when a branch is packed.
            let request = format!("start\0update {}\0{new}\0{}\0prepare\0", snapshot.branch, snapshot.parent);
            input.write_all(request.as_bytes()).map_err(|_| CommitError::Failed)?;
            ack(b"start: ok")?;
            ack(b"prepare: ok")?;
            let head_id = path_identity(&head_lock, false).map_err(|_| CommitError::Stale)?;
            let branch_id = path_identity(&branch_lock, false).map_err(|_| CommitError::Stale)?;
            let expected = format!("ref: {}", snapshot.branch);
            let matches_head = || -> bool {
                small_text(&repo.meta.join("HEAD")).ok().flatten().is_some_and(|text| text.strip_suffix('\n') == Some(expected.as_str()))
            };
            if !matches_head() || !direct_branch_matches(&repo.meta, snapshot) { return Err(CommitError::Stale); }
            prepared()?;
            if Instant::now() >= deadline { return Err(CommitError::Busy); }
            if !matches_head() || !direct_branch_matches(&repo.meta, snapshot) || path_identity(&head_lock, false).ok() != Some(head_id) || path_identity(&branch_lock, false).ok() != Some(branch_id) { return Err(CommitError::Stale); }
            commit_sent = true;
            input.write_all(b"commit\0").map_err(|_| CommitError::Uncertain)?;
            ack(b"commit: ok").map_err(|_| CommitError::Uncertain)
        })();
        // Never unlink Git's ref locks ourselves. Ask an uncommitted prepared
        // transaction to abort, close stdin, and bound child shutdown.
        if attempt.is_err() && !commit_sent { let _ = input.write_all(b"abort\0"); }
        drop(input);
        let end = Instant::now() + Duration::from_secs(2);
        let exited = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(20)),
                _ => { let _ = child.kill(); let _ = child.wait(); break false; }
            }
        };
        drop(receive);
        let _ = reader.join();
        if commit_sent && (attempt.is_err() || !exited) { return Err(CommitError::Uncertain); }
        attempt
    }

    pub fn preview_commit(git: &Path, home: &Path, dir: &Path) -> Result<CommitPreview, CommitError> {
        let deadline = Instant::now() + Duration::from_secs(12);
        commit_repo(home, dir, deadline)?.preview(git, None, deadline)
    }
    // File identity is dev/inode on Android (the production target). The
    // Windows host fixture checks creation/write times in addition to the
    // marker. This defends against ordinary Git writers, not hostile same-UID
    // code that can replace private repository paths during any system call.
    #[derive(Clone, Copy, PartialEq, Eq)]
    struct FileIdentity(u64, u64);
    fn identity(meta: &std::fs::Metadata) -> FileIdentity {
        #[cfg(unix)] { use std::os::unix::fs::MetadataExt; FileIdentity(meta.dev(), meta.ino()) }
        #[cfg(windows)] { use std::os::windows::fs::MetadataExt; FileIdentity(meta.creation_time(), if meta.is_dir() { 0 } else { meta.last_write_time() }) }
    }
    fn path_identity(path: &Path, directory: bool) -> Result<FileIdentity, CommitError> {
        let m = metadata(path)?.ok_or(CommitError::Stale)?;
        if m.is_dir() != directory { return Err(CommitError::Outside); }
        Ok(identity(&m))
    }
    struct IndexLock { path: PathBuf, token: Vec<u8>, file: std::fs::File }
    impl IndexLock {
        fn owns(&self) -> bool {
            self.file.metadata().ok().is_some_and(|m| path_identity(&self.path, false).ok() == Some(identity(&m)))
                && small_text(&self.path).ok().flatten().is_some_and(|text| text.as_bytes() == self.token)
        }
    }
    impl Drop for IndexLock {
        fn drop(&mut self) {
            // Compare against the live owned handle (Windows can update write
            // times after a write); default File sharing permits unlink on the
            // synthetic Windows host, as on Android.
            if self.owns() { let _ = std::fs::remove_file(&self.path); }
        }
    }
    fn index_bytes(path: &Path) -> Result<Vec<u8>, CommitError> {
        const MAX_INDEX: u64 = 16 * 1024 * 1024;
        if metadata(path)?.is_none_or(|m| !m.is_file() || m.len() > MAX_INDEX) { return Err(CommitError::TooLarge); }
        let mut bytes = Vec::new();
        std::fs::File::open(path).map_err(|_| CommitError::Failed)?.take(MAX_INDEX + 1).read_to_end(&mut bytes).map_err(|_| CommitError::Failed)?;
        if bytes.len() as u64 > MAX_INDEX { return Err(CommitError::TooLarge); }
        Ok(bytes)
    }
    struct TempIndex { dir: PathBuf, dir_id: FileIdentity, path: PathBuf, index_file: Option<std::fs::File> }
    impl TempIndex {
        fn create(dir: PathBuf) -> Result<Self, CommitError> {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)] { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
            builder.create(&dir).map_err(|_| CommitError::Busy)?;
            let dir_id = path_identity(&dir, true)?;
            let path = dir.join("index");
            Ok(Self { dir, dir_id, path, index_file: None })
        }
        fn owns_dir(&self) -> bool { path_identity(&self.dir, true).ok() == Some(self.dir_id) }
        fn adopt_index(&mut self) -> Result<(), CommitError> {
            if !self.owns_dir() { return Err(CommitError::Stale); }
            let id = path_identity(&self.path, false)?;
            let file = std::fs::File::open(&self.path).map_err(|_| CommitError::Failed)?;
            if identity(&file.metadata().map_err(|_| CommitError::Failed)?) != id { return Err(CommitError::Stale); }
            self.index_file = Some(file);
            Ok(())
        }
        fn owns_index(&self) -> bool {
            self.owns_dir() && self.index_file.as_ref().and_then(|f| f.metadata().ok()).is_some_and(|m| path_identity(&self.path, false).ok() == Some(identity(&m)))
        }
    }
    impl Drop for TempIndex {
        fn drop(&mut self) {
            // write-tree may replace our private index, so adopt its new identity
            // only after it succeeds. Never unlink an adjacent Git-owned .lock
            // or recursively delete unexpected/replaced contents.
            if self.owns_index() { let _ = std::fs::remove_file(&self.path); }
            if self.owns_dir() { let _ = std::fs::remove_dir(&self.dir); }
        }
    }
    // Explicit test-only coordination points (production passes a no-op).
    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(super) enum CommitStep { IndexLocked, BeforeRefTransaction, Prepared }
    pub fn commit_staged(git: &Path, home: &Path, dir: &Path, request: &CommitRequest) -> Result<String, CommitError> {
        commit_staged_with(git, home, dir, request, |_, _| Ok(()))
    }
    pub(super) fn commit_staged_with(git: &Path, home: &Path, dir: &Path, request: &CommitRequest, mut barrier: impl FnMut(CommitStep, &Path) -> Result<(), CommitError>) -> Result<String, CommitError> {
        use std::{io::Write, sync::atomic::{AtomicU64, Ordering}, time::{SystemTime, UNIX_EPOCH}};
        if !valid_message(&request.message) { return Err(CommitError::Invalid); }
        let deadline = Instant::now() + Duration::from_secs(20);
        let repo = commit_repo(home, dir, deadline)?;
        static NONCE: AtomicU64 = AtomicU64::new(0);
        let nonce = format!("{}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| CommitError::Failed)?.as_nanos(), NONCE.fetch_add(1, Ordering::Relaxed));
        let lock_path = repo.meta.join("index.lock");
        let mut lock = std::fs::OpenOptions::new().create_new(true).write(true).open(&lock_path).map_err(|_| CommitError::Busy)?;
        let token = format!("ocm-commit-{nonce}").into_bytes();
        // Capture the actual newly created file identity, not merely its marker.
        let written = lock.write_all(&token);
        let marker = IndexLock { path: lock_path, token, file: lock };
        written.map_err(|_| CommitError::Failed)?;
        barrier(CommitStep::IndexLocked, &marker.path)?;
        if !marker.owns() { return Err(CommitError::Stale); }
        let index = repo.meta.join("index");
        let bytes = index_bytes(&index)?;
        let mut temp = TempIndex::create(repo.meta.join(format!("ocm-commit-index-{nonce}")))?;
        let temp_path = temp.path.clone();
        let mut out = std::fs::OpenOptions::new().create_new(true).write(true).open(&temp_path).map_err(|_| CommitError::Busy)?;
        let written = out.write_all(&bytes);
        drop(out);
        temp.adopt_index()?;
        written.map_err(|_| CommitError::Failed)?;
        let snapshot = repo.preview(git, Some(&temp_path), deadline).map_err(|e| if e == CommitError::NoStaged { CommitError::Stale } else { e })?;
        if snapshot != request.preview { return Err(CommitError::Stale); }
        let tree = repo.line(git, &["write-tree"], Some(&temp_path), deadline)?;
        temp.adopt_index()?;
        if !oid(&tree) { return Err(CommitError::Invalid); }
        // Verify the tree that will be written, not merely the mutable index's
        // earlier summary. An intent-to-add or other index flag cannot silently
        // include an unreviewed path or omit an approved change.
        let tree_diff = repo.run(git, &["diff-tree", "--no-commit-id", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", "-r", "-z", &snapshot.parent, &tree, "--"], None, deadline)?;
        if tree_diff != snapshot.raw { return Err(CommitError::Stale); }
        let author_name = format!("user.name={}", snapshot.name);
        let author_email = format!("user.email={}", snapshot.email);
        let commit = repo.line(git, &["-c", &author_name, "-c", &author_email, "commit-tree", &tree, "-p", &snapshot.parent, "-m", request.message.trim()], None, deadline)?;
        if !oid(&commit) { return Err(CommitError::Invalid); }
        // Recheck identity, branch, index contents and repository policy just
        // before ref CAS. Use the reviewed branch, never an ambient HEAD target.
        let checked = commit_repo(home, dir, deadline)?;
        if checked.meta != repo.meta || checked.preview(git, None, deadline)? != snapshot || !marker.owns() || !temp.owns_index() || index_bytes(&index)? != bytes {
            return Err(CommitError::Stale);
        }
        barrier(CommitStep::BeforeRefTransaction, &temp_path)?;
        if !marker.owns() || !temp.owns_index() || index_bytes(&index)? != bytes { return Err(CommitError::Stale); }
        let update = update_branch_transaction(&repo, git, &snapshot, &commit, deadline, || {
            barrier(CommitStep::Prepared, &repo.meta)?;
            if !marker.owns() || !temp.owns_index() || index_bytes(&index)? != bytes { return Err(CommitError::Stale); }
            Ok(())
        });
        match update { Ok(()) => return Ok(commit), Err(CommitError::Uncertain) => {}, Err(error) => return Err(error) }
        // A timeout can race a completed ref write. Read back the exact ref
        // before reporting failure; never retry the write automatically.
        let confirmed = repo.line(git, &["rev-parse", "--verify", &snapshot.branch], None, Instant::now() + Duration::from_secs(2));
        match confirmed { Ok(value) if value == commit => Ok(commit), Ok(value) if value == snapshot.parent => Err(CommitError::Failed), _ => Err(CommitError::Uncertain) }
    }

    pub fn parse(bytes: &[u8]) -> Result<Vec<Commit>, HistoryError> {
        if bytes.is_empty() { return Ok(Vec::new()); }
        let fields = bytes.strip_suffix(&[0]).ok_or(HistoryError::Invalid)?;
        let mut entries = Vec::new();
        let mut parts = fields.split(|byte| *byte == 0);
        while let Some(hash) = parts.next() {
            let date = parts.next().ok_or(HistoryError::Invalid)?;
            let subject = parts.next().ok_or(HistoryError::Invalid)?;
            if entries.len() >= MAX_COUNT || !matches!(hash.len(), 40 | 64)
                || !hash.iter().all(u8::is_ascii_hexdigit) || date.len() != 10
                || !date.iter().enumerate().all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() })
            { return Err(HistoryError::Invalid); }
            // Bound display size and remove bidi overrides/control characters
            // from imported commit subjects; their original bytes remain in Git.
            let subject = String::from_utf8_lossy(subject)
                .chars().filter(|c| !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
                .take(180).collect();
            entries.push(Commit {
                hash: String::from_utf8_lossy(hash).into_owned(),
                date: String::from_utf8_lossy(date).into_owned(),
                subject,
            });
        }
        Ok(entries)
    }

    pub fn read(git: &Path, home: &Path, dir: &Path) -> Result<Vec<Commit>, HistoryError> {
        let home = home.canonicalize().map_err(|_| HistoryError::Outside)?;
        let roots: Vec<_> = [home.join("projects"), home.join("desktop/Documents")]
            .into_iter().filter_map(actual_root).collect();
        let dir = inside(dir, &roots)?;
        let deadline = Instant::now() + Duration::from_secs(8);
        let (worktree, git_dir, common) = repository(&dir, &roots)?;
        let objects = repository_guard(&git_dir, &common, deadline)?;
        let git_dir_arg = format!("--git-dir={}", git_path(&git_dir)?);
        let tree_arg = format!("--work-tree={}", git_path(&worktree)?);
        let common_arg = git_path(&common)?;
        let objects_arg = git_path(&objects)?;
        let args = [&*git_dir_arg, &*tree_arg, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"];
        let (head, _) = command(git, &worktree, &common_arg, &objects_arg, &args.iter().map(OsStr::new).collect::<Vec<_>>(), deadline)?;
        if head.code() == Some(1) { return Ok(Vec::new()); } // newly initialized, no history yet
        if !head.success() { return Err(HistoryError::Failed); }
        let args = [&*git_dir_arg, &*tree_arg, "log", "-12", "--no-color", "--no-show-signature",
            "--no-notes", "--no-decorate", "-z", "--format=tformat:%H%x00%cs%x00%s", "HEAD", "--"];
        let (status, log) = command(git, &worktree, &common_arg, &objects_arg, &args.iter().map(OsStr::new).collect::<Vec<_>>(), deadline)?;
        if !status.success() { return Err(HistoryError::Failed); }
        parse(&log)
    }
}

// UI and transport are deliberately absent from the stand-alone reader tests.
#[derive(Default, Hash)]
pub struct History {
    next: u64,
    open: Option<HistoryOpen>,
}
#[derive(Hash)]
struct HistoryOpen {
    session_id: String,
    base: String,
    dir: String,
    generation: u64,
    result: Option<Result<Vec<Commit>, HistoryError>>,
}
impl History {
    fn for_session(&self, sid: &str, base: &str, dir: &str) -> Option<&HistoryOpen> {
        self.open.as_ref().filter(|open| open.session_id == sid && open.base == base && open.dir == dir)
    }
}
fn local_history_target(host: &dyn ReviewHost, sid: &str) -> Option<(String, String)> {
    let server = host.live_server()?;
    if !server.android_embedded() || !host.route_matches_server() { return None; }
    let dir = host.session_directory(sid)?;
    let sr = host.review().session_for(sid, Some(&server.base))?;
    if dir.is_empty() || sr.mode != ChangeMode::Git || !sr.load.ready() || sr.load.no_git() { return None; }
    Some((server.base.clone(), dir.to_owned()))
}
pub fn read_history(server: &opencode_kit::client::Server, base: &str, dir: &str)
    -> Result<Vec<Commit>, HistoryError>
{
    if !server.android_embedded() || server.base != base { return Err(HistoryError::Outside); }
    let home = std::env::var_os("HOME").ok_or(HistoryError::Unavailable)?;
    let bin = std::env::var_os("GIT_EXEC_PATH").ok_or(HistoryError::Unavailable)?;
    let git = std::path::Path::new(&bin).join("git");
    if !git.is_absolute() { return Err(HistoryError::Unavailable); }
    history_reader::read(&git, std::path::Path::new(&home), std::path::Path::new(dir))
}
fn wording(ru: &'static str, en: &'static str) -> &'static str {
    if opencode_i18n::locale().id() == "ru" { ru } else { en }
}
pub fn history_button<H: ReviewHost + 'static>(host: &H, p: &Pal, sid: &str) -> Option<El> {
    let (base, dir) = local_history_target(host, sid)?;
    let open = host.review().git_history.for_session(sid, &base, &dir).is_some();
    let label = if open { wording("Вернуться к изменениям", "Back to changes") }
        else { wording("История коммитов", "Commit history") };
    let sid = sid.to_owned();
    Some(row().key("android-git-history-button").w_full().min_h(44.0).center().px(8.0)
        .role("button").label(label).radius(4.0).fill(p.q.neutral)
        .focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move |s: &mut H, tx: &mut Tx| {
            if local_history_target(s, &sid) != Some((base.clone(), dir.clone())) { return; }
            let state = &mut s.review_mut().git_history;
            if state.for_session(&sid, &base, &dir).is_some() {
                state.open = None;
                tx.instant();
                return;
            }
            state.next = state.next.wrapping_add(1);
            let generation = state.next;
            state.open = Some(HistoryOpen { session_id: sid.clone(), base: base.clone(), dir: dir.clone(),
                generation, result: None });
            s.spawn_job(ReviewJob::ReadGitHistory { session_id: sid.clone(), base: base.clone(),
                dir: dir.clone(), generation });
            tx.instant();
        }))
}
pub fn history_panel<H: ReviewHost + 'static>(host: &H, p: &Pal, sid: &str) -> Option<El> {
    use opencode_ui::scroller::{Bar, scroller};
    let (base, dir) = local_history_target(host, sid)?;
    let open = host.review().git_history.for_session(sid, &base, &dir)?;
    let mut list = col().key("android-git-history-list").w_full().gap(12.0).px(12.0).py(10.0);
    match &open.result {
        None => list = list.child(text(wording("Загрузка истории…", "Loading history…")).font(UI).color(p.muted)),
        Some(Ok(commits)) if commits.is_empty() => {
            list = list.child(text(wording("Коммитов пока нет", "No commits yet")).font(UI).color(p.muted))
        }
        Some(Ok(commits)) => for commit in commits {
            let label = if commit.subject.is_empty() { wording("Без сообщения", "No message").to_owned() } else { commit.subject.clone() };
            list = list.child(col().key(commit.hash.clone()).w_full().gap(3.0).min_w(0.0)
                .child(text(label).font(UI_MED).color(p.text).wrap_anywhere())
                .child(text(format!("{}  {}", &commit.hash[..10], commit.date)).font(UI).color(p.muted).wrap()));
        },
        Some(Err(error)) => {
            let message = match error {
                HistoryError::Outside => wording("История доступна для локальных проектов OpenCode.", "History is available for local OpenCode projects."),
                HistoryError::Timeout => wording("Git не ответил вовремя. Откройте историю повторно.", "Git timed out. Reopen history to retry."),
                HistoryError::TooLarge => wording("Слишком большой вывод Git.", "Git output is too large."),
                HistoryError::Unavailable => wording("Локальный Git недоступен.", "Local Git is unavailable."),
                HistoryError::Failed | HistoryError::Invalid => wording("Не удалось прочитать историю Git.", "Could not read Git history."),
            };
            list = list.child(text(message).font(UI).color(p.danger).wrap());
        }
    }
    Some(scroller("android-git-history-scroll").bar(Bar::MenuScroll)
        .build::<H>(p, col().w_full().grow(1.0).min_h(0.0), list))
}
// A separate review screen: inspect the exact prepared index, then enter a
// message and explicitly commit. Never stage, push, or run on a text submit.
#[derive(Hash)]
enum CommitPhase { Loading, Ready(CommitPreview), Running, Done(Result<String, CommitError>), Failed(CommitError) }
struct CommitOpen {
    sid: String, base: String, dir: String, generation: u64, phase: CommitPhase,
    queue: Option<std::sync::Weak<()>>,
}
impl CommitOpen {
    fn alive(&self) -> bool { self.queue.as_ref().is_none_or(|queue| queue.strong_count() > 0) }
    fn matches(&self, sid: &str, base: &str, dir: &str) -> bool { self.sid == sid && self.base == base && self.dir == dir }
}
#[derive(Default)]
pub struct CommitUi { next: u64, open: Option<CommitOpen>, edit: rune::TextEdit }
impl std::hash::Hash for CommitUi {
    fn hash<H: std::hash::Hasher>(&self, h: &mut H) {
        use std::hash::Hash;
        self.next.hash(h);
        self.open.as_ref().map(|o| (&o.sid, &o.base, &o.dir, o.generation, &o.phase, o.alive())).hash(h);
        (&self.edit.text, self.edit.anchor, self.edit.focus, self.edit.focused, self.edit.preedit()).hash(h);
    }
}
impl CommitUi {
    fn for_session(&self, sid: &str, base: &str, dir: &str) -> Option<&CommitOpen> { self.open.as_ref().filter(|o| o.matches(sid, base, dir)) }
    fn busy(&self) -> bool { self.open.as_ref().is_some_and(|o| matches!(o.phase, CommitPhase::Running) && o.alive()) }
}
fn commit_here(host: &dyn ReviewHost, sid: &str) -> Option<(String, String)> {
    let server = host.live_server()?;
    if !server.android_embedded() || !host.route_matches_server() { return None; }
    Some((server.base.clone(), host.session_directory(sid)?.to_owned()))
}
fn commit_target(host: &dyn ReviewHost, sid: &str) -> Option<(String, String)> {
    if !host.android_git_writable() { return None; }
    local_history_target(host, sid)
}
fn commit_paths(server: &opencode_kit::client::Server, base: &str) -> Result<(std::path::PathBuf, std::path::PathBuf), CommitError> {
    if !server.android_embedded() || server.base != base { return Err(CommitError::Outside); }
    let home = std::env::var_os("HOME").ok_or(CommitError::Unavailable)?;
    let bin = std::env::var_os("GIT_EXEC_PATH").ok_or(CommitError::Unavailable)?;
    let git = std::path::Path::new(&bin).join("git");
    if !git.is_absolute() { return Err(CommitError::Unavailable); }
    Ok((git, home.into()))
}
pub fn read_commit_preview(server: &opencode_kit::client::Server, base: &str, dir: &str) -> Result<CommitPreview, CommitError> {
    let (git, home) = commit_paths(server, base)?;
    history_reader::preview_commit(&git, &home, std::path::Path::new(dir))
}
pub fn write_commit(server: &opencode_kit::client::Server, base: &str, dir: &str, request: &CommitRequest) -> Result<String, CommitError> {
    let (git, home) = commit_paths(server, base)?;
    history_reader::commit_staged(&git, &home, std::path::Path::new(dir), request)
}
fn commit_error(error: &CommitError) -> &'static str {
    match error {
        CommitError::NoStaged => wording("Нет подготовленных изменений. Добавьте только нужные файлы в индекс через терминал (`git add -- имя_файла`).", "No staged changes. Stage only the intended files in the terminal (`git add -- file`)."),
        CommitError::Identity => wording("Укажите имя и email автора в настройках Git этого репозитория.", "Configure the author name and email in this Git repository."),
        CommitError::Outside => wording("Коммит доступен только в локальном проекте OpenCode.", "Committing is available only in a local OpenCode project."),
        CommitError::Unsupported => wording("Нужен обычный локальный репозиторий с существующей веткой и локальным автором. Особые настройки, хуки, подписи и незавершённые операции не поддерживаются; используйте терминал.", "Requires an ordinary local repository root, an existing branch and local author. Special config, hooks, signing and unfinished operations are not supported; use the terminal."),
        CommitError::Stale => wording("Индекс, ветка или автор изменились. Вернитесь и проверьте список заново.", "The index, branch or author changed. Go back and review the list again."),
        CommitError::Busy => wording("Git занят или превысил время ожидания. Проверьте состояние репозитория.", "Git is busy or timed out. Check the repository status."),
        CommitError::TooLarge => wording("Снимок слишком большой для этой панели. Используйте терминал.", "This snapshot is too large for this panel. Use the terminal."),
        CommitError::Uncertain => wording("Статус коммита неизвестен. Сначала проверьте историю, не повторяйте коммит вслепую.", "Commit outcome is unknown. Check Git history before retrying."),
        CommitError::Unavailable => wording("Локальный Git недоступен.", "Local Git is unavailable."),
        CommitError::Invalid => wording("Некорректное сообщение или данные Git.", "Invalid message or Git data."),
        CommitError::Failed => wording("Не удалось создать коммит. Проверьте состояние репозитория.", "Could not create the commit. Check the repository status."),
    }
}
pub fn commit_button<H: ReviewHost + 'static>(host: &H, p: &Pal, sid: &str) -> Option<El> {
    let (base, dir) = commit_here(host, sid)?;
    let state = &host.review().git_commit;
    let open = state.for_session(sid, &base, &dir).is_some();
    if !open && commit_target(host, sid).is_none() { return None; }
    let label = if open { wording("Вернуться к изменениям", "Back to changes") } else { wording("Коммит из индекса", "Commit staged changes") };
    let disabled = state.busy();
    let sid = sid.to_owned();
    Some(row().key("android-git-commit-button").w_full().min_h(44.0).center().px(8.0)
        .role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled)
        .focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move |s: &mut H, tx: &mut Tx| {
            if commit_here(s, &sid) != Some((base.clone(), dir.clone())) || s.review().git_commit.busy() { return; }
            if s.review().git_commit.for_session(&sid, &base, &dir).is_some() {
                s.review_mut().git_commit.open = None;
                s.review_mut().git_commit.edit = rune::TextEdit::default();
                tx.instant(); return;
            }
            if commit_target(s, &sid) != Some((base.clone(), dir.clone())) { return; }
            let queue = s.server_jobs_token();
            let state = &mut s.review_mut().git_commit;
            state.next = state.next.wrapping_add(1);
            let generation = state.next;
            state.edit = rune::TextEdit::default();
            state.open = Some(CommitOpen { sid: sid.clone(), base: base.clone(), dir: dir.clone(), generation, phase: CommitPhase::Loading, queue });
            s.spawn_job(ReviewJob::PreviewGitCommit { session_id: sid.clone(), base: base.clone(), dir: dir.clone(), generation });
            tx.instant();
        }))
}
pub fn commit_panel<H: ReviewHost + 'static>(host: &H, p: &Pal, sid: &str) -> Option<El> {
    use opencode_ui::scroller::{Bar, scroller};
    use rune_kit::TextInput;
    let (base, dir) = commit_here(host, sid)?;
    let state = &host.review().git_commit;
    let open = state.for_session(sid, &base, &dir)?;
    let mut list = col().key("android-git-commit-list").w_full().min_w(0.0).gap(10.0).px(12.0).py(10.0)
        .child(text(wording("Только изменения в индексе", "Only staged changes")).font(UI_MED).color(p.text).wrap())
        .child(text(dir.clone()).font(UI).color(p.muted).wrap_anywhere());
    match &open.phase {
        CommitPhase::Loading if open.alive() => list = list.child(text(wording("Читаю индекс…", "Reading staged changes…")).font(UI).color(p.muted)),
        CommitPhase::Running if open.alive() => list = list.child(text(wording("Создаю локальный коммит…", "Creating local commit…")).font(UI).color(p.muted)),
        CommitPhase::Loading | CommitPhase::Running => list = list.child(text(commit_error(&CommitError::Uncertain)).font(UI).color(p.danger).wrap()),
        CommitPhase::Failed(error) | CommitPhase::Done(Err(error)) => list = list.child(text(commit_error(error)).font(UI).color(p.danger).wrap()),
        CommitPhase::Done(Ok(id)) => list = list.child(text(wording("Локальный коммит создан", "Local commit created")).font(UI_MED).color(p.text).wrap())
            .child(text(id.clone()).font(UI).color(p.muted).wrap_anywhere()),
        CommitPhase::Ready(preview) => {
            list = list.child(text(format!("{}: {}", wording("Ветка", "Branch"), preview.branch.strip_prefix("refs/heads/").unwrap_or(&preview.branch))).font(UI_MED).color(p.text).wrap_anywhere())
                .child(text(format!("{}: {}", wording("Автор", "Author"), preview.author)).font(UI).color(p.muted).wrap_anywhere())
                .child(text(format!("{}: {}", wording("Родительский коммит", "Parent commit"), preview.parent)).font(UI).color(p.muted).wrap_anywhere())
                .child(text(wording("Рабочие файлы не изменятся. Новые файлы автоматически не добавляются. Ничего не отправляется в сеть.", "Working files are unchanged. No files are staged automatically. Nothing is sent to a remote.")).font(UI).color(p.muted).wrap());
            list = list.child(text(wording("Режим и первые 12 знаков ID старого и нового объекта (не предпросмотр содержимого)", "Old/new file mode and first 12 object-ID characters (not a content diff)")).font(UI).color(p.muted).wrap());
            for file in &preview.files {
                let summary = format!("{} {}… → {} {}…", file.old_mode, &file.old_oid[..12], file.new_mode, &file.new_oid[..12]);
                let accessible = format!("{} {}: {} {} → {} {}", file.status, file.path, file.old_mode, file.old_oid, file.new_mode, file.new_oid);
                list = list.child(col().w_full().min_w(0.0).gap(3.0).label(accessible)
                    .child(text(format!("{}  {}", file.status, file.path)).font(UI_MED).color(p.text).wrap_anywhere())
                    .child(text(summary).font(UI).color(p.muted).wrap_anywhere()));
            }
            let label = wording("Сообщение коммита", "Commit message");
            let input = TextInput::new(&state.edit).large().width(None).label(label).max_len(240)
                .selection_style(p.field_selection).on_edit(|s: &mut H| &mut s.review_mut().git_commit.edit)
                .build(&opencode_ui::palette::kit(p)).key("android-git-commit-message");
            let confirm = wording("Создать локальный коммит", "Create local commit");
            let disabled = state.edit.preedit().is_some() || !history_reader::valid_message(&state.edit.text) || commit_target(host, sid).is_none();
            let sid = sid.to_owned(); let generation = open.generation;
            list = list.child(text(label).font(UI_MED).color(p.text)).child(input)
                .child(text(wording("Одна строка, не больше 240 байт UTF-8", "One line, at most 240 UTF-8 bytes")).font(UI).color(p.muted).wrap())
                .child(row().key("android-git-commit-confirm").w_full().min_h(44.0).center().px(8.0)
                    .role("button").label(confirm).radius(4.0).fill(p.q.neutral).disabled(disabled)
                    .focus_default(p).hover(p.hover).press(p.pressed)
                    .child(text(confirm).font(UI_MED).color(p.text).wrap())
                    .on_press(move |s: &mut H, tx: &mut Tx| {
                        if commit_target(s, &sid) != Some((base.clone(), dir.clone())) { return; }
                        let state = &s.review().git_commit;
                        let Some(open) = state.for_session(&sid, &base, &dir).filter(|o| o.generation == generation) else { return; };
                        let CommitPhase::Ready(preview) = &open.phase else { return; };
                        if state.edit.preedit().is_some() || !history_reader::valid_message(&state.edit.text) { return; }
                        let request = CommitRequest { preview: preview.clone(), message: state.edit.text.trim().to_owned() };
                        let queue = s.server_jobs_token();
                        let state = &mut s.review_mut().git_commit;
                        if let Some(open) = &mut state.open { open.phase = CommitPhase::Running; open.queue = queue; }
                        state.edit.focused = false;
                        s.spawn_job(ReviewJob::CommitStaged { session_id: sid.clone(), base: base.clone(), dir: dir.clone(), generation, request });
                        tx.instant();
                    }));
        }
    }
    Some(scroller("android-git-commit-scroll").bar(Bar::MenuScroll).build::<H>(p, col().w_full().grow(1.0).min_h(0.0), list))
}
pub(super) fn commit_preview_completed(host: &mut dyn ReviewHost, sid: &str, base: &str, dir: &str, generation: u64, result: Result<CommitPreview, CommitError>, tx: &mut Tx) {
    let state = &mut host.review_mut().git_commit;
    let Some(open) = &mut state.open else { return; };
    if !open.matches(sid, base, dir) || open.generation != generation || !matches!(open.phase, CommitPhase::Loading) { return; }
    open.phase = match result { Ok(preview) => CommitPhase::Ready(preview), Err(error) => CommitPhase::Failed(error) };
    tx.instant();
}
pub(super) fn commit_completed(host: &mut dyn ReviewHost, sid: &str, base: &str, dir: &str, generation: u64, result: Result<String, CommitError>, tx: &mut Tx) {
    let success = result.is_ok();
    let state = &mut host.review_mut().git_commit;
    let Some(open) = &mut state.open else { return; };
    if !open.matches(sid, base, dir) || open.generation != generation || !matches!(open.phase, CommitPhase::Running) { return; }
    open.phase = CommitPhase::Done(result);
    state.edit = rune::TextEdit::default();
    if success {
        let history = &mut host.review_mut().git_history;
        if history.for_session(sid, base, dir).is_some() { history.open = None; }
        if commit_here(host, sid) == Some((base.to_owned(), dir.to_owned())) {
            super::note_branch_updated(host, dir, None);
            super::refresh(host, sid);
        }
    }
    tx.instant();
}

pub(super) fn history_completed(host: &mut dyn ReviewHost, sid: &str, base: &str, dir: &str,
    generation: u64, result: Result<Vec<Commit>, HistoryError>, tx: &mut Tx) {
    // A reply may arrive while another chat is in view. Match the saved request; its view is only rendered for the original target.
    let history = &mut host.review_mut().git_history;
    let Some(open) = &mut history.open else { return; };
    if open.session_id != sid || open.base != base || open.dir != dir || open.generation != generation { return; }
    open.result = Some(result);
    tx.instant();
}
