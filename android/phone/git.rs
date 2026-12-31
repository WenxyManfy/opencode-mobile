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
pub use history_reader::{Commit, HistoryError};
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
        if Instant::now() >= deadline { return Err(HistoryError::Timeout); }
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
            .args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") { cmd.env("SystemRoot", root); }
        let mut child = cmd.spawn().map_err(|_| HistoryError::Unavailable)?;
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
pub(super) fn history_completed(host: &mut dyn ReviewHost, sid: &str, base: &str, dir: &str,
    generation: u64, result: Result<Vec<Commit>, HistoryError>, tx: &mut Tx) {
    // A reply may arrive while another chat is in view. Match the saved request; its view is only rendered for the original target.
    let history = &mut host.review_mut().git_history;
    let Some(open) = &mut history.open else { return; };
    if open.session_id != sid || open.base != base || open.dir != dir || open.generation != generation { return; }
    open.result = Some(result);
    tx.instant();
}
