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
pub use history_reader::{BranchBase, BranchError, BranchPreview, BranchSelection, Commit, CommitError, CommitPreview, CommitRequest, HistoryError, StageError, StageOperation, StagePreview, StageSelection};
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
        direct_ref_matches(meta, &snapshot.branch, &snapshot.parent)
    }
    fn direct_ref_matches(meta: &Path, branch: &str, parent: &str) -> bool {
        // A no-deref update with an old OID may still prepare if a direct
        // branch was switched to a same-parent symbolic alias. Require the
        // actual direct ref under Git's prepared branch lock, not its resolved
        // value. Files-backed packed refs contain only OID/refname records.
        match small_text(&meta.join(branch)) {
            Ok(Some(loose)) => loose.strip_suffix('\n') == Some(parent),
            Ok(None) => {
                let Ok(Some(packed)) = small_text(&meta.join("packed-refs")) else { return false; };
                let mut matches = 0;
                for line in packed.lines() {
                    if line.starts_with('#') || line.starts_with('^') || line.is_empty() { continue; }
                    let Some((hash, name)) = line.split_once(' ') else { return false; };
                    if !oid(hash) { return false; }
                    if name == branch {
                        if hash != parent { return false; }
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
    #[derive(Clone, Copy, Hash, PartialEq, Eq)]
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

    // Staging is intentionally narrower than `git add`: only explicitly chosen
    // existing regular tracked paths from the Review pane, at most twenty.
    // No filters, text conversion, deletes, renames, new files or automatic
    // selections. Use Git's object/index plumbing without invoking a shell.
    const MAX_SELECTED: usize = 20;
    const MAX_FILE: u64 = 8 * 1024 * 1024;
    const MAX_STAGE_BYTES: usize = 24 * 1024 * 1024;
    const MAX_INDEX_REPORT: usize = 2 * 1024 * 1024;
    #[derive(Debug, Clone, Hash, Eq, PartialEq)]
    pub enum StageError { Guard(CommitError), Selection, UnsafePath, NotTracked, Conversion, NoChange, Stale, TooLarge, Uncertain, LockCleanupUncertain }
    impl From<CommitError> for StageError { fn from(error: CommitError) -> Self { Self::Guard(error) } }
    impl From<HistoryError> for StageError { fn from(error: HistoryError) -> Self { Self::Guard(error.into()) } }
    #[derive(Clone, Hash, Eq, PartialEq)]
    struct StageStamp { id: FileIdentity, bytes: u64, modified: Option<std::time::SystemTime>, #[cfg(unix)] ctime: (i64,i64) }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct StageFile { pub path: String, pub old_mode: String, pub old_oid: String, pub new_mode: String, pub new_oid: String, stamp: Option<StageStamp> }
    #[derive(Clone, Copy, Hash, Eq, PartialEq)]
    pub enum StageOperation { Stage, Unstage }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct StagePreview { pub operation: StageOperation, pub branch: String, pub parent: String, pub files: Vec<StageFile>, index_oid: String, config_oid: String, index_id: FileIdentity, repo_id: FileIdentity, tree_id: FileIdentity }
    #[derive(Clone)]
    pub struct StageSelection { pub operation: StageOperation, pub paths: Vec<String> }
    impl std::fmt::Debug for StageSelection {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("StageSelection(<private>)") }
    }
    impl std::fmt::Debug for StagePreview {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("StagePreview(<private>)") }
    }
    // Reject invisible format/bidi controls and misleading whitespace before
    // presenting a path or branch for explicit approval. This conservative
    // display guard is not a Unicode confusable or general secret detector.
    fn stage_display_safe(value: &str) -> bool {
        !value.chars().any(|c| c.is_control() || (c.is_whitespace() && c != ' ')
            || matches!(c, '\u{00ad}' | '\u{034f}' | '\u{061c}' | '\u{115f}'..='\u{1160}'
                | '\u{17b4}'..='\u{17b5}' | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{3164}'
                | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{ffa0}' | '\u{fff0}'..='\u{fff8}'
                | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{e0fff}'))
    }
    pub(super) fn stageable_path(path: &str) -> bool {
        if !printable(path, 512) || !stage_display_safe(path) || path.contains(['\\', ':']) { return false; }
        for part in path.split('/') {
            let normal = part.to_ascii_lowercase();
            if part.is_empty() || part.trim()!=part || matches!(part, "." | "..") { return false; }
            // Known credential filenames AND directories are excluded at
            // every level. Arbitrary source can still contain secrets.
            if normal == ".env" || normal.starts_with(".env.") || matches!(normal.as_str(),
                ".git" | ".keys" | "keys" | ".ssh" | ".aws" | ".gnupg" | ".kube" | ".docker"
                | ".secret" | "secret" | ".secrets" | "secrets" | ".credentials" | "credentials"
                | ".tokens" | "tokens" | "private_keys" | "private-keys"
                | ".npmrc" | ".pypirc" | ".netrc" | ".git-credentials" | ".gitmodules" | ".gitattributes"
                | "credentials.json" | "secrets.json" | "auth.json" | "token.json" | "id_rsa" | "id_ed25519")
                || [".pem", ".key", ".pfx", ".p12", ".jks", ".keystore"].iter().any(|suffix| normal.ends_with(*suffix)) { return false; }
        }
        true
    }
    fn stage_global_attributes(home: &Path) -> Result<(), StageError> {
        // The isolated Git process never reads system/global configuration.
        // Do not silently bypass an app-owned default attributes file either:
        // it can request content conversion without a global gitconfig.
        // Refuse the feature rather than read, follow or modify these files.
        let home = home.canonicalize().map_err(|_| CommitError::Outside)?;
        for config in [home.join(".config"), home.join("config")] {
            match metadata(&config).map_err(|_| StageError::Conversion)? {
                None => continue,
                Some(m) if m.is_dir() => {},
                _ => return Err(StageError::Conversion),
            }
            let git = config.join("git");
            match metadata(&git).map_err(|_| StageError::Conversion)? {
                None => continue,
                Some(m) if m.is_dir() => {},
                _ => return Err(StageError::Conversion),
            }
            if metadata(&git.join("attributes")).map_err(|_| StageError::Conversion)?.is_some() { return Err(StageError::Conversion); }
        }
        Ok(())
    }
    // Bounded stdin for plumbing hashes/index-info; Git still inherits the
    // same empty environment, forbidden protocols, hooks and lazy fetch guard.
    impl CommitRepo {
        fn stage_command(&self, git: &Path, args: &[&str], input: Option<&[u8]>, index: Option<&Path>, limit: usize, deadline: Instant) -> Result<Vec<u8>, StageError> {
            use std::io::Write;
            if Instant::now() >= deadline { return Err(CommitError::Busy.into()); }
            let git_dir = format!("--git-dir={}", git_path(&self.meta)?);
            let worktree = format!("--work-tree={}", git_path(&self.tree)?);
            let mut argv = vec![git_dir.as_str(), worktree.as_str(), "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.attributesFile=/dev/null", "--literal-pathspecs"];
            argv.extend_from_slice(args);
            let mut cmd = git_command(git, &self.tree, &git_path(&self.meta)?, &git_path(&self.objects)?, &argv.iter().map(OsStr::new).collect::<Vec<_>>(), index)?;
            cmd.env("GIT_ATTR_NOSYSTEM", "1");
            let mut child = cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| CommitError::Unavailable)?;
            let Some(pipe) = child.stdout.take() else { let _ = child.kill(); let _ = child.wait(); return Err(CommitError::Failed.into()); };
            let reader = std::thread::spawn(move || {
                let mut bytes = Vec::new(); pipe.take((limit + 1) as u64).read_to_end(&mut bytes).map(|_| bytes)
            });
            let writer = input.map(|bytes| {
                let bytes = bytes.to_vec();
                let pipe = child.stdin.take();
                std::thread::spawn(move || pipe.ok_or(std::io::ErrorKind::BrokenPipe)?.write_all(&bytes))
            });
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break Ok(status),
                    Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                    Ok(None) => break Err(CommitError::Busy),
                    Err(_) => break Err(CommitError::Failed),
                }
            };
            if status.is_err() { let _ = child.kill(); let _ = child.wait(); }
            let written = writer.map(|w| w.join().ok().is_some_and(|r| r.is_ok())).unwrap_or(true);
            let bytes = reader.join().map_err(|_| CommitError::Failed)?.map_err(|_| CommitError::Failed)?;
            if bytes.len() > limit { return Err(StageError::TooLarge); }
            if !status?.success() || !written { return Err(CommitError::Failed.into()); }
            Ok(bytes)
        }
        fn raw_hash(&self, git: &Path, bytes: &[u8], write: bool, deadline: Instant) -> Result<String, StageError> {
            let args = if write { vec!["hash-object", "-w", "--stdin", "--no-filters"] } else { vec!["hash-object", "--stdin", "--no-filters"] };
            let result = self.stage_command(git, &args, Some(bytes), None, 128, deadline)?;
            let text = std::str::from_utf8(&result).map_err(|_| CommitError::Invalid)?.trim_end_matches(['\r','\n']);
            if !oid(text) { return Err(CommitError::Invalid.into()); }
            Ok(text.to_owned())
        }
        fn stage_policy(&self, git: &Path, deadline: Instant) -> Result<(bool, String), StageError> {
            // Same ordinary repo/config/identity restriction as commit. Raw
            // bytes are staged only where normal Git would not convert them.
            self.identity(git, deadline)?;
            let raw = self.run(git, &["config", "--local", "--no-includes", "--null", "--list"], None, deadline)?;
            let text = std::str::from_utf8(&raw).map_err(|_| CommitError::Unsupported)?;
            let mut filemode = cfg!(unix);
            for pair in text.strip_suffix('\0').unwrap_or(text).split('\0') {
                let (key, value) = pair.split_once('\n').ok_or(CommitError::Unsupported)?;
                let value = value.to_ascii_lowercase();
                let off = matches!(value.as_str(), "false" | "no" | "off" | "0");
                if key.eq_ignore_ascii_case("core.autocrlf") || key.eq_ignore_ascii_case("core.safecrlf") {
                    if !off { return Err(StageError::Conversion); }
                }
                if key.eq_ignore_ascii_case("core.filemode") {
                    filemode = if off { false } else if matches!(value.as_str(), "true" | "yes" | "on" | "1") { true } else { return Err(CommitError::Unsupported.into()); };
                }
            }
            let config = small_text(&self.meta.join("config"))?.ok_or(CommitError::Unsupported)?;
            Ok((filemode, self.raw_hash(git, config.as_bytes(), false, deadline)?))
        }
        fn stage_branch(&self, git: &Path, deadline: Instant) -> Result<(String, String), StageError> {
            let branch = self.line(git, &["symbolic-ref", "--no-recurse", "-q", "HEAD"], None, deadline).map_err(|_| CommitError::Unsupported)?;
            if !branch.starts_with("refs/heads/") || !stage_display_safe(&branch) || branch.len() > 320 || self.run(git, &["check-ref-format", &branch], None, deadline).is_err() { return Err(CommitError::Unsupported.into()); }
            let parent = self.line(git, &["rev-parse", "--verify", "HEAD^{commit}"], None, deadline).map_err(|_| CommitError::Unsupported)?;
            if !oid(&parent) || !direct_ref_matches(&self.meta, &branch, &parent) { return Err(CommitError::Unsupported.into()); }
            Ok((branch, parent))
        }
        fn raw_attributes(&self, git: &Path, path: &str, deadline: Instant) -> Result<(), StageError> {
            // Do not allow linked attribute files to redirect Git outside the
            // selected project. Index-backed attributes remain ordinary Git
            // blob reads with alternates/lazy fetch disabled by repo guards.
            let check_file = |attr: PathBuf| -> Result<(),StageError> {
                if let Some(meta) = metadata(&attr)? {
                    if !meta.is_file() || meta.len() > LIMIT as u64 || attr.canonicalize().ok().as_ref() != Some(&attr) { return Err(StageError::UnsafePath); }
                    #[cfg(unix)] { use std::os::unix::fs::MetadataExt; if meta.nlink()!=1 { return Err(StageError::UnsafePath); } }
                }
                Ok(())
            };
            check_file(self.meta.join("info/attributes"))?;
            let full = self.tree.join(path);
            for parent in full.parent().ok_or(StageError::UnsafePath)?.ancestors().take_while(|p| p.starts_with(&self.tree)) {
                check_file(parent.join(".gitattributes"))?;
            }
            let raw = self.stage_command(git, &["check-attr", "-z", "filter", "text", "eol", "ident", "working-tree-encoding", "--", path], None, None, LIMIT, deadline)?;
            let raw = raw.strip_suffix(&[0]).ok_or(CommitError::Invalid)?;
            let fields: Vec<&[u8]> = raw.split(|b| *b == 0).collect();
            let attrs = ["filter", "text", "eol", "ident", "working-tree-encoding"];
            if fields.len() != attrs.len() * 3 { return Err(CommitError::Invalid.into()); }
            for (record, attr) in fields.chunks_exact(3).zip(attrs) {
                if record[0] != path.as_bytes() || record[1] != attr.as_bytes() { return Err(CommitError::Invalid.into()); }
                if !matches!(record[2], b"unspecified" | b"unset") { return Err(StageError::Conversion); }
            }
            Ok(())
        }
        fn tracked_head(&self, git: &Path, parent: &str, path: &str, deadline: Instant) -> Result<(String,String), StageError> {
            let raw = self.stage_command(git, &["ls-tree", "-z", parent, "--", path], None, None, LIMIT, deadline)?;
            let row = raw.strip_suffix(&[0]).ok_or(StageError::NotTracked)?;
            let tab = row.iter().position(|b| *b == b'\t').ok_or(StageError::NotTracked)?;
            let fields: Vec<_> = std::str::from_utf8(&row[..tab]).map_err(|_| StageError::NotTracked)?.split(' ').collect();
            if row[tab+1..] != *path.as_bytes() || fields.len()!=3 || !matches!(fields[0], "100644" | "100755") || fields[1]!="blob" || !oid(fields[2]) { return Err(StageError::NotTracked); }
            Ok((fields[0].to_owned(), fields[2].to_owned()))
        }
    }
    // The pinned Git's debug records are the exact index entry, stage and stat
    // fields/flags. Preserve every unselected record byte-for-byte, not just
    // its pathname and OID. Unknown/malformed record layout fails closed.
    #[derive(Clone, PartialEq, Eq)]
    struct IndexRecord { mode: String, oid: String, debug: Vec<u8>, flags: String }
    type IndexRecords = std::collections::BTreeMap<Vec<u8>, IndexRecord>;
    fn parse_index(mut data: &[u8]) -> Result<IndexRecords, StageError> {
        let mut records = IndexRecords::new();
        while !data.is_empty() {
            let nul = data.iter().position(|b| *b == 0).ok_or(CommitError::Invalid)?;
            let row = &data[..nul];
            let tab = row.iter().position(|b| *b == b'\t').ok_or(CommitError::Invalid)?;
            let header: Vec<_> = std::str::from_utf8(&row[..tab]).map_err(|_| CommitError::Invalid)?.split(' ').collect();
            if header.len() != 3 || !oid(header[1]) || header[2] != "0" { return Err(CommitError::Unsupported.into()); }
            let path = row[tab+1..].to_vec();
            if path.is_empty() { return Err(CommitError::Invalid.into()); }
            data = &data[nul+1..];
            let original = data;
            let mut flags = None;
            for prefix in [b"  ctime: ".as_slice(), b"  mtime: ", b"  dev: ", b"  uid: ", b"  size: "] {
                let end = data.iter().position(|b| *b == b'\n').ok_or(CommitError::Invalid)?;
                let line = &data[..end];
                if !line.starts_with(prefix) { return Err(CommitError::Invalid.into()); }
                if prefix == b"  size: " {
                    let text = std::str::from_utf8(line).map_err(|_| CommitError::Invalid)?;
                    let value = text.split_once("\tflags: ").ok_or(CommitError::Invalid)?.1;
                    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(CommitError::Invalid.into()); }
                    flags = Some(value.to_owned());
                }
                data = &data[end+1..];
            }
            let debug = original[..original.len()-data.len()].to_vec();
            let entry = IndexRecord { mode: header[0].to_owned(), oid: header[1].to_owned(), debug, flags: flags.ok_or(CommitError::Invalid)? };
            if records.insert(path, entry).is_some() { return Err(CommitError::Unsupported.into()); }
        }
        Ok(records)
    }
    fn read_index_records(repo: &CommitRepo, git: &Path, index: Option<&Path>, deadline: Instant) -> Result<IndexRecords, StageError> {
        parse_index(&repo.stage_command(git, &["ls-files", "--stage", "--debug", "-z"], None, index, MAX_INDEX_REPORT, deadline)?)
    }
    struct Captured { bytes: Vec<u8>, mode: String, stamp: StageStamp }
    fn capture_stage_file(repo: &CommitRepo, path: &str, old_mode: &str, filemode: bool) -> Result<Captured, StageError> {
        if !stageable_path(path) { return Err(StageError::UnsafePath); }
        let full = repo.tree.join(path);
        if full.canonicalize().ok().as_ref() != Some(&full) { return Err(StageError::UnsafePath); }
        let before = metadata(&full)?.ok_or(StageError::NotTracked)?;
        if !before.is_file() { return Err(StageError::UnsafePath); }
        if before.len() > MAX_FILE { return Err(StageError::TooLarge); }
        #[cfg(unix)] { use std::os::unix::fs::MetadataExt; if before.nlink() != 1 { return Err(StageError::UnsafePath); } }
        let mut options = std::fs::OpenOptions::new(); options.read(true);
        #[cfg(target_os = "android")] { use std::os::unix::fs::OpenOptionsExt; options.custom_flags(0x20000 | 0x800); } // O_NOFOLLOW | O_NONBLOCK
        let mut file = options.open(&full).map_err(|_| StageError::UnsafePath)?;
        let opened = file.metadata().map_err(|_| StageError::UnsafePath)?;
        if !opened.is_file() || identity(&before) != identity(&opened) || opened.len()!=before.len() { return Err(StageError::Stale); }
        let mut bytes = Vec::new();
        (&mut file).take(MAX_FILE+1).read_to_end(&mut bytes).map_err(|_| CommitError::Failed)?;
        let after = file.metadata().map_err(|_| StageError::Stale)?;
        if bytes.len() as u64 > MAX_FILE { return Err(StageError::TooLarge); }
        if after.len()!=opened.len() || bytes.len() as u64!=after.len() || after.modified().ok()!=opened.modified().ok() || full.canonicalize().ok().as_ref()!=Some(&full) || path_identity(&full, false).ok()!=Some(identity(&after)) { return Err(StageError::Stale); }
        #[cfg(unix)] { use std::os::unix::fs::MetadataExt; if after.nlink()!=1 || after.mode()!=opened.mode() || after.ctime()!=opened.ctime() || after.ctime_nsec()!=opened.ctime_nsec() { return Err(StageError::Stale); } }
        #[cfg(unix)] let mode = if filemode { use std::os::unix::fs::MetadataExt; if after.mode() & 0o100 != 0 { "100755" } else { "100644" } } else { old_mode };
        #[cfg(windows)] let mode = { if filemode { return Err(CommitError::Unsupported.into()); } old_mode };
        let stamp = StageStamp { id: identity(&after), bytes: after.len(), modified: after.modified().ok(), #[cfg(unix)] ctime: { use std::os::unix::fs::MetadataExt; (after.ctime(),after.ctime_nsec()) } };
        Ok(Captured { bytes, mode: mode.to_owned(), stamp })
    }
    // Unstaging replaces a logical index entry with its existing HEAD
    // blob/mode. It never follows, opens, stats, hashes or rewrites the
    // corresponding working path, including a missing or linked file.
    // Candidates come from the actual local index vs. HEAD, not session
    // review metadata. The existing bounded raw parser refuses unsupported
    // index changes; select only ordinary modified entries with no flags.
    pub fn unstage_candidates(git: &Path, home: &Path, dir: &Path) -> Result<Vec<String>, StageError> {
        let deadline = Instant::now()+Duration::from_secs(25);
        stage_global_attributes(home)?;
        let repo = commit_repo(home,dir,deadline)?;
        let (_,config_oid)=repo.stage_policy(git,deadline)?;
        let (branch,parent)=repo.stage_branch(git,deadline)?;
        let index = repo.meta.join("index");
        let index_id=path_identity(&index,false)?;
        let before = index_bytes(&index)?;
        let raw=repo.stage_command(git,&["diff","--cached","--raw","--no-abbrev","--no-renames","--no-ext-diff","--no-textconv","--no-color","--ignore-submodules=none","--ita-invisible-in-index","-z",&parent,"--"],None,None,LIMIT,deadline)?;
        let staged = if raw.is_empty() { Vec::new() } else { parse_staged(&raw)? };
        let records = read_index_records(&repo,git,None,deadline)?;
        let mut candidates=Vec::new();
        for f in staged {
            if f.status!='M' || !stageable_path(&f.path) { continue; }
            let Some(entry)=records.get(f.path.as_bytes()) else { continue; };
            if entry.flags!="0" || entry.mode!=f.new_mode || entry.oid!=f.new_oid || !matches!(entry.mode.as_str(),"100644"|"100755") || !matches!(f.old_mode.as_str(),"100644"|"100755") { continue; }
            candidates.push(f.path);
        }
        // This is a read-only list, not an authorization snapshot. Still
        // reject a changed index/HEAD rather than show a mixed listing.
        if index_bytes(&index)?!=before || path_identity(&index,false)?!=index_id || repo.stage_branch(git,deadline)?!=(branch,parent) || repo.stage_policy(git,deadline)?.1!=config_oid { return Err(StageError::Stale); }
        stage_global_attributes(home)?;
        Ok(candidates)
    }
    fn stage_snapshot(repo: &CommitRepo, git: &Path, home: &Path, paths: &[String], operation: StageOperation, deadline: Instant) -> Result<(StagePreview, Vec<Captured>, IndexRecords), StageError> {
        stage_global_attributes(home)?;
        if paths.is_empty() || paths.len() > MAX_SELECTED { return Err(StageError::Selection); }
        let unique: std::collections::BTreeSet<_> = paths.iter().collect();
        if unique.len() != paths.len() { return Err(StageError::Selection); }
        let (filemode, config_oid) = repo.stage_policy(git, deadline)?;
        let (branch, parent) = repo.stage_branch(git, deadline)?;
        let index = repo.meta.join("index");
        let index_id = path_identity(&index,false)?;
        let repo_id = path_identity(&repo.meta,true)?;
        let tree_id = path_identity(&repo.tree,true)?;
        let bytes = index_bytes(&index)?;
        let index_oid = repo.raw_hash(git, &bytes, false, deadline)?;
        let records = read_index_records(repo, git, None, deadline)?;
        let mut files = Vec::new(); let mut contents = Vec::new(); let mut total = 0usize;
        for path in unique {
            if !stageable_path(path) { return Err(StageError::UnsafePath); }
            let (head_mode, head_oid) = repo.tracked_head(git, &parent, path, deadline)?;
            let old = records.get(path.as_bytes()).ok_or(StageError::NotTracked)?;
            // Skip-worktree/assume-unchanged/intent-to-add etc are an explicit
            // Git index intent, not ordinary tracked modifications.
            if old.flags != "0" || !matches!(old.mode.as_str(), "100644" | "100755") { return Err(StageError::NotTracked); }
            let (new_mode,new_oid,stamp) = match operation {
                StageOperation::Stage => {
                    // Validate and capture the physical tracked file before
                    // resolving attributes, so linked ancestors cannot redirect it.
                    let captured = capture_stage_file(repo, path, &old.mode, filemode)?;
                    repo.raw_attributes(git, path, deadline)?;
                    total += captured.bytes.len(); if total > MAX_STAGE_BYTES { return Err(StageError::TooLarge); }
                    let new_oid = repo.raw_hash(git, &captured.bytes, false, deadline)?;
                    let result=(captured.mode.clone(),new_oid,Some(captured.stamp.clone()));
                    contents.push(captured);
                    result
                }
                StageOperation::Unstage => {
                    // Validate the existing HEAD object without reading its
                    // contents or allowing lazy fetch. Never create an object.
                    // The logical path is already safe and regular in both
                    // index and HEAD. The working path is not consulted.
                    let kind=repo.stage_command(git,&["cat-file","-t",&head_oid],None,None,32,deadline)?;
                    if !matches!(kind.as_slice(),b"blob\n"|b"blob\r\n") { return Err(CommitError::Invalid.into()); }
                    (head_mode,head_oid,None)
                }
            };
            if new_oid == old.oid && new_mode == old.mode { return Err(StageError::NoChange); }
            files.push(StageFile { path: path.clone(), old_mode: old.mode.clone(), old_oid: old.oid.clone(), new_mode, new_oid, stamp });
        }
        if index_bytes(&index)? != bytes || path_identity(&index,false)? != index_id || path_identity(&repo.meta,true)? != repo_id || path_identity(&repo.tree,true)? != tree_id || repo.stage_branch(git, deadline)? != (branch.clone(), parent.clone()) || repo.stage_policy(git, deadline)?.1 != config_oid { return Err(StageError::Stale); }
        stage_global_attributes(home)?;
        Ok((StagePreview { operation, branch, parent, files, index_oid, config_oid, index_id, repo_id, tree_id }, contents, records))
    }
    pub fn preview_stage(git: &Path, home: &Path, dir: &Path, paths: &[String]) -> Result<StagePreview, StageError> {
        let deadline = Instant::now() + Duration::from_secs(25);
        let repo = commit_repo(home, dir, deadline)?;
        stage_snapshot(&repo, git, home, paths, StageOperation::Stage, deadline).map(|(preview, _, _)| preview)
    }
    pub fn preview_unstage(git: &Path, home: &Path, dir: &Path, paths: &[String]) -> Result<StagePreview, StageError> {
        let deadline = Instant::now()+Duration::from_secs(25);
        let repo=commit_repo(home,dir,deadline)?;
        stage_snapshot(&repo,git,home,paths,StageOperation::Unstage,deadline).map(|(preview,_,_)| preview)
    }
    // Validate the new index has exactly the approved OID/mode changes and
    // every unselected entry (including Git debug stat/flag fields) is identical.
    fn correct_index(before: &IndexRecords, after: &IndexRecords, files: &[StageFile]) -> bool {
        before.len() == after.len() && before.iter().all(|(path, old)| {
            let Some(new) = after.get(path) else { return false; };
            if let Some(file) = files.iter().find(|f| f.path.as_bytes() == path) {
                new.mode == file.new_mode && new.oid == file.new_oid && new.flags == "0"
            } else { new == old }
        })
    }
    // The approved branch/HEAD are locked by a *verify-only* prepared Git
    // transaction; never commit this ref transaction. The index is the only
    // published change. Reuse the same bounded protocol and real Git locks.
    fn verify_stage_refs(repo: &CommitRepo, git: &Path, snapshot: &StagePreview, deadline: Instant,
        apply: impl FnOnce(&dyn Fn() -> bool) -> Result<(), StageError>) -> Result<(), StageError> {
        use std::{io::Write, sync::mpsc};
        let head_lock = repo.meta.join("HEAD.lock");
        let branch_lock = repo.meta.join(format!("{}.lock", snapshot.branch));
        if metadata(&head_lock)?.is_some() || metadata(&branch_lock)?.is_some() { return Err(CommitError::Busy.into()); }
        if Instant::now() >= deadline { return Err(CommitError::Busy.into()); }
        let git_dir = format!("--git-dir={}", git_path(&repo.meta)?);
        let worktree = format!("--work-tree={}", git_path(&repo.tree)?);
        let argv = [git_dir.as_str(), worktree.as_str(), "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "update-ref", "--no-deref", "--stdin", "-z"];
        let mut cmd = git_command(git, &repo.tree, &git_path(&repo.meta)?, &git_path(&repo.objects)?, &argv.iter().map(OsStr::new).collect::<Vec<_>>(), None)?;
        let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| CommitError::Unavailable)?;
        let (Some(mut input), Some(mut output)) = (child.stdin.take(), child.stdout.take()) else { let _ = child.kill(); let _ = child.wait(); return Err(CommitError::Failed.into()); };
        let (send, receive) = mpsc::channel::<Vec<u8>>();
        let reader = std::thread::spawn(move || {
            for _ in 0..8 {
                let mut line = Vec::new(); loop {
                    let mut byte = [0u8;1]; if output.read_exact(&mut byte).is_err() { return; }
                    if byte[0] == b'\n' { break; } if line.len() >= 128 { return; } line.push(byte[0]);
                }
                if send.send(line).is_err() { return; }
            }
        });
        let ack = |want: &[u8]| -> Result<(), StageError> {
            let line = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|_| CommitError::Busy)?;
            if line.strip_suffix(b"\r").unwrap_or(&line) != want { return Err(CommitError::Failed.into()); }
            Ok(())
        };
        let attempt = (|| {
            let request = format!("start\0verify {}\0{}\0prepare\0", snapshot.branch, snapshot.parent);
            input.write_all(request.as_bytes()).map_err(|_| CommitError::Failed)?;
            ack(b"start: ok")?; ack(b"prepare: ok")?;
            let head_id = path_identity(&head_lock, false).map_err(|_| StageError::Stale)?;
            let branch_id = path_identity(&branch_lock, false).map_err(|_| StageError::Stale)?;
            let expected = format!("ref: {}", snapshot.branch);
            let held = || Instant::now() < deadline && path_identity(&head_lock,false).ok()==Some(head_id) && path_identity(&branch_lock,false).ok()==Some(branch_id)
                && small_text(&repo.meta.join("HEAD")).ok().flatten().is_some_and(|v| v.strip_suffix('\n')==Some(expected.as_str())) && direct_ref_matches(&repo.meta,&snapshot.branch,&snapshot.parent);
            if !held() { return Err(StageError::Stale); }
            apply(&held)
        })();
        // A verify-only transaction is always aborted, never writes refs.
        let aborted = input.write_all(b"abort\0").is_ok() && ack(b"abort: ok").is_ok();
        drop(input);
        let end = Instant::now() + Duration::from_secs(2);
        let exited = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.success(), Ok(None) if Instant::now()<end => std::thread::sleep(Duration::from_millis(20)),
                _ => { let _=child.kill(); let _=child.wait(); break false; }
            }
        };
        drop(receive); let _=reader.join();
        if attempt.is_ok() && (!aborted || !exited) { return Err(StageError::Uncertain); }
        attempt
    }
    struct StageLock { path: PathBuf, file: std::fs::File, expected: Vec<u8>, installed: bool }
    impl StageLock {
        fn owns(&self) -> bool {
            self.file.metadata().ok().is_some_and(|m| path_identity(&self.path,false).ok()==Some(identity(&m))) && index_bytes(&self.path).ok().as_deref()==Some(&self.expected)
        }
        // Every ordinary return after exclusive creation goes through here.
        // A partial write or replacement can invalidate ownership. Never
        // unlink an uncertain lock, and report it distinctly to the user.
        fn finish<T>(self, result: Result<T,StageError>) -> Result<T,StageError> {
            if self.installed { return result; }
            match metadata(&self.path) {
                Ok(None) => result,
                Ok(Some(_)) if self.owns() && std::fs::remove_file(&self.path).is_ok() => result,
                _ => Err(StageError::LockCleanupUncertain),
            }
        }
    }
    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(super) enum StageStep { IndexLocked, BeforeRefVerification, Prepared, BeforeInstall }
    pub fn stage_selected(git: &Path, home: &Path, dir: &Path, request: &StagePreview) -> Result<usize, StageError> {
        stage_selected_with(git, home, dir, request, |_,_| Ok(()))
    }
    pub(super) fn stage_selected_with(git: &Path, home: &Path, dir: &Path, request: &StagePreview, barrier: impl FnMut(StageStep,&Path)->Result<(),StageError>) -> Result<usize, StageError> {
        if request.operation!=StageOperation::Stage { return Err(StageError::Selection); }
        change_index_with(git,home,dir,request,barrier)
    }
    pub fn unstage_selected(git: &Path, home: &Path, dir: &Path, request: &StagePreview) -> Result<usize, StageError> {
        unstage_selected_with(git,home,dir,request,|_,_|Ok(()))
    }
    pub(super) fn unstage_selected_with(git: &Path, home: &Path, dir: &Path, request: &StagePreview, barrier: impl FnMut(StageStep,&Path)->Result<(),StageError>) -> Result<usize, StageError> {
        if request.operation!=StageOperation::Unstage { return Err(StageError::Selection); }
        change_index_with(git,home,dir,request,barrier)
    }
    fn change_index_with(git: &Path, home: &Path, dir: &Path, request: &StagePreview, mut barrier: impl FnMut(StageStep,&Path)->Result<(),StageError>) -> Result<usize, StageError> {
        use std::{io::{Write,Seek,SeekFrom}, sync::atomic::{AtomicU64,Ordering}, time::{SystemTime,UNIX_EPOCH}};
        let deadline = Instant::now() + Duration::from_secs(45);
        stage_global_attributes(home)?;
        let repo = commit_repo(home,dir,deadline)?;
        static NONCE: AtomicU64 = AtomicU64::new(0);
        let nonce = format!("{}-{}-{}",std::process::id(),SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| CommitError::Failed)?.as_nanos(),NONCE.fetch_add(1,Ordering::Relaxed));
        let lock_path = repo.meta.join("index.lock");
        let mut file = std::fs::OpenOptions::new().create_new(true).read(true).write(true).open(&lock_path).map_err(|_| CommitError::Busy)?;
        let expected = format!("ocm-stage-{nonce}").into_bytes();
        let write = file.write_all(&expected);
        let mut lock = StageLock { path:lock_path, file, expected, installed:false };
        let result = (|| {
            write.map_err(|_| CommitError::Failed)?;
            barrier(StageStep::IndexLocked,&lock.path)?;
            if !lock.owns() { return Err(StageError::Stale); }
            let index = repo.meta.join("index");
            let original = index_bytes(&index)?;
            let paths: Vec<_> = request.files.iter().map(|f| f.path.clone()).collect();
            let (snapshot, contents, before) = stage_snapshot(&repo,git,home,&paths,request.operation,deadline).map_err(|e| if matches!(e,StageError::NoChange|StageError::NotTracked) { StageError::Stale } else { e })?;
            if &snapshot!=request || index_bytes(&index)?!=original { return Err(StageError::Stale); }
            let mut temp = TempIndex::create(repo.meta.join(format!("ocm-stage-index-{nonce}")))?;
            let mut output = std::fs::OpenOptions::new().create_new(true).write(true).open(&temp.path).map_err(|_| CommitError::Busy)?;
            let written=output.write_all(&original); drop(output); temp.adopt_index()?; written.map_err(|_| CommitError::Failed)?;
            let mut updates=Vec::new();
            if snapshot.operation==StageOperation::Stage {
                if contents.len()!=snapshot.files.len() { return Err(CommitError::Invalid.into()); }
                for (f,data) in snapshot.files.iter().zip(contents) {
                    let oid=repo.raw_hash(git,&data.bytes,true,deadline)?;
                    if oid!=f.new_oid { return Err(StageError::Stale); }
                }
            } else if !contents.is_empty() {
                return Err(CommitError::Invalid.into());
            }
            // Unstage never hashes/writes working content; these entries
            // target existing verified HEAD blobs. Both actions preserve the
            // other index records and use the same owned atomic lock.
            for f in &snapshot.files {
                updates.extend_from_slice(format!("{} {}\t{}\0",f.new_mode,f.new_oid,f.path).as_bytes());
            }
            repo.stage_command(git,&["update-index","-z","--index-info"],Some(&updates),Some(&temp.path),LIMIT,deadline)?;
            temp.adopt_index()?;
            let after=read_index_records(&repo,git,Some(&temp.path),deadline)?;
            if !correct_index(&before,&after,&snapshot.files) || !temp.owns_index() { return Err(StageError::Stale); }
            let replacement=index_bytes(&temp.path)?;
            barrier(StageStep::BeforeRefVerification,&temp.path)?;
            if !temp.owns_index() || !lock.owns() || index_bytes(&index)?!=original { return Err(StageError::Stale); }
            verify_stage_refs(&repo,git,&snapshot,deadline,|held| {
                barrier(StageStep::Prepared,&repo.meta)?;
                let fresh=commit_repo(home,dir,deadline)?;
                let (now,_,_) = stage_snapshot(&fresh,git,home,&paths,request.operation,deadline).map_err(|e| if matches!(e,StageError::NoChange|StageError::NotTracked) { StageError::Stale } else { e })?;
                if fresh.meta!=repo.meta || now!=snapshot || !held() || !lock.owns() || !temp.owns_index() || index_bytes(&index)?!=original { return Err(StageError::Stale); }
                // Git's index.lock convention: fill the exclusively-owned lock,
                // fsync, then atomic rename over the old index. The worktree is
                // never opened for writing, and the verify-only refs stay locked.
                lock.file.seek(SeekFrom::Start(0)).map_err(|_| CommitError::Failed)?;
                lock.file.set_len(0).map_err(|_| CommitError::Failed)?;
                lock.file.write_all(&replacement).map_err(|_| CommitError::Failed)?;
                lock.expected=replacement;
                lock.file.sync_all().map_err(|_| CommitError::Failed)?;
                barrier(StageStep::BeforeInstall,&lock.path)?;
                // Stage re-captures approved physical content; unstage only
                // rechecks the approved logical index/HEAD entries. Both
                // revalidate repo, refs, index and locks before publication.
                let (last,_,_) = stage_snapshot(&fresh,git,home,&paths,request.operation,deadline).map_err(|e| if matches!(e,StageError::NoChange|StageError::NotTracked) { StageError::Stale } else { e })?;
                if last!=snapshot || !held() || !lock.owns() || index_bytes(&index)?!=original { return Err(StageError::Stale); }
                std::fs::rename(&lock.path,&index).map_err(|_| CommitError::Failed)?;
                lock.installed=true;
                if index_bytes(&index).ok().as_deref()!=Some(&lock.expected) { return Err(StageError::Uncertain); }
                Ok(())
            })?;
            Ok(snapshot.files.len())
        })();
        lock.finish(result)
    }


    // A branch creation is deliberately only a new local direct ref at the
    // reviewed current commit. It never checks out, stages, writes an object,
    // modifies tracking config, or changes the existing branch.
    #[derive(Debug, Clone, Hash, Eq, PartialEq)]
    pub enum BranchError { Guard(CommitError), InvalidName, Exists, Stale, Uncertain, LockCleanupUncertain }
    impl From<CommitError> for BranchError { fn from(error:CommitError)->Self { Self::Guard(error) } }
    impl From<HistoryError> for BranchError { fn from(error:HistoryError)->Self { Self::Guard(error.into()) } }
    impl From<StageError> for BranchError {
        fn from(error:StageError)->Self { match error {
            StageError::Guard(error)=>Self::Guard(error), StageError::Stale=>Self::Stale,
            StageError::TooLarge=>Self::Guard(CommitError::TooLarge),
            _=>Self::Guard(CommitError::Unsupported),
        } }
    }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct BranchBase { pub branch:String, pub parent:String, repo_id:FileIdentity, tree_id:FileIdentity, config_id:FileIdentity, config_oid:String }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct BranchSelection { pub origin:BranchBase, pub name:String }
    #[derive(Clone, Hash, Eq, PartialEq)]
    pub struct BranchPreview { pub origin:BranchBase, pub target:String }
    impl std::fmt::Debug for BranchBase {
        fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result { f.write_str("BranchBase(<private>)") }
    }
    impl std::fmt::Debug for BranchSelection {
        fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result { f.write_str("BranchSelection(<private>)") }
    }
    impl std::fmt::Debug for BranchPreview {
        fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result { f.write_str("BranchPreview(<private>)") }
    }
    // A deliberately portable name subset: clear display, no rev syntax,
    // options, traversal, reserved Windows names, or confusing "refs/" form.
    // Git's own full-ref check still runs in the worker.
    pub fn valid_branch_name(name:&str)->bool {
        if name.is_empty() || name.len()>80 || name.contains("..") || name.eq_ignore_ascii_case("HEAD") { return false; }
        let mut parts=name.split('/');
        if parts.next().is_none_or(|first| first.eq_ignore_ascii_case("refs")||first.eq_ignore_ascii_case("HEAD")) { return false; }
        let mut count=0;
        for part in name.split('/') {
            count+=1;
            if count>6 || !part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) || part.ends_with('.') ||
                !part.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'.')) { return false; }
            let lower=part.to_ascii_lowercase();
            let stem=lower.split('.').next().unwrap_or_default();
            if lower.ends_with(".lock") || matches!(stem,"con"|"prn"|"aux"|"nul") ||
                (stem.len()==4 && (stem.starts_with("com")||stem.starts_with("lpt")) && stem.as_bytes()[3].is_ascii_digit()) { return false; }
        }
        true
    }
    fn checked_branch_target(git:&Path,repo:&CommitRepo,name:&str,deadline:Instant)->Result<String,BranchError>{
        if !valid_branch_name(name) { return Err(BranchError::InvalidName); }
        let target=format!("refs/heads/{name}");
        repo.run(git,&["check-ref-format",&target],None,deadline).map_err(|_| BranchError::InvalidName)?;
        Ok(target)
    }
    fn branch_snapshot(repo:&CommitRepo,git:&Path,deadline:Instant)->Result<BranchBase,BranchError>{
        let repo_id=path_identity(&repo.meta,true)?;
        let tree_id=path_identity(&repo.tree,true)?;
        let config_path=repo.meta.join("config");
        let config_id=path_identity(&config_path,false)?;
        let config=small_text(&config_path)?.ok_or(CommitError::Unsupported)?;
        // Refuse includes, noncanonical local identity, hooks/signing and
        // unsupported settings using the same ordinary-repo policy as commit.
        repo.identity(git,deadline)?;
        let (branch,parent)=repo.stage_branch(git,deadline)?;
        let config_oid=repo.raw_hash(git,config.as_bytes(),false,deadline)?;
        if path_identity(&repo.meta,true)?!=repo_id || path_identity(&repo.tree,true)?!=tree_id ||
            path_identity(&config_path,false)?!=config_id || small_text(&config_path)?.as_ref()!=Some(&config) ||
            repo.stage_branch(git,deadline)?!=(branch.clone(),parent.clone()) { return Err(BranchError::Stale); }
        Ok(BranchBase {branch,parent,repo_id,tree_id,config_id,config_oid})
    }
    fn branch_conflicts(left:&str,right:&str)->bool {
        let left=left.to_ascii_lowercase();let right=right.to_ascii_lowercase();
        left==right || left.starts_with(&format!("{right}/")) || right.starts_with(&format!("{left}/"))
    }
    // Examine the files-backed local ref namespace, including dangling
    // symbolic refs that Git may omit from enumeration, and packed refs.
    // Never open a loose ref here, follow a link, or consult remote refs.
    fn branch_absent(repo:&CommitRepo,target:&str,own_target_lock:Option<&Path>,deadline:Instant)->Result<(),BranchError>{
        // Also refuse an orphaned target reflog: creating a ref must not
        // append to any existing log, even if its old ref was removed.
        // This is a bounded metadata-only walk of both local namespaces.
        let mut count=0usize;
        for namespace in ["refs/heads","logs/refs/heads"]{
            let mut heads=repo.meta.clone();
            let mut present=true;
            for part in namespace.split('/'){
                heads.push(part);
                match metadata(&heads)?{
                    None=>{present=false;break;}
                    Some(m) if m.is_dir()&&heads.canonicalize().ok().as_ref()==Some(&heads)=>{},
                    _=>return Err(CommitError::Outside.into()),
                }
            }
            if !present{continue;}
            let mut pending=vec![(heads,"refs/heads".to_owned(),0usize)];
            let target_lower=target.to_ascii_lowercase();
            while let Some((dir,name,depth))=pending.pop(){
                if depth>16 || Instant::now()>=deadline{return Err(CommitError::TooLarge.into());}
                for entry in std::fs::read_dir(&dir).map_err(|_|CommitError::Outside)?{
                    count+=1;if count>10_000 || Instant::now()>=deadline{return Err(CommitError::TooLarge.into());}
                    let entry=entry.map_err(|_|CommitError::Outside)?;
                    let component=entry.file_name();
                    let component=component.to_str().ok_or(CommitError::Unsupported)?;
                    let reference=format!("{name}/{component}");
                    let path=entry.path();
                    let m=metadata(&path)?.ok_or(CommitError::Stale)?;
                    if m.is_dir(){
                        let lower=reference.to_ascii_lowercase();
                        // A branch or reflog cannot replace a directory, and
                        // don't create alternate-case ancestors across platforms.
                        if lower==target_lower || lower.starts_with(&format!("{target_lower}/")) ||
                            (target_lower.starts_with(&format!("{lower}/")) && !target.starts_with(&format!("{reference}/"))) {return Err(BranchError::Exists);}
                        if path.canonicalize().ok().as_ref()!=Some(&path){return Err(CommitError::Outside.into());}
                        pending.push((path,reference,depth+1));
                    }else if reference.to_ascii_lowercase().ends_with(".lock"){
                        let locked=&reference[..reference.len()-5];
                        if branch_conflicts(target,locked) && !(namespace=="refs/heads"&&locked==target&&own_target_lock==Some(path.as_path())){
                            return Err(CommitError::Busy.into());
                        }
                    }else if branch_conflicts(target,&reference){return Err(BranchError::Exists);}
                }
            }
        }
        if let Some(packed)=small_text(&repo.meta.join("packed-refs"))?{
            for line in packed.lines(){
                if Instant::now()>=deadline{return Err(CommitError::Busy.into());}
                if line.is_empty()||line.starts_with('#'){continue;}
                if let Some(peeled)=line.strip_prefix('^'){if !oid(peeled){return Err(CommitError::Unsupported.into());}continue;}
                let (hash,name)=line.split_once(' ').ok_or(CommitError::Unsupported)?;
                if !oid(hash)||!name.starts_with("refs/")||name.chars().any(|c|c.is_control()||c.is_whitespace()){return Err(CommitError::Unsupported.into());}
                if name.starts_with("refs/heads/")&&branch_conflicts(target,name){return Err(BranchError::Exists);}
            }
        }
        if metadata(&repo.meta.join(target))?.is_some()||metadata(&repo.meta.join("logs").join(target))?.is_some(){return Err(BranchError::Exists);}
        Ok(())
    }

    pub fn read_branch_base(git:&Path,home:&Path,dir:&Path)->Result<BranchBase,BranchError>{
        let deadline=Instant::now()+Duration::from_secs(20);
        branch_snapshot(&commit_repo(home,dir,deadline)?,git,deadline)
    }
    pub fn preview_branch(git:&Path,home:&Path,dir:&Path,selection:&BranchSelection)->Result<BranchPreview,BranchError>{
        let deadline=Instant::now()+Duration::from_secs(25);
        let repo=commit_repo(home,dir,deadline)?;
        let target=checked_branch_target(git,&repo,&selection.name,deadline)?;
        let base=branch_snapshot(&repo,git,deadline)?;
        if base!=selection.origin{return Err(BranchError::Stale);}
        branch_absent(&repo,&target,None,deadline)?;
        if branch_snapshot(&repo,git,deadline)?!=base{return Err(BranchError::Stale);}
        Ok(BranchPreview{origin:base,target})
    }
    #[derive(Clone,Copy,PartialEq,Eq)]
    pub(super) enum BranchStep { BeforePrepare, SourcePrepared, Prepared }

    #[derive(Clone,Copy,PartialEq,Eq)]
    enum BranchTxnKind { SourceGuard, TargetCreate }
    struct BranchTxn {
        kind:BranchTxnKind,
        child:std::process::Child,
        input:Option<std::process::ChildStdin>,
        receive:Option<std::sync::mpsc::Receiver<Vec<u8>>>,
        reader:Option<std::thread::JoinHandle<()>>,
        prepared:bool, commit_sent:bool, commit_acked:bool,
    }
    impl BranchTxn {
        fn start(repo:&CommitRepo,git:&Path,kind:BranchTxnKind)->Result<Self,BranchError>{
            use std::sync::mpsc;
            let git_dir=format!("--git-dir={}",git_path(&repo.meta)?);
            let worktree=format!("--work-tree={}",git_path(&repo.tree)?);
            let argv=[git_dir.as_str(),worktree.as_str(),"-c","core.hooksPath=/dev/null","-c","commit.gpgsign=false","-c","gc.auto=0","-c","maintenance.auto=false","update-ref","--no-deref","-m","OpenCode Mobile branch","--stdin","-z"];
            let mut cmd=git_command(git,&repo.tree,&git_path(&repo.meta)?,&git_path(&repo.objects)?,&argv.iter().map(OsStr::new).collect::<Vec<_>>(),None)?;
            let mut child=cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_|CommitError::Unavailable)?;
            let (Some(input),Some(mut output))=(child.stdin.take(),child.stdout.take())else{let _=child.kill();let _=child.wait();return Err(CommitError::Failed.into());};
            let (send,receive)=mpsc::channel::<Vec<u8>>();
            let reader=std::thread::spawn(move||{
                for _ in 0..8{
                    let mut line=Vec::new();
                    loop{let mut b=[0u8;1];if output.read_exact(&mut b).is_err(){return;}if b[0]==b'\n'{break;}if line.len()>=128{return;}line.push(b[0]);}
                    if send.send(line).is_err(){return;}
                }
            });
            Ok(Self{kind,child,input:Some(input),receive:Some(receive),reader:Some(reader),prepared:false,commit_sent:false,commit_acked:false})
        }
        fn ack(&self,want:&[u8],timeout:Duration)->Result<(),BranchError>{
            let line=self.receive.as_ref().ok_or(CommitError::Failed)?.recv_timeout(timeout).map_err(|_|CommitError::Busy)?;
            if line.strip_suffix(b"\r").unwrap_or(&line)!=want{return Err(CommitError::Failed.into());}
            Ok(())
        }
        fn prepare(&mut self,reference:&str,parent:&str,deadline:Instant)->Result<(),BranchError>{
            use std::io::Write;
            if self.prepared||self.commit_sent||Instant::now()>=deadline{return Err(CommitError::Busy.into());}
            // A verify-only transaction MUST NOT be committed: Git 2.56
            // creates a spurious HEAD reflog entry when a current branch
            // verify is committed in the same transaction as creation.
            let request=match self.kind{
                BranchTxnKind::SourceGuard=>format!("start\0verify {reference}\0{parent}\0prepare\0"),
                BranchTxnKind::TargetCreate=>format!("start\0create {reference}\0{parent}\0prepare\0"),
            };
            self.input.as_mut().ok_or(CommitError::Failed)?.write_all(request.as_bytes()).map_err(|_|CommitError::Failed)?;
            self.ack(b"start: ok",deadline.saturating_duration_since(Instant::now()))?;
            self.ack(b"prepare: ok",deadline.saturating_duration_since(Instant::now()))?;
            self.prepared=true;Ok(())
        }
        fn running(&mut self)->bool{matches!(self.child.try_wait(),Ok(None))}
        fn commit_target(&mut self,deadline:Instant)->Result<(),BranchError>{
            use std::io::Write;
            if self.kind!=BranchTxnKind::TargetCreate||!self.prepared||self.commit_sent||Instant::now()>=deadline{return Err(CommitError::Busy.into());}
            self.commit_sent=true;
            self.input.as_mut().ok_or(BranchError::Uncertain)?.write_all(b"commit\0").map_err(|_|BranchError::Uncertain)?;
            self.ack(b"commit: ok",deadline.saturating_duration_since(Instant::now())).map_err(|_|BranchError::Uncertain)?;
            self.commit_acked=true;Ok(())
        }
        fn finish(mut self)->bool{
            use std::io::Write;
            // Always abort the source guard, and any uncommitted target.
            // Never manually unlink ref locks or restore a reflog.
            let aborted=if !self.commit_sent{
                self.input.as_mut().is_some_and(|pipe|pipe.write_all(b"abort\0").is_ok()) &&
                    self.ack(b"abort: ok",Duration::from_secs(2)).is_ok()
            }else{false};
            drop(self.input.take());
            let end=Instant::now()+Duration::from_secs(2);
            let exited=loop{match self.child.try_wait(){Ok(Some(status))=>break status.success(),Ok(None) if Instant::now()<end=>std::thread::sleep(Duration::from_millis(20)),_=>{let _=self.child.kill();let _=self.child.wait();break false;}}};
            drop(self.receive.take());if let Some(reader)=self.reader.take(){let _=reader.join();}
            // If preparation failed, no commit was sent. The caller also
            // checks actual leftover locks from failed preparation.
            if self.commit_sent{self.commit_acked&&exited}else{!self.prepared||(aborted&&exited)}
        }
    }
    fn source_branch_held(repo:&CommitRepo,origin:&BranchBase,head_lock:&Path,source_lock:&Path,ids:(FileIdentity,FileIdentity),deadline:Instant)->bool{
        let expected=format!("ref: {}",origin.branch);
        Instant::now()<deadline && path_identity(head_lock,false).ok()==Some(ids.0) && path_identity(source_lock,false).ok()==Some(ids.1) &&
            small_text(&repo.meta.join("HEAD")).ok().flatten().is_some_and(|s|s.strip_suffix('\n')==Some(expected.as_str())) &&
            direct_ref_matches(&repo.meta,&origin.branch,&origin.parent)
    }
    pub fn create_branch(git:&Path,home:&Path,dir:&Path,preview:&BranchPreview)->Result<BranchPreview,BranchError>{
        create_branch_with(git,home,dir,preview,|_,_|Ok(()))
    }
    pub(super) fn create_branch_with(git:&Path,home:&Path,dir:&Path,preview:&BranchPreview,mut barrier:impl FnMut(BranchStep,&Path)->Result<(),BranchError>)->Result<BranchPreview,BranchError>{
        let deadline=Instant::now()+Duration::from_secs(40);
        let repo=commit_repo(home,dir,deadline)?;
        let name=preview.target.strip_prefix("refs/heads/").ok_or(BranchError::InvalidName)?;
        if checked_branch_target(git,&repo,name,deadline)?!=preview.target{return Err(BranchError::InvalidName);}
        if branch_snapshot(&repo,git,deadline)?!=preview.origin{return Err(BranchError::Stale);}
        branch_absent(&repo,&preview.target,None,deadline)?;
        let head_lock=repo.meta.join("HEAD.lock");
        let source_lock=repo.meta.join(format!("{}.lock",preview.origin.branch));
        let target_lock=repo.meta.join(format!("{}.lock",preview.target));
        let locks=[&head_lock,&source_lock,&target_lock];
        for lock in locks{if metadata(lock)?.is_some(){return Err(CommitError::Busy.into());}}
        barrier(BranchStep::BeforePrepare,&repo.meta)?;
        // Two independent Git-owned prepared transactions, tested on Git
        // 2.56.1: verify current ref/HEAD and ALWAYS abort that guard; commit
        // only create(new absent ref) while the guard is still held. This
        // avoids the verify+create transaction's unwanted HEAD reflog entry.
        let mut source=BranchTxn::start(&repo,git,BranchTxnKind::SourceGuard)?;
        let mut target=None::<BranchTxn>;
        let mut source_ids=None;
        let attempt=(||{
            source.prepare(&preview.origin.branch,&preview.origin.parent,deadline)?;
            let ids=(path_identity(&head_lock,false).map_err(|_|BranchError::Stale)?,path_identity(&source_lock,false).map_err(|_|BranchError::Stale)?);
            source_ids=Some(ids);
            if !source.running()||!source_branch_held(&repo,&preview.origin,&head_lock,&source_lock,ids,deadline){return Err(BranchError::Stale);}
            branch_absent(&repo,&preview.target,None,deadline)?;
            barrier(BranchStep::SourcePrepared,&repo.meta)?;
            target=Some(BranchTxn::start(&repo,git,BranchTxnKind::TargetCreate)?);
            let create=target.as_mut().ok_or(CommitError::Failed)?;
            create.prepare(&preview.target,&preview.origin.parent,deadline)?;
            let target_id=path_identity(&target_lock,false).map_err(|_|BranchError::Stale)?;
            let held=||source_branch_held(&repo,&preview.origin,&head_lock,&source_lock,ids,deadline)&&path_identity(&target_lock,false).ok()==Some(target_id);
            if !source.running()||!create.running()||!held(){return Err(BranchError::Stale);}
            branch_absent(&repo,&preview.target,Some(&target_lock),deadline)?;
            barrier(BranchStep::Prepared,&repo.meta)?;
            let fresh=commit_repo(home,dir,deadline)?;
            if fresh.meta!=repo.meta||branch_snapshot(&fresh,git,deadline)?!=preview.origin||!held(){return Err(BranchError::Stale);}
            branch_absent(&fresh,&preview.target,Some(&target_lock),deadline)?;
            if !source.running()||!create.running()||!held(){return Err(BranchError::Stale);}
            create.commit_target(deadline)
        })();
        let commit_sent=target.as_ref().is_some_and(|t|t.commit_sent);
        // Finish the target before releasing the source/HEAD guard. Read
        // back the exact direct target while that guard is still prepared.
        let target_clean=target.take().is_none_or(BranchTxn::finish);
        let target_verified=commit_sent&&attempt.is_ok()&&target_clean&&source.running()&&
            source_ids.is_some_and(|ids|source_branch_held(&repo,&preview.origin,&head_lock,&source_lock,ids,deadline))&&
            direct_ref_matches(&repo.meta,&preview.target,&preview.origin.parent);
        let source_clean=source.finish(); // only abort is possible for SourceGuard
        if commit_sent&&!target_verified{return Err(BranchError::Uncertain);}
        if !target_clean||!source_clean||locks.iter().any(|p|!matches!(metadata(p),Ok(None))){return Err(BranchError::LockCleanupUncertain);}
        attempt?;
        Ok(preview.clone())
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
    let disabled = state.busy() || host.review().git_stage.busy() || host.review().git_branch.busy();
    let sid = sid.to_owned();
    Some(row().key("android-git-commit-button").w_full().min_h(44.0).center().px(8.0)
        .role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled)
        .focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move |s: &mut H, tx: &mut Tx| {
            if commit_here(s, &sid) != Some((base.clone(), dir.clone())) || s.review().git_commit.busy() || s.review().git_stage.busy() || s.review().git_branch.busy() { return; }
            if s.review().git_commit.for_session(&sid, &base, &dir).is_some() {
                s.review_mut().git_commit.open = None;
                s.review_mut().git_commit.edit = rune::TextEdit::default();
                tx.instant(); return;
            }
            if commit_target(s, &sid) != Some((base.clone(), dir.clone())) || s.review().git_stage.busy() || s.review().git_branch.busy() { return; }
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
            let disabled = state.edit.preedit().is_some() || !history_reader::valid_message(&state.edit.text) || commit_target(host, sid).is_none() || host.review().git_stage.busy() || host.review().git_branch.busy();
            let sid = sid.to_owned(); let generation = open.generation;
            list = list.child(text(label).font(UI_MED).color(p.text)).child(input)
                .child(text(wording("Одна строка, не больше 240 байт UTF-8", "One line, at most 240 UTF-8 bytes")).font(UI).color(p.muted).wrap())
                .child(row().key("android-git-commit-confirm").w_full().min_h(44.0).center().px(8.0)
                    .role("button").label(confirm).radius(4.0).fill(p.q.neutral).disabled(disabled)
                    .focus_default(p).hover(p.hover).press(p.pressed)
                    .child(text(confirm).font(UI_MED).color(p.text).wrap())
                    .on_press(move |s: &mut H, tx: &mut Tx| {
                        if commit_target(s, &sid) != Some((base.clone(), dir.clone())) || s.review().git_stage.busy() || s.review().git_branch.busy() { return; }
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

// Explicit, two-step tracked-only staging. Opening the panel takes existing
// Review metadata only; no file is selected or inspected for staging until
// the person selects exact paths and asks for a preview.
#[derive(Hash)]
enum StagePhase {
    Choosing { candidates: Vec<String>, selected: std::collections::BTreeSet<String>, truncated: bool },
    Discovering, Loading, Ready(StagePreview), Running, Done(Result<usize, StageError>), Failed(StageError),
}
struct StageOpen { sid: String, base: String, dir: String, generation: u64, operation: StageOperation, phase: StagePhase, queue: Option<std::sync::Weak<()>> }
impl StageOpen {
    fn alive(&self) -> bool { self.queue.as_ref().is_none_or(|q| q.strong_count()>0) }
    fn matches(&self,sid:&str,base:&str,dir:&str)->bool { self.sid==sid&&self.base==base&&self.dir==dir }
}
#[derive(Default)]
pub struct StageUi { next:u64, open:Option<StageOpen> }
impl std::hash::Hash for StageUi {
    fn hash<H:std::hash::Hasher>(&self,h:&mut H) {
        use std::hash::Hash;
        self.next.hash(h);
        self.open.as_ref().map(|o|(&o.sid,&o.base,&o.dir,o.generation,o.operation,&o.phase,o.alive())).hash(h);
    }
}
impl StageUi {
    fn for_session(&self,sid:&str,base:&str,dir:&str)->Option<&StageOpen>{self.open.as_ref().filter(|o|o.matches(sid,base,dir))}
    fn busy(&self)->bool {self.open.as_ref().is_some_and(|o|matches!(o.phase,StagePhase::Running)&&o.alive())}
}
pub fn read_stage_preview(server:&opencode_kit::client::Server,base:&str,dir:&str,selection:&StageSelection)->Result<StagePreview,StageError>{
    let (git,home)=commit_paths(server,base)?;
    match selection.operation {
        StageOperation::Stage=>history_reader::preview_stage(&git,&home,std::path::Path::new(dir),&selection.paths),
        StageOperation::Unstage=>history_reader::preview_unstage(&git,&home,std::path::Path::new(dir),&selection.paths),
    }
}
pub fn read_unstage_candidates(server:&opencode_kit::client::Server,base:&str,dir:&str)->Result<Vec<String>,StageError>{
    let (git,home)=commit_paths(server,base)?;
    history_reader::unstage_candidates(&git,&home,std::path::Path::new(dir))
}
pub fn write_stage(server:&opencode_kit::client::Server,base:&str,dir:&str,request:&StagePreview)->Result<usize,StageError>{
    let (git,home)=commit_paths(server,base)?;
    match request.operation {
        StageOperation::Stage=>history_reader::stage_selected(&git,&home,std::path::Path::new(dir),request),
        StageOperation::Unstage=>history_reader::unstage_selected(&git,&home,std::path::Path::new(dir),request),
    }
}
fn stage_error(error:&StageError)->&'static str {
    match error {
        StageError::Selection => wording("Выберите от одного до двадцати файлов.","Select one to twenty files."),
        StageError::UnsafePath => wording("Небезопасный путь или имя с вероятными секретами. Ничего не добавлено.","Unsafe path or likely secret filename. Nothing staged."),
        StageError::NotTracked => wording("Поддерживаются только обычные файлы, уже отслеживаемые в текущей ветке, без специальных флагов индекса.","Only regular files already tracked in the current branch, without special index flags, are supported."),
        StageError::Conversion => wording("Git требует преобразования содержимого или фильтр. Панель не выполняет фильтры; используйте терминал.","Git content conversion or a filter is required. This panel never runs filters; use the terminal."),
        StageError::NoChange => wording("Один из выбранных файлов уже полностью в индексе. Вернитесь и обновите выбор.","A selected file is already fully staged. Go back and review your selection."),
        StageError::Stale => wording("Файлы, индекс или ветка изменились. Проверьте выбор ещё раз.","Files, index or branch changed. Review your selection again."),
        StageError::TooLarge => wording("Выбранные данные или индекс слишком велики для этой панели.","The selection or index is too large for this panel."),
        StageError::Uncertain => wording("Результат добавления неизвестен. Сначала проверьте индекс; не повторяйте вслепую.","Staging outcome is unknown. Check the index before retrying."),
        StageError::LockCleanupUncertain => wording("Не удалось проверить или удалить index.lock. Неопределённый файл оставлен без изменений. Проверьте блокировку Git перед повтором.","Could not verify or remove index.lock. An uncertain lock was left in place. Check the Git lock before retrying."),
        StageError::Guard(CommitError::Outside) => wording("Добавление доступно только в локальном проекте OpenCode.","Staging is available only in a local OpenCode project."),
        StageError::Guard(CommitError::Unsupported) => wording("Обычный локальный Git с безопасной конфигурацией обязателен. Особые хуки, подписи и незавершённые операции не поддерживаются.","An ordinary local Git repo with supported configuration is required. Special hooks, signing and unfinished operations are not supported."),
        StageError::Guard(CommitError::Failed) => wording("Не удалось добавить файлы в индекс. Проверьте состояние Git.","Could not stage files. Check Git status."),
        StageError::Guard(CommitError::NoStaged) => wording("Индекс Git недоступен.","Git index is unavailable."),
        StageError::Guard(error) => commit_error(error),
    }
}
fn stage_action_error(error:&StageError,operation:StageOperation)->&'static str {
    if operation==StageOperation::Stage { return stage_error(error); }
    match error {
        StageError::UnsafePath=>wording("Небезопасный путь или вероятно секретное имя; индекс не изменён.","Unsafe path or likely secret filename; no index change."),
        StageError::NotTracked=>wording("Поддерживаются только обычные файлы в HEAD и индексе, без специальных флагов.","Only regular tracked HEAD and index entries, without special flags, are supported."),
        StageError::NoChange=>wording("Выбранный файл уже не подготовлен к коммиту. Проверьте выбор заново.","A selected file is already unstaged. Review your selection again."),
        StageError::Uncertain=>wording("Результат снятия с индекса неизвестен. Проверьте индекс перед повтором.","Unstaging outcome is unknown. Check the index before retrying."),
        StageError::Guard(CommitError::Outside)=>wording("Снятие с индекса доступно только в локальном проекте OpenCode.","Unstaging is available only in a local OpenCode project."),
        StageError::Guard(CommitError::Failed)=>wording("Не удалось снять файлы с индекса. Проверьте состояние Git.","Could not unstage files. Check Git status."),
        StageError::Conversion=>wording("Настройки преобразования или атрибуты Git не поддерживаются в этой панели. Используйте терминал.","Git conversion settings or attributes are unsupported in this panel; use the terminal."),
        _=>stage_error(error),
    }
}
fn stage_target(host:&dyn ReviewHost,sid:&str)->Option<(String,String)> {
    if !host.android_stage_target_active(sid) { return None; }
    commit_target(host,sid)
}
fn stage_candidates(host:&dyn ReviewHost,sid:&str,base:&str)->(Vec<String>,bool){
    use rune_kit::diff::FileStatus;
    const MAX_CANDIDATES:usize=120;
    let mut candidates=std::collections::BTreeSet::new();
    let mut truncated=false;
    if let Some(review)=host.review().session_for(sid,Some(base)){
        for meta in review.meta.iter(){
            if meta.status!=FileStatus::Modified || !history_reader::stageable_path(&meta.path){continue;}
            if !candidates.contains(&meta.path) && candidates.len()>=MAX_CANDIDATES { truncated=true; break; }
            candidates.insert(meta.path.clone());
        }
    }
    (candidates.into_iter().collect(),truncated)
}
pub fn stage_button<H:ReviewHost+'static>(host:&H,p:&Pal,sid:&str)->Option<El>{
    if !host.android_stage_target_active(sid) { return None; }
    let (base,dir)=commit_here(host,sid)?;
    let state=&host.review().git_stage;
    let open=state.for_session(sid,&base,&dir).is_some();
    if !open&&stage_target(host,sid).is_none(){return None;}
    let disabled=state.busy()||host.review().git_commit.busy()||host.review().git_branch.busy();
    let label=if open{wording("Вернуться к изменениям","Back to changes")}else{wording("Выбрать файлы для индекса","Stage tracked files")};
    let sid=sid.to_owned();
    Some(row().key("android-git-stage-button").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move|s:&mut H,tx:&mut Tx|{
            if !s.android_stage_target_active(&sid)||commit_here(s,&sid)!=Some((base.clone(),dir.clone()))||s.review().git_stage.busy()||s.review().git_commit.busy()||s.review().git_branch.busy(){return;}
            if s.review().git_stage.for_session(&sid,&base,&dir).is_some(){s.review_mut().git_stage.open=None;tx.instant();return;}
            if stage_target(s,&sid)!=Some((base.clone(),dir.clone())){return;}
            let (candidates,truncated)=stage_candidates(s,&sid,&base);
            let state=&mut s.review_mut().git_stage;state.next=state.next.wrapping_add(1);
            state.open=Some(StageOpen{sid:sid.clone(),base:base.clone(),dir:dir.clone(),generation:state.next,operation:StageOperation::Stage,phase:StagePhase::Choosing{candidates,selected:Default::default(),truncated},queue:None});
            tx.instant();
        }))
}
pub fn unstage_button<H:ReviewHost+'static>(host:&H,p:&Pal,sid:&str)->Option<El>{
    let (base,dir)=stage_target(host,sid)?;
    let state=&host.review().git_stage;
    if state.for_session(sid,&base,&dir).is_some(){return None;}
    let disabled=state.busy()||host.review().git_commit.busy()||host.review().git_branch.busy();
    let label=wording("Снять отслеживаемые файлы с индекса","Unstage tracked files");
    let sid=sid.to_owned();
    Some(row().key("android-git-unstage-button").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move|s:&mut H,tx:&mut Tx|{
            if stage_target(s,&sid)!=Some((base.clone(),dir.clone()))||s.review().git_stage.busy()||s.review().git_commit.busy()||s.review().git_branch.busy(){return;}
            if s.review().git_stage.for_session(&sid,&base,&dir).is_some(){return;}
            let queue=s.server_jobs_token();
            let state=&mut s.review_mut().git_stage;state.next=state.next.wrapping_add(1);
            let generation=state.next;
            state.open=Some(StageOpen{sid:sid.clone(),base:base.clone(),dir:dir.clone(),generation,operation:StageOperation::Unstage,phase:StagePhase::Discovering,queue});
            s.spawn_job(ReviewJob::ListGitUnstage{session_id:sid.clone(),base:base.clone(),dir:dir.clone(),generation});tx.instant();
        }))
}
pub fn stage_panel<H:ReviewHost+'static>(host:&H,p:&Pal,sid:&str)->Option<El>{
    use opencode_ui::scroller::{Bar,scroller};
    if !host.android_stage_target_active(sid) { return None; }
    let (base,dir)=commit_here(host,sid)?;
    let open=host.review().git_stage.for_session(sid,&base,&dir)?;
    let unstage=open.operation==StageOperation::Unstage;
    let mut list=col().key("android-git-stage-list").w_full().min_w(0.0).gap(10.0).px(12.0).py(10.0)
        .child(text(if unstage{wording("Снятие с индекса: только отслеживаемые файлы","Unstage tracked files only")}else{wording("Только отслеживаемые файлы","Tracked files only")}).font(UI_MED).color(p.text).wrap())
        .child(text(dir.clone()).font(UI).color(p.muted).wrap_anywhere());
    match &open.phase{
        StagePhase::Choosing{candidates,selected,truncated}=>{
            list=list.child(text(if unstage{wording("Выберите файлы, изменения которых уже в индексе. Добавления и удаления в индексе и вероятно секретные пути исключены. Рабочие файлы, даже отсутствующие, не затрагиваются.","Choose specifically staged modified files. Staged additions, staged deletions and likely secret paths are excluded. Working files, even missing ones, are not touched.")}else{wording("Выберите конкретные изменённые файлы. Новые файлы и известные имена секретов исключены. Просмотрите содержимое: секрет может находиться в любом файле.","Choose specific modified files. New files and known secret filenames are excluded. Review content: secrets can exist in any file.")}).font(UI).color(p.muted).wrap());
            if candidates.is_empty(){list=list.child(text(if unstage{wording("Нет подходящих подготовленных изменений.","No eligible staged tracked files in this list.")}else{wording("Нет обычных изменённых файлов в списке.","No eligible modified files in this list.")}).font(UI).color(p.muted).wrap());}
            if *truncated{list=list.child(text(wording("Первые 120 кандидатов; для остальных используйте терминал.","First 120 candidates; use the terminal for others.")).font(UI).color(p.muted).wrap());}
            for path in candidates{
                let selected_now=selected.contains(path);
                let disabled=!selected_now&&selected.len()>=20;
                let label=format!("{} {}",wording(if selected_now{"Снять выбор"}else{"Выбрать"},if selected_now{"Deselect"}else{"Select"}),path);
                let target=path.clone(); let sid=sid.to_owned();let base=base.clone();let dir=dir.clone();let generation=open.generation;
                list=list.child(row().key(format!("stage-file:{path}")).gap(8.0).w_full().min_w(0.0).min_h(44.0).px(6.0).center_y().role("button").label(label).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed)
                    .child(text(if selected_now{"✓"}else{"□"}).font(UI_MED).color(if selected_now{p.success}else{p.muted}))
                    .child(text(path.clone()).font(UI).color(p.text).wrap_anywhere().grow(1.0).min_w(0.0))
                    .on_press(move|s:&mut H,tx:&mut Tx|{
                        if stage_target(s,&sid)!=Some((base.clone(),dir.clone())){return;}
                        let state=&mut s.review_mut().git_stage;
                        let Some(open)=state.open.as_mut().filter(|o|o.matches(&sid,&base,&dir)&&o.generation==generation)else{return;};
                        let StagePhase::Choosing{candidates,selected,..}=&mut open.phase else{return;};
                        if !candidates.contains(&target){return;}
                        if !selected.remove(&target)&&selected.len()<20{selected.insert(target.clone());}
                        tx.instant();
                    }));
            }
            let label=wording("Проверить выбранные файлы","Review selected files");
            let disabled=selected.is_empty()||stage_target(host,sid).is_none()||host.review().git_commit.busy()||host.review().git_branch.busy();
            let sid=sid.to_owned();let generation=open.generation;
            list=list.child(text(format!("{}: {}/20",wording("Выбрано","Selected"),selected.len())).font(UI).color(p.muted))
                .child(row().key("android-git-stage-review").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed).child(text(label).font(UI_MED).color(p.text).wrap())
                    .on_press(move|s:&mut H,tx:&mut Tx|{
                        if stage_target(s,&sid)!=Some((base.clone(),dir.clone()))||s.review().git_commit.busy()||s.review().git_branch.busy(){return;}
                        let Some(open)=s.review().git_stage.for_session(&sid,&base,&dir).filter(|o|o.generation==generation)else{return;};
                        let StagePhase::Choosing{selected,..}=&open.phase else{return;};
                        if selected.is_empty()||selected.len()>20{return;}
                        let selection=StageSelection{operation:open.operation,paths:selected.iter().cloned().collect()};
                        let queue=s.server_jobs_token();
                        if let Some(open)=&mut s.review_mut().git_stage.open{open.phase=StagePhase::Loading;open.queue=queue;}
                        s.spawn_job(ReviewJob::PreviewGitStage{session_id:sid.clone(),base:base.clone(),dir:dir.clone(),generation,selection});tx.instant();
                    }));
        }
        StagePhase::Discovering if open.alive()=>list=list.child(text(wording("Поиск подготовленных изменений в индексе Git.","Reading actually staged changes from the Git index.")).font(UI).color(p.muted).wrap()),
        StagePhase::Discovering=>list=list.child(text(wording("Не удалось прочитать список. Вернитесь назад и повторите.","Could not read the list. Go back and retry.")).font(UI).color(p.danger).wrap()),
        StagePhase::Loading if open.alive()=>list=list.child(text(if unstage{wording("Проверка выбранных записей индекса и HEAD.","Checking selected index entries and HEAD.")}else{wording("Проверяю содержимое и индекс…","Checking current content and index…")}).font(UI).color(p.muted).wrap()),
        StagePhase::Running if open.alive()=>list=list.child(text(if unstage{wording("Снятие выбранных файлов с индекса.","Unstaging selected files.")}else{wording("Добавляю выбранные файлы…","Staging selected files…")}).font(UI).color(p.muted).wrap()),
        StagePhase::Loading|StagePhase::Running=>list=list.child(text(stage_action_error(&StageError::Uncertain,open.operation)).font(UI).color(p.danger).wrap()),
        StagePhase::Failed(error)|StagePhase::Done(Err(error))=>list=list.child(text(stage_action_error(error,open.operation)).font(UI).color(p.danger).wrap()),
        StagePhase::Done(Ok(count))=>list=list.child(text(format!("{}: {}",if unstage{wording("Снято с индекса","Files unstaged")}else{wording("Добавлено файлов","Files staged")},count)).font(UI_MED).color(p.text).wrap()).child(text(if unstage{wording("Изменён только индекс. Рабочие файлы не затронуты.","Only the index was changed. Working files remain untouched.")}else{wording("Можно создать коммит из индекса.","You can now commit the staged changes.")}).font(UI).color(p.muted).wrap()),
        StagePhase::Ready(preview)=>{
            list=list.child(text(format!("{}: {}",wording("Ветка","Branch"),preview.branch.strip_prefix("refs/heads/").unwrap_or(&preview.branch))).font(UI_MED).color(p.text).wrap_anywhere())
                .child(text(format!("{}: {}",wording("Родительский коммит","Parent commit"),preview.parent)).font(UI).color(p.muted).wrap_anywhere())
                .child(text(if unstage{wording("Выбранные записи индекса будут возвращены к HEAD. Рабочие файлы не изменятся. ВНИМАНИЕ: фрагменты, которые существуют только в индексе, будут исключены из подготовленного снимка и не восстановятся в рабочем файле. Показаны режимы и ID объектов, а не содержимое.","Selected index entries will return to HEAD; working files stay unchanged. WARNING: staged-only hunks not present in the working file will be removed from the staged snapshot; they will not be restored to the working file. Modes and object IDs are shown, not content.")}else{wording("В индекс попадёт всё текущее содержимое выбранных файлов, включая ещё не добавленные части. Остальные файлы и рабочая папка не изменятся. Проверьте секреты. Показаны режимы и ID объектов, а не содержимое.","Staging includes all current content of selected files, including unstaged hunks. Other files and the working tree remain unchanged. Review secrets. Modes and object IDs are shown, not content.")}).font(UI).color(if unstage{p.danger}else{p.muted}).wrap());
            for f in &preview.files{
                let detail=format!("{} {}… → {} {}…",f.old_mode,&f.old_oid[..12],f.new_mode,&f.new_oid[..12]);
                list=list.child(col().w_full().min_w(0.0).gap(3.0).label(format!("{}: {} {} → {} {}",f.path,f.old_mode,f.old_oid,f.new_mode,f.new_oid))
                    .child(text(f.path.clone()).font(UI_MED).color(p.text).wrap_anywhere()).child(text(detail).font(UI).color(p.muted).wrap_anywhere()));
            }
            let label=if unstage{wording("Снять выбранные файлы с индекса","Unstage selected files (index only)")}else{wording("Добавить выбранные файлы в индекс","Stage selected files")};
            let disabled=stage_target(host,sid).is_none()||host.review().git_commit.busy()||host.review().git_branch.busy();
            let sid=sid.to_owned();let generation=open.generation;
            list=list.child(row().key("android-git-stage-confirm").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed).child(text(label).font(UI_MED).color(p.text).wrap())
                .on_press(move|s:&mut H,tx:&mut Tx|{
                    if stage_target(s,&sid)!=Some((base.clone(),dir.clone()))||s.review().git_commit.busy()||s.review().git_branch.busy(){return;}
                    let Some(open)=s.review().git_stage.for_session(&sid,&base,&dir).filter(|o|o.generation==generation)else{return;};
                    let StagePhase::Ready(preview)=&open.phase else{return;};
                    if preview.operation!=open.operation{return;}
                    let request=preview.clone();let queue=s.server_jobs_token();
                    if let Some(open)=&mut s.review_mut().git_stage.open{open.phase=StagePhase::Running;open.queue=queue;}
                    s.spawn_job(ReviewJob::StageTrackedFiles{session_id:sid.clone(),base:base.clone(),dir:dir.clone(),generation,request});tx.instant();
                }));
        }
    }
    Some(scroller("android-git-stage-scroll").bar(Bar::MenuScroll).build::<H>(p,col().w_full().grow(1.0).min_h(0.0),list))
}
pub(super) fn unstage_candidates_completed(host:&mut dyn ReviewHost,sid:&str,base:&str,dir:&str,generation:u64,result:Result<Vec<String>,StageError>,tx:&mut Tx){
    let Some(open)=&mut host.review_mut().git_stage.open else{return;};
    if !open.matches(sid,base,dir)||open.generation!=generation||open.operation!=StageOperation::Unstage||!matches!(open.phase,StagePhase::Discovering){return;}
    open.phase=match result{
        Ok(candidates)=>StagePhase::Choosing{candidates,selected:Default::default(),truncated:false},
        Err(error)=>StagePhase::Failed(error),
    };tx.instant();
}
pub(super) fn stage_preview_completed(host:&mut dyn ReviewHost,sid:&str,base:&str,dir:&str,generation:u64,result:Result<StagePreview,StageError>,tx:&mut Tx){
    let Some(open)=&mut host.review_mut().git_stage.open else{return;};
    if !open.matches(sid,base,dir)||open.generation!=generation||!matches!(open.phase,StagePhase::Loading){return;}
    open.phase=match result{Ok(preview) if preview.operation==open.operation=>StagePhase::Ready(preview),Ok(_)=>StagePhase::Failed(StageError::Stale),Err(error)=>StagePhase::Failed(error)};tx.instant();
}
pub(super) fn stage_completed(host:&mut dyn ReviewHost,sid:&str,base:&str,dir:&str,generation:u64,result:Result<usize,StageError>,tx:&mut Tx){
    let success=result.is_ok();
    let Some(open)=&mut host.review_mut().git_stage.open else{return;};
    if !open.matches(sid,base,dir)||open.generation!=generation||!matches!(open.phase,StagePhase::Running){return;}
    open.phase=StagePhase::Done(result);
    if success {
        let commit=&mut host.review_mut().git_commit;
        if commit.open.as_ref().is_some_and(|o|o.base==base&&o.dir==dir)&&!commit.busy(){commit.open=None;commit.edit=rune::TextEdit::default();}
        if commit_here(host,sid)==Some((base.to_owned(),dir.to_owned())){super::note_branch_updated(host,dir,None);super::refresh(host,sid);}
    }
    tx.instant();
}


// Branch creation has its own two-step confirmation and async scope. Reuse
// the active local Review target and interlock all three Git write workflows.
#[derive(Hash)]
enum BranchPhase {
    Loading, Naming(BranchBase), Reviewing(BranchSelection), Ready(BranchPreview),
    Running, Done(Result<BranchPreview,BranchError>), Failed(BranchError),
}
struct BranchOpen { sid:String, base:String, dir:String, generation:u64, phase:BranchPhase, queue:Option<std::sync::Weak<()>> }
impl BranchOpen {
    fn alive(&self)->bool{self.queue.as_ref().is_none_or(|q|q.strong_count()>0)}
    fn matches(&self,sid:&str,base:&str,dir:&str)->bool{self.sid==sid&&self.base==base&&self.dir==dir}
}
#[derive(Default)]
pub struct BranchUi { next:u64, open:Option<BranchOpen>, edit:rune::TextEdit }
impl std::hash::Hash for BranchUi {
    fn hash<H:std::hash::Hasher>(&self,h:&mut H){
        use std::hash::Hash;
        self.next.hash(h);
        self.open.as_ref().map(|o|(&o.sid,&o.base,&o.dir,o.generation,&o.phase,o.alive())).hash(h);
        (&self.edit.text,self.edit.anchor,self.edit.focus,self.edit.focused,self.edit.preedit()).hash(h);
    }
}
impl BranchUi {
    fn for_session(&self,sid:&str,base:&str,dir:&str)->Option<&BranchOpen>{self.open.as_ref().filter(|o|o.matches(sid,base,dir))}
    fn busy(&self)->bool{self.open.as_ref().is_some_and(|o|matches!(o.phase,BranchPhase::Running)&&o.alive())}
}
pub fn read_branch_base(server:&opencode_kit::client::Server,base:&str,dir:&str)->Result<BranchBase,BranchError>{
    let(git,home)=commit_paths(server,base)?;
    history_reader::read_branch_base(&git,&home,std::path::Path::new(dir))
}
pub fn read_branch_preview(server:&opencode_kit::client::Server,base:&str,dir:&str,selection:&BranchSelection)->Result<BranchPreview,BranchError>{
    let(git,home)=commit_paths(server,base)?;
    history_reader::preview_branch(&git,&home,std::path::Path::new(dir),selection)
}
pub fn write_branch(server:&opencode_kit::client::Server,base:&str,dir:&str,preview:&BranchPreview)->Result<BranchPreview,BranchError>{
    let(git,home)=commit_paths(server,base)?;
    history_reader::create_branch(&git,&home,std::path::Path::new(dir),preview)
}
fn branch_error(error:&BranchError)->&'static str {
    match error{
        BranchError::InvalidName=>wording("Недопустимое имя ветки. Используйте короткое имя из латинских букв, цифр, тире, точки, подчёркивания и /, например feature/demo.","Invalid branch name. Use a short portable name such as feature/demo (letters, digits, -, _, . and /)."),
        BranchError::Exists=>wording("Такая ветка или конфликтующее имя уже существует. Ничего не перезаписано.","A branch or conflicting name already exists. Nothing was overwritten."),
        BranchError::Stale=>wording("Текущая ветка, коммит или настройки репозитория изменились. Вернитесь назад и проверьте снова.","The current branch, commit or repository changed. Go back and review again."),
        BranchError::Uncertain=>wording("Результат создания ветки неизвестен. Проверьте локальные ветки перед повтором. Автоматического повтора не будет.","Branch creation outcome is unknown. Check local refs before retrying. No automatic retry."),
        BranchError::LockCleanupUncertain=>wording("Не удалось подтвердить освобождение блокировок Git. Новая ветка уже может существовать. Проверьте ветки и блокировки перед повтором; вручную ничего не удалялось.","Could not verify Git lock cleanup. The new branch may already exist; check refs and locks before retrying. No locks were manually removed."),
        BranchError::Guard(CommitError::Outside)=>wording("Создание ветки доступно только в локальном проекте OpenCode.","Branch creation is available only in a local OpenCode project."),
        BranchError::Guard(CommitError::Failed)=>wording("Не удалось создать ветку. Проверьте состояние Git.","Could not create the branch. Check Git status."),
        BranchError::Guard(CommitError::Unsupported)=>wording("Нужен обычный локальный репозиторий с текущей веткой и коммитом. Особые конфигурации, операции и хуки не поддерживаются.","Requires an ordinary local repository with an existing checked-out branch and commit. Special config, hooks and unfinished operations are unsupported."),
        BranchError::Guard(error)=>commit_error(error),
    }
}
fn other_git_write_busy(host:&dyn ReviewHost)->bool{host.review().git_stage.busy()||host.review().git_commit.busy()}
pub fn branch_button<H:ReviewHost+'static>(host:&H,p:&Pal,sid:&str)->Option<El>{
    if !host.android_stage_target_active(sid){return None;}
    let(base,dir)=commit_here(host,sid)?;
    let state=&host.review().git_branch;
    let open=state.for_session(sid,&base,&dir).is_some();
    if !open&&stage_target(host,sid).is_none(){return None;}
    let disabled=state.busy()||other_git_write_busy(host);
    let label=if open{wording("Вернуться к изменениям","Back to changes")}else{wording("Создать локальную ветку","Create local branch")};
    let sid=sid.to_owned();
    Some(row().key("android-git-branch-button").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move|s:&mut H,tx:&mut Tx|{
            if !s.android_stage_target_active(&sid)||commit_here(s,&sid)!=Some((base.clone(),dir.clone()))||s.review().git_branch.busy()||other_git_write_busy(s){return;}
            if s.review().git_branch.for_session(&sid,&base,&dir).is_some(){
                let state=&mut s.review_mut().git_branch;state.open=None;state.edit=rune::TextEdit::default();tx.instant();return;
            }
            if stage_target(s,&sid)!=Some((base.clone(),dir.clone())){return;}
            let queue=s.server_jobs_token();
            let state=&mut s.review_mut().git_branch;state.next=state.next.wrapping_add(1);let generation=state.next;
            state.edit=rune::TextEdit::default();
            state.open=Some(BranchOpen{sid:sid.clone(),base:base.clone(),dir:dir.clone(),generation,phase:BranchPhase::Loading,queue});
            s.spawn_job(ReviewJob::ReadGitBranchBase{session_id:sid.clone(),base:base.clone(),dir:dir.clone(),generation});tx.instant();
        }))
}
fn branch_origin_lines(p:&Pal,origin:&BranchBase)->El{
    col().w_full().min_w(0.0).gap(4.0)
        .child(text(format!("{}: {}",wording("Проверенная исходная ветка","Reviewed source branch"),origin.branch)).font(UI_MED).color(p.text).wrap_anywhere())
        .child(text(format!("{}: {}",wording("Точный коммит","Exact commit"),origin.parent)).font(UI).color(p.text).wrap_anywhere())
}
pub fn branch_panel<H:ReviewHost+'static>(host:&H,p:&Pal,sid:&str)->Option<El>{
    use opencode_ui::scroller::{Bar,scroller};
    use rune_kit::TextInput;
    if !host.android_stage_target_active(sid){return None;}
    let(base,dir)=commit_here(host,sid)?;
    let state=&host.review().git_branch;
    let open=state.for_session(sid,&base,&dir)?;
    let mut list=col().key("android-git-branch-list").w_full().min_w(0.0).gap(10.0).px(12.0).py(10.0)
        .child(text(wording("Создание ветки без переключения","Create a branch without switching")).font(UI_MED).color(p.text).wrap())
        .child(text(dir.clone()).font(UI).color(p.muted).wrap_anywhere());
    match &open.phase{
        BranchPhase::Loading if open.alive()=>list=list.child(text(wording("Чтение текущей ветки Git.","Reading current Git branch.")).font(UI).color(p.muted).wrap()),
        BranchPhase::Reviewing(_) if open.alive()=>list=list.child(text(wording("Проверка точного имени и коммита.","Checking exact name and commit.")).font(UI).color(p.muted).wrap()),
        BranchPhase::Running if open.alive()=>list=list.child(text(wording("Создание локальной ветки.","Creating local branch.")).font(UI).color(p.muted).wrap()),
        BranchPhase::Loading|BranchPhase::Reviewing(_)=>list=list.child(text(wording("Проверка прервана. Вернитесь назад и проверьте снова.","Review interrupted. Go back and review again.")).font(UI).color(p.danger).wrap()),
        BranchPhase::Running=>list=list.child(text(branch_error(&BranchError::Uncertain)).font(UI).color(p.danger).wrap()),
        BranchPhase::Failed(error)|BranchPhase::Done(Err(error))=>list=list.child(text(branch_error(error)).font(UI).color(p.danger).wrap()),
        BranchPhase::Done(Ok(preview))=>list=list.child(text(wording("Локальная ветка создана","Local branch created")).font(UI_MED).color(p.success).wrap())
            .child(text(preview.target.clone()).font(UI_MED).color(p.text).wrap_anywhere())
            .child(branch_origin_lines(p,&preview.origin))
            .child(text(wording("Переключения не было. Индекс и рабочие файлы не затронуты; ветка не отправлена на сервер.","No checkout was performed. Index and working files were not touched; nothing was pushed.")).font(UI).color(p.muted).wrap()),
        BranchPhase::Naming(origin)=>{
            list=list.child(branch_origin_lines(p,origin));
            let label=wording("Имя новой ветки","New branch name");
            let input=TextInput::new(&state.edit).large().width(None).label(label).max_len(80)
                .selection_style(p.field_selection).on_edit(|s:&mut H|&mut s.review_mut().git_branch.edit)
                .build(&opencode_ui::palette::kit(p)).key("android-git-branch-name");
            let valid=history_reader::valid_branch_name(&state.edit.text)&&state.edit.preedit().is_none();
            let disabled=!valid||stage_target(host,sid).is_none()||other_git_write_busy(host);
            let name=state.edit.text.clone();
            list=list.child(text(label).font(UI_MED).color(p.text)).child(input)
                .child(text(wording("Например feature/demo. До 80 символов. Создаётся только локальная ссылка на текущий коммит.","For example feature/demo, up to 80 characters. Only a local ref at the current commit is created.")).font(UI).color(p.muted).wrap());
            if !name.is_empty()&&!valid&&state.edit.preedit().is_none(){list=list.child(text(branch_error(&BranchError::InvalidName)).font(UI).color(p.danger).wrap());}
            let label=wording("Проверить новую ветку","Review new branch");
            let sid=sid.to_owned();let generation=open.generation;
            list=list.child(row().key("android-git-branch-review").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed)
                .child(text(label).font(UI_MED).color(p.text).wrap())
                .on_press(move|s:&mut H,tx:&mut Tx|{
                    if stage_target(s,&sid)!=Some((base.clone(),dir.clone()))||other_git_write_busy(s){return;}
                    let state=&s.review().git_branch;
                    let Some(open)=state.for_session(&sid,&base,&dir).filter(|o|o.generation==generation)else{return;};
                    let BranchPhase::Naming(origin)=&open.phase else{return;};
                    if state.edit.preedit().is_some()||!history_reader::valid_branch_name(&state.edit.text){return;}
                    let selection=BranchSelection{origin:origin.clone(),name:state.edit.text.clone()};
                    let queue=s.server_jobs_token();let state=&mut s.review_mut().git_branch;
                    if let Some(open)=&mut state.open{open.phase=BranchPhase::Reviewing(selection.clone());open.queue=queue;}
                    state.edit.focused=false;
                    s.spawn_job(ReviewJob::PreviewGitBranch{session_id:sid.clone(),base:base.clone(),dir:dir.clone(),generation,selection});tx.instant();
                }));
        }
        BranchPhase::Ready(preview)=>{
            list=list.child(branch_origin_lines(p,&preview.origin))
                .child(text(format!("{}: {}",wording("Новая локальная ссылка","New local ref"),preview.target)).font(UI_MED).color(p.text).wrap_anywhere())
                .child(text(wording("Будет создана только эта новая ветка на указанном коммите. Текущая ветка, индекс и рабочие файлы не изменятся. Неподготовленные и подготовленные к коммиту изменения не входят в новую ссылку. Никакой отправки или отслеживания удалённой ветки.","Only this new branch at the exact commit will be created. Current branch, index and working files stay unchanged. Uncommitted staged or unstaged changes are not part of the new ref. No push or remote tracking.")).font(UI).color(p.muted).wrap());
            let disabled=stage_target(host,sid).is_none()||other_git_write_busy(host);
            let label=wording("Создать ветку без переключения","Create branch (no checkout)");
            let sid=sid.to_owned();let generation=open.generation;
            list=list.child(row().key("android-git-branch-confirm").w_full().min_h(44.0).center().px(8.0).role("button").label(label).radius(4.0).fill(p.q.neutral).disabled(disabled).focus_default(p).hover(p.hover).press(p.pressed)
                .child(text(label).font(UI_MED).color(p.text).wrap())
                .on_press(move|s:&mut H,tx:&mut Tx|{
                    if stage_target(s,&sid)!=Some((base.clone(),dir.clone()))||other_git_write_busy(s){return;}
                    let Some(open)=s.review().git_branch.for_session(&sid,&base,&dir).filter(|o|o.generation==generation)else{return;};
                    let BranchPhase::Ready(preview)=&open.phase else{return;};
                    let request=preview.clone();let queue=s.server_jobs_token();
                    if let Some(open)=&mut s.review_mut().git_branch.open{open.phase=BranchPhase::Running;open.queue=queue;}
                    s.spawn_job(ReviewJob::CreateLocalGitBranch{session_id:sid.clone(),base:base.clone(),dir:dir.clone(),generation,request});tx.instant();
                }));
        }
    }
    Some(scroller("android-git-branch-scroll").bar(Bar::MenuScroll).build::<H>(p,col().w_full().grow(1.0).min_h(0.0),list))
}
pub(super) fn branch_base_completed(host:&mut dyn ReviewHost,sid:&str,base:&str,dir:&str,generation:u64,result:Result<BranchBase,BranchError>,tx:&mut Tx){
    let Some(open)=&mut host.review_mut().git_branch.open else{return;};
    if !open.matches(sid,base,dir)||open.generation!=generation||!matches!(open.phase,BranchPhase::Loading){return;}
    open.phase=match result{Ok(origin)=>BranchPhase::Naming(origin),Err(error)=>BranchPhase::Failed(error)};tx.instant();
}
pub(super) fn branch_preview_completed(host:&mut dyn ReviewHost,sid:&str,base:&str,dir:&str,generation:u64,result:Result<BranchPreview,BranchError>,tx:&mut Tx){
    let Some(open)=&mut host.review_mut().git_branch.open else{return;};
    if !open.matches(sid,base,dir)||open.generation!=generation{return;}
    let BranchPhase::Reviewing(selection)=&open.phase else{return;};
    open.phase=match result{
        Ok(preview) if preview.origin==selection.origin&&preview.target==format!("refs/heads/{}",selection.name)=>BranchPhase::Ready(preview),
        Ok(_)=>BranchPhase::Failed(BranchError::Stale),
        Err(error)=>BranchPhase::Failed(error),
    };tx.instant();
}
pub(super) fn branch_completed(host:&mut dyn ReviewHost,sid:&str,base:&str,dir:&str,generation:u64,result:Result<BranchPreview,BranchError>,tx:&mut Tx){
    let state=&mut host.review_mut().git_branch;
    let Some(open)=&mut state.open else{return;};
    if !open.matches(sid,base,dir)||open.generation!=generation||!matches!(open.phase,BranchPhase::Running){return;}
    open.phase=BranchPhase::Done(result);state.edit=rune::TextEdit::default();
    // HEAD, index and working tree stay unchanged; do not trigger a diff
    // refresh here. The existing base-branch picker requests fresh refs.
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
