type Adapt = (path: string, change: (src: string) => string) => void

// Keep the picked display name in the draft, but use a portable final path component
// on disk. Each upload already has its own message directory, so fallback names are unique.
const names = String.raw`
fn document_name(name: &str) -> String {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || matches!(stem.as_bytes(), [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']);
    if !reserved && !name.is_empty() && name.len() <= 240 && !name.ends_with(['.', ' '])
        && !name.chars().any(|ch| ch.is_control() || "<>:\"/\\|?*".contains(ch)) { return name.to_owned(); }
    match name.rsplit_once('.') {
        Some((_, ext)) if !ext.is_empty() && ext.len() <= 16
            && ext.bytes().all(|b| b.is_ascii_alphanumeric()) => format!("file.{ext}"),
        _ => "file".to_owned(),
    }
}`



// The server normally writes into a new message-id directory. For the exact embedded
// server, reserve that directory and the empty destination inode exclusively first.
// Only a matching successful acknowledgement with unchanged identity and content can
// arm cleanup; ambiguous HTTP timeouts and unverified artifacts are retained.
const ownedUpload = String.raw`
#[cfg(target_os = "android")]
mod owned_upload {
    use std::fs::{self, File, Metadata, OpenOptions};
    use std::hash::{BuildHasher, DefaultHasher, Hasher, RandomState};
    use std::io::Read;
    use std::time::SystemTime;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Component, Path, PathBuf};

    type Cleanup = Box<dyn FnOnce() + Send>;

    #[derive(PartialEq, Eq)]
    struct Identity { device: u64, inode: u64, links: u64 }

    fn path_id(_: &Path, metadata: &Metadata) -> Option<Identity> {
        Some(Identity { device: metadata.dev(), inode: metadata.ino(), links: metadata.nlink() })
    }

    fn handle_id(_: &File, metadata: &Metadata) -> Option<Identity> {
        Some(Identity { device: metadata.dev(), inode: metadata.ino(), links: metadata.nlink() })
    }

    fn open_entry(path: &Path) -> std::io::Result<File> {
        // Android/Linux O_NOFOLLOW | O_NONBLOCK: neither a replaced symlink nor a
        // raced FIFO can make us follow or block while checking the owned entry.
        OpenOptions::new().read(true).custom_flags(0x20000 | 0x800).open(path)
    }

    fn create_entry(path: &Path) -> std::io::Result<File> {
        // Only the empty placeholder is created here; the authenticated HTTP endpoint
        // writes the payload. O_EXCL/no-follow protects the original inode identity.
        OpenOptions::new().read(true).write(true).create_new(true).mode(0o600)
            .custom_flags(0x20000 | 0x800).open(path)
    }

    fn change_stamp(metadata: &Metadata) -> (i64, i64) {
        (metadata.ctime(), metadata.ctime_nsec())
    }

    fn anchor(file: &File, _: &Path) -> PathBuf {
        // Keep a live directory handle so a replaced parent path cannot redirect unlink.
        PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
    }

    fn same_entry(access: &Path, expected: &Path, handle: &File, directory: bool) -> bool {
        let Ok(found) = fs::symlink_metadata(access) else { return false; };
        let Ok(opened) = handle.metadata() else { return false; };
        if directory {
            if !found.is_dir() || !opened.is_dir() { return false; }
        } else if !found.is_file() || !opened.is_file() {
            return false;
        }
        let Some(a) = path_id(access, &found) else { return false; };
        let Some(b) = handle_id(handle, &opened) else { return false; };
        a.device == b.device && a.inode == b.inode
            && (directory || (a.links == 1 && b.links == 1))
            && fs::canonicalize(access).is_ok_and(|path| path == expected)
    }

    fn checked_open(access: &Path, expected: &Path, directory: bool) -> Option<File> {
        let meta = fs::symlink_metadata(access).ok()?;
        if (directory && !meta.is_dir()) || (!directory && !meta.is_file()) { return None; }
        let handle = open_entry(access).ok()?;
        same_entry(access, expected, &handle, directory).then_some(handle)
    }

    fn component(value: &str) -> bool {
        let mut parts = Path::new(value).components();
        matches!(parts.next(), Some(Component::Normal(name)) if name == value)
            && parts.next().is_none()
    }

    // Fingerprint only bounded local uploads, without retaining their payload in memory.
    // Two per-attempt keyed hashes in fixed-size blocks detect ordinary same-inode edits
    // independently of the HTTP reader's chunk sizes. This is not a cryptographic proof
    // against a hostile process with the same UID.
    pub(super) const MAX_OWNED_BYTES: u64 = 20 << 20;
    const BLOCK: usize = 16 << 10;
    struct StreamMark {
        hashes: [DefaultHasher; 2],
        tail: Vec<u8>,
        bytes: u64,
    }
    impl StreamMark {
        fn new(keys: &[RandomState; 2]) -> Self {
            Self { hashes: [keys[0].build_hasher(), keys[1].build_hasher()], tail: Vec::with_capacity(BLOCK), bytes: 0 }
        }
        fn flush(&mut self) {
            for hash in &mut self.hashes { hash.write(&self.tail); }
            self.tail.clear();
        }
        fn push(&mut self, mut bytes: &[u8]) {
            if bytes.len() as u64 > MAX_OWNED_BYTES.saturating_sub(self.bytes) {
                self.bytes = MAX_OWNED_BYTES + 1;
                return;
            }
            if self.bytes > MAX_OWNED_BYTES { return; }
            self.bytes += bytes.len() as u64;
            while !bytes.is_empty() {
                let n = (BLOCK - self.tail.len()).min(bytes.len());
                self.tail.extend_from_slice(&bytes[..n]);
                bytes = &bytes[n..];
                if self.tail.len() == BLOCK { self.flush(); }
            }
        }
        fn finish(mut self) -> Option<(u64, [u64; 2])> {
            if self.bytes > MAX_OWNED_BYTES { return None; }
            if !self.tail.is_empty() { self.flush(); }
            Some((self.bytes, [self.hashes[0].finish(), self.hashes[1].finish()]))
        }
    }

    pub(super) struct Fingerprint {
        keys: [RandomState; 2],
        stream: StreamMark,
    }
    impl Fingerprint {
        pub(super) fn new() -> Self {
            let keys = [RandomState::new(), RandomState::new()];
            let stream = StreamMark::new(&keys);
            Self { keys, stream }
        }
        pub(super) fn push(&mut self, bytes: &[u8]) { self.stream.push(bytes); }
        fn matches(self, handle: &File, size: u64) -> bool {
            let Some(expected) = self.stream.finish() else { return false; };
            if expected.0 != size || size > MAX_OWNED_BYTES { return false; }
            let mut observed = StreamMark::new(&self.keys);
            let mut reader = handle;
            let mut left = size;
            let mut chunk = [0u8; BLOCK];
            while left != 0 {
                let n = left.min(BLOCK as u64) as usize;
                if reader.read_exact(&mut chunk[..n]).is_err() { return false; }
                observed.push(&chunk[..n]);
                left -= n as u64;
            }
            reader.read(&mut chunk[..1]).ok() == Some(0) && observed.finish() == Some(expected)
        }
    }

    #[derive(PartialEq, Eq)]
    struct Stamp { size: u64, modified: SystemTime, changed: (i64, i64) }
    fn stamp(handle: &File) -> Option<Stamp> {
        let metadata = handle.metadata().ok()?;
        Some(Stamp { size: metadata.len(), modified: metadata.modified().ok()?, changed: change_stamp(&metadata) })
    }

    pub(super) struct Reservation {
        root: PathBuf,
        parent: File,
        dir: PathBuf,
        child: File,
        name: String,
        entry: File,
    }

    // No directory is removed here or on Reservation drop: an uncertain HTTP response
    // may still have a server-side write in progress.
    pub(super) fn reserve(home: &str, id: &str, name: &str) -> Option<Reservation> {
        let home = Path::new(home);
        if !home.is_absolute() || !component(id) || !component(name) { return None; }
        let home_fd = checked_open(home, home, true)?;
        let root = home.join("uploads");
        let root_access = anchor(&home_fd, home).join("uploads");
        match fs::create_dir(&root_access) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
        let parent = checked_open(&root_access, &root, true)?;
        let dir = root.join(id);
        let access = anchor(&parent, &root).join(id);
        // Existing directories, including prior successful uploads, never become ours.
        fs::create_dir(&access).ok()?;
        let child = checked_open(&access, &dir, true)?;
        let file = dir.join(name);
        let access = anchor(&child, &dir).join(name);
        let entry = create_entry(&access).ok()?;
        if !same_entry(&access, &file, &entry, false) || entry.metadata().ok()?.len() != 0 { return None; }
        Some(Reservation { root, parent, dir, child, name: name.to_owned(), entry })
    }

    impl Reservation {
        fn file(&self) -> PathBuf { self.dir.join(&self.name) }
        fn access(&self) -> PathBuf { anchor(&self.child, &self.dir).join(&self.name) }
        fn dir_access(&self) -> PathBuf {
            anchor(&self.parent, &self.root).join(self.dir.file_name().unwrap_or_default())
        }
        fn current(&self) -> bool {
            same_entry(&self.root, &self.root, &self.parent, true)
                && same_entry(&self.dir_access(), &self.dir, &self.child, true)
        }

        // The original empty inode must still be the exact acknowledged entry. If the
        // server replaced it or an ordinary editor changed its payload before the ACK,
        // ownership is uncertain. Verification runs on the upload worker, never the UI.
        pub(super) fn confirm(self, written: &str, size: u64, fingerprint: Fingerprint) -> Option<Cleanup> {
            if self.file().to_str()? != written || !self.current()
                || !same_entry(&self.access(), &self.file(), &self.entry, false) { return None; }
            let snapshot = stamp(&self.entry)?;
            if snapshot.size != size || !fingerprint.matches(&self.entry, size)
                || stamp(&self.entry).as_ref() != Some(&snapshot) || !self.current()
                || !same_entry(&self.access(), &self.file(), &self.entry, false) { return None; }
            Some(Box::new(move || {
                // No content reads on handoff/drop. Verify the retained inode and stat
                // immediately before unlink; there is no atomic compare-and-unlink for a
                // hostile last-moment same-UID rename. Uncertain entries are kept.
                let access = self.access();
                if !self.current() || !same_entry(&access, &self.file(), &self.entry, false)
                    || stamp(&self.entry).as_ref() != Some(&snapshot) { return; }
                if fs::remove_file(&access).is_ok() {
                    // Never recursively remove a directory; another entry wins over cleanup.
                    if self.current() { let _ = fs::remove_dir(self.dir_access()); }
                }
            }))
        }
    }
}
`

// Keep Android's pathless SAF state independently bounded; native FileHandle reads cannot yet be interrupted.
const androidReadLifecycle = String.raw`
#[cfg(target_os = "android")]
pub(super) mod android_reads {
    use rune::machine::Attempt;
    use std::sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering}};
    use std::time::{Duration, Instant};

    // Android providers may block in an OS read which cannot be interrupted from
    // Rune's FileHandle. Keep those reads off the shared task pool and bound the
    // number of workers, even after their UI state has been cancelled.
    pub const MAX_WORKERS: usize = 2;
    // Maximum inactivity between real stages or bytes, not a budget for a whole selection.
    pub const DEADLINE: Duration = Duration::from_secs(120);
    static WORKERS: AtomicUsize = AtomicUsize::new(0);

    pub struct Lease;
    impl Lease {
        pub fn acquire() -> Option<Self> {
            WORKERS.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n|
                (n < MAX_WORKERS).then_some(n + 1)).ok().map(|_| Self)
        }
    }
    impl Drop for Lease {
        fn drop(&mut self) { WORKERS.fetch_sub(1, Ordering::AcqRel); }
    }

    #[derive(Clone)]
    pub struct Control {
        stop: Arc<AtomicBool>,
        deadline: Arc<Mutex<Instant>>,
    }
    impl Control {
        pub fn new(now: Instant) -> Self {
            Self { stop: Arc::new(AtomicBool::new(false)), deadline: Arc::new(Mutex::new(now + DEADLINE)) }
        }
        pub fn flag(&self) -> Arc<AtomicBool> { self.stop.clone() }
        pub fn cancel(&self) { self.stop.store(true, Ordering::Release); }
        pub fn live_at(&self, now: Instant) -> bool {
            !self.stop.load(Ordering::Acquire) && now < *self.deadline.lock().unwrap_or_else(|e| e.into_inner())
        }
        pub fn wait_at(&self, now: Instant) -> Duration {
            if self.stop.load(Ordering::Acquire) { Duration::ZERO }
            else { self.deadline.lock().unwrap_or_else(|e| e.into_inner()).saturating_duration_since(now) }
        }
        // A late provider return cannot renew the deadline, even when no UI poll ran.
        pub fn worker_live_at(&self, now: Instant, progressed: bool) -> bool {
            let mut deadline = self.deadline.lock().unwrap_or_else(|e| e.into_inner());
            if self.stop.load(Ordering::Acquire) || now >= *deadline {
                self.cancel();
                return false;
            }
            if progressed { *deadline = now + DEADLINE; }
            true
        }
        pub fn worker_live(&self) -> bool { self.worker_live_at(Instant::now(), false) }
        pub fn worker_progress(&self) -> bool { self.worker_live_at(Instant::now(), true) }
    }

    pub fn gate_at(stop: &AtomicBool, control: Option<&Control>, now: Instant, progressed: bool) -> bool {
        !stop.load(Ordering::Acquire) && control.is_none_or(|c| c.worker_live_at(now, progressed))
    }

    pub fn gate(stop: &AtomicBool, control: Option<&Control>, progressed: bool) -> bool {
        gate_at(stop, control, Instant::now(), progressed)
    }

    struct Batch {
        control: Control,
        // Inline reads reserve their possible fallback upload attempt too.
        pairs: Vec<(Attempt, Option<Attempt>)>,
    }

    pub struct Cancelled {
        pub reads: Vec<Attempt>,
        pub attempts: Vec<Attempt>,
    }

    #[derive(Default)]
    pub struct Book {
        batches: Vec<Batch>,
    }

    impl Book {
        pub fn register(&mut self, control: Control, pairs: Vec<(Attempt, Option<Attempt>)>) {
            if !pairs.is_empty() { self.batches.push(Batch { control, pairs }); }
        }

        pub fn live_read(&self, id: Attempt, now: Instant) -> bool {
            self.batches.iter().any(|b| b.control.live_at(now) && b.pairs.iter().any(|p| p.0 == id))
        }

        // None is an ordinary non-batch upload; Some(false) is stale.
        pub fn live_attempt(&self, id: Attempt, now: Instant) -> Option<bool> {
            self.batches.iter().find(|b| b.pairs.iter().any(|p| p.1 == Some(id)))
                .map(|b| b.control.live_at(now))
        }

        pub fn discard(&mut self, ids: &[Attempt]) {
            for b in &mut self.batches { b.pairs.retain(|p| !ids.contains(&p.0)); }
            self.batches.retain(|b| !b.pairs.is_empty());
        }

        pub fn take_read(&mut self, id: Attempt, now: Instant) -> bool {
            if !self.live_read(id, now) { return false; }
            self.discard(&[id]);
            true
        }

        fn stop_batch(&mut self, i: usize) -> Cancelled {
            let b = self.batches.swap_remove(i);
            b.control.cancel();
            Cancelled {
                reads: b.pairs.iter().map(|p| p.0).collect(),
                attempts: b.pairs.into_iter().filter_map(|p| p.1).collect(),
            }
        }

        pub fn cancel_attempt(&mut self, attempt: Attempt) -> Option<Cancelled> {
            let i = self.batches.iter().position(|b| b.pairs.iter().any(|p| p.1 == Some(attempt)))?;
            Some(self.stop_batch(i))
        }

        pub fn expire(&mut self, now: Instant) -> Vec<Cancelled> {
            let mut out = Vec::new();
            while let Some(i) = self.batches.iter().position(|b| !b.control.live_at(now)) {
                out.push(self.stop_batch(i));
            }
            out
        }

        pub fn next_wait(&self, now: Instant) -> Option<Duration> {
            self.batches.iter().map(|b| b.control.wait_at(now)).min()
        }
    }
}
`

function handleLifecycle(src: string) {
  const patch = (before: string, after: string) => {
    if (src.split(before).length !== 2) throw Error(`Review Android pending handle lifecycle: ${before}`)
    src = src.replace(before, after)
  }
  patch("let pending_attempts: Vec<Attempt> = pre_registered.iter().map(|&(a, _)| a).collect();",
    `$&
    #[cfg(target_os = "android")]
    let lease = match android_reads::Lease::acquire() {
        Some(lease) => lease,
        None => {
            for (attempt, name) in pre_registered {
                fail_prepared_upload(host, attempt, format!("{name}: document readers busy"));
            }
            let detail = if opencode_i18n::locale().id() == "ru" {
                "Чтение документов занято. Попробуйте позже или перезапустите приложение."
            } else { "Document readers are busy. Try again later or restart the app." };
            host.toast_fail(opencode_i18n::t!("rune.attach.failed").into(), detail.to_owned());
            return;
        }
    };
    #[cfg(target_os = "android")]
    let control = android_reads::Control::new(std::time::Instant::now());
    #[cfg(target_os = "android")]
    let mut jobs = jobs;`,
  )
  patch("        (a.runner.uploads_tx.clone(), a.store.waker.clone())\n    };\n    let remaining_ids = all_read_ids.clone();",
    `        #[cfg(target_os = "android")]
        {
            let pairs = jobs.iter_mut().map(|job| match job {
                PickedJob::InlineCandidate { read_id, fallback_attempt, .. } => (*read_id, Some(*fallback_attempt)),
                PickedJob::Upload { read_id, prepared } => {
                    prepared.stop = control.flag();
                    prepared.control = Some(control.clone());
                    if let Some(run) = a.runner.runs.get_mut(&prepared.attempt) {
                        run.stop = prepared.stop.clone();
                    }
                    (*read_id, Some(prepared.attempt))
                }
                PickedJob::UploadUnavailable { read_id, .. } => (*read_id, None),
            }).collect();
            a.runner.android_reads.register(control.clone(), pairs);
        }
        (a.runner.uploads_tx.clone(), a.store.waker.clone())
    };
    // Arm the UI deadline even if the worker has not started yet.
    #[cfg(target_os = "android")]
    if let Some(w) = &wake { w(); }
    let remaining_ids = all_read_ids.clone();`,
  )
  patch("    let spawned = spawn_async(\"attachment-read\", async move {\n        let mut guard",
    `    let worker = async move {
        #[cfg(target_os = "android")]
        let _lease = lease;
        let mut guard`,
  )
  patch("        for job in jobs {\n            match job {",
    `        for job in jobs {
            #[cfg(target_os = "android")]
            if !control.worker_progress() { break; }
            match job {`,
  )
  patch("                    match handle.read_inline().await {",
    `                    let result = handle.read_inline().await;
                    #[cfg(target_os = "android")]
                    if !control.worker_progress() { break; }
                    match result {`,
  )
  patch("                                let id = opencode_kit::client::message_id();",
    `                                #[cfg(target_os = "android")]
                                if !control.worker_live() { break; }
                                $&`,
  )
  patch("                                let stop = Arc::new(AtomicBool::new(false));",
    `                                #[cfg(target_os = "android")]
                                let stop = control.flag();
                                #[cfg(not(target_os = "android"))]
                                $&`,
  )
  patch("                                    stop,\n                                    tag,\n                                };",
    `                                    stop,
                                    #[cfg(target_os = "android")]
                                    control: Some(control.clone()),
                                    tag,
                                };`,
  )
  patch("                                execute_upload(server, &directory, prepared, guard.out.clone(), guard.wake.clone()).await;",
    `                                #[cfg(target_os = "android")]
                                if !control.worker_live() { break; }
                                $&`,
  )
  patch("    });\n    if let Err(err) = spawned {\n        host.attach_mut().runner.pending_handles.settle_all(&all_read_ids);",
    `    };
    #[cfg(not(target_os = "android"))]
    let spawned = spawn_async("attachment-read", worker);
    #[cfg(target_os = "android")]
    let spawned = std::thread::Builder::new().name("ocm-saf-read".into())
        .spawn(move || opencode_kit::async_task::block_on_fast(worker)).map(|_| ());
    if let Err(err) = spawned {
        #[cfg(target_os = "android")]
        host.attach_mut().runner.android_reads.discard(&all_read_ids);
        host.attach_mut().runner.pending_handles.settle_all(&all_read_ids);`,
  )
  return src + androidReadLifecycle
}


// Bun can escape non-ASCII text in raw tagged templates as JS-style Unicode escapes.
// Interpolate the cooked string so the generated Rust receives actual UTF-8.
const readTimeoutRu = "Чтение документов заняло слишком много времени. Выберите файлы снова."
const androidReadTransfer = String.raw`
#[cfg(target_os = "android")]
const ANDROID_READ_WAKE_KEY: WakeKey = WakeKey::new(0x6174_7463_5f73_6166);

#[cfg(target_os = "android")]
fn sync_android_read_wake(host: &dyn AttachmentsHost, tx: &mut Tx) {
    let wait = host.attach_ref().runner.android_reads.next_wait(std::time::Instant::now());
    if tx.clock().is_finite() && let Some(wait) = wait {
        tx.wake_at_key(ANDROID_READ_WAKE_KEY, tx.clock() + wait.as_secs_f64());
    } else {
        tx.cancel_wake(ANDROID_READ_WAKE_KEY);
    }
}

#[cfg(target_os = "android")]
fn cancel_android_batch(host: &mut dyn AttachmentsHost, cancelled: super::handles::android_reads::Cancelled) {
    let uploads = {
        let a = host.attach_mut();
        a.runner.pending_handles.settle_all(&cancelled.reads);
        a.uploads.list().iter().filter(|u| cancelled.attempts.contains(&u.attempt))
            .map(|u| u.id.clone()).collect::<Vec<_>>()
    };
    for id in uploads { cancel_upload_core(host, &id); }
}

#[cfg(target_os = "android")]
fn expire_android_reads(host: &mut dyn AttachmentsHost, tx: &mut Tx) -> bool {
    let expired = host.attach_mut().runner.android_reads.expire(std::time::Instant::now());
    if expired.is_empty() { return false; }
    for cancelled in expired { cancel_android_batch(host, cancelled); }
    let detail = if opencode_i18n::locale().id() == "ru" {
        "${readTimeoutRu}"
    } else { "Reading documents timed out. Select the files again." };
    host.toast_fail(opencode_i18n::t!("rune.attach.failed").into(), detail.to_owned());
    tx.instant();
    true
}
`


// Retain the host/Web reader; Android checks the same monotonic control at each native boundary.
function resolverLifecycle(src: string) {
  const from = src.indexOf("async fn resolve_handle_body(")
  const to = src.indexOf("async fn resolve_web_file_body(", from)
  if (from < 0 || to < from) throw Error("Review native resolver boundaries")
  let resolver = src.slice(from, to)
  const check = "if stop.load(Ordering::Relaxed) {"
  const first = ") -> Result<ResolvedHandle, UploadError> {\n    "
  const sniff = "let head_bytes = handle.read_range(0, 4096).await.map_err(|e| upload_io_error(name, e))?;"
  if (resolver.split(check).length !== 4 || resolver.split(first).length !== 2 || resolver.split(sniff).length !== 2)
    throw Error("Review native resolver deadline hooks")
  resolver = resolver.replaceAll(check, "if !alive() {")
    .replace(first, `${first}#[cfg(target_os = "android")]
    let alive = || android_read_gate(stop, control, false);
    #[cfg(not(target_os = "android"))]
    let alive = || !stop.load(Ordering::Relaxed);
    `)
    .replace(sniff, `$&
            #[cfg(target_os = "android")]
            if !android_read_gate(stop, control, true) { return Err(UploadError::Aborted); }`)
  return src.slice(0, from) + resolver + src.slice(to)
}

function transferLifecycle(src: string) {
  src = resolverLifecycle(src)
  const patch = (before: string, after: string) => {
    if (src.split(before).length !== 2) throw Error(`Review Android pending transfer lifecycle: ${before}`)
    src = src.replace(before, after)
  }
  patch("pub fn poll_uploads(host: &mut dyn AttachmentsHost, tx: &mut Tx) -> bool {\n    let now = tx.clock();",
    `$&
    // Expire before inspecting queued completions. A late successful read must not land.
    #[cfg(target_os = "android")]
    let read_changed = expire_android_reads(host, tx);
    #[cfg(not(target_os = "android"))]
    let read_changed = false;`,
  )
  patch("        return false;\n    }\n    let mut changed = false;\n    for copied in events {",
    `        #[cfg(target_os = "android")]
        sync_android_read_wake(host, tx);
        return read_changed;
    }
    let mut changed = read_changed;
    for copied in events {
        #[cfg(target_os = "android")]
        { changed |= expire_android_reads(host, tx); }`,
  )
  patch("            Copied::HandlePhase(read_id, phase) => {\n                host.attach_mut()",
    `            Copied::HandlePhase(read_id, phase) => {
                #[cfg(target_os = "android")]
                if !host.attach_ref().runner.android_reads.live_read(read_id, std::time::Instant::now()) { continue; }
                host.attach_mut()`,
  )
  patch("            Copied::InlineReady { read_id, server, draft, attachment } => {\n                host.attach_mut().runner.pending_handles.settle(read_id);",
    `            Copied::InlineReady { read_id, server, draft, attachment } => {
                #[cfg(target_os = "android")]
                {
                    let a = host.attach_mut();
                    if !a.runner.android_reads.take_read(read_id, std::time::Instant::now())
                        || !a.runner.pending_handles.settle(read_id) { continue; }
                }
                #[cfg(not(target_os = "android"))]
                host.attach_mut().runner.pending_handles.settle(read_id);`,
  )
  patch("            Copied::BeginUpload { attempt, id, name, mime, size, stop, tag, server, draft } => {",
    `$&
                #[cfg(target_os = "android")]
                if host.attach_ref().runner.android_reads.live_attempt(attempt, std::time::Instant::now()) != Some(true) {
                    stop.store(true, Ordering::Release);
                    continue;
                }`,
  )
  patch("            Copied::UploadUnavailable { read_id } => {\n                host.attach_mut().runner.pending_handles.settle(read_id);",
    `            Copied::UploadUnavailable { read_id } => {
                #[cfg(target_os = "android")]
                if !host.attach_mut().runner.android_reads.take_read(read_id, std::time::Instant::now()) { continue; }
                host.attach_mut().runner.pending_handles.settle(read_id);`,
  )
  patch("            Copied::ReadFailed { read_id, name, error } => {\n                host.attach_mut().runner.pending_handles.settle(read_id);",
    `            Copied::ReadFailed { read_id, name, error } => {
                #[cfg(target_os = "android")]
                if !host.attach_mut().runner.android_reads.take_read(read_id, std::time::Instant::now()) { continue; }
                host.attach_mut().runner.pending_handles.settle(read_id);`,
  )
  patch("            Copied::BatchSettled(ids) => {\n                host.attach_mut().runner.pending_handles.settle_all(&ids);",
    `            Copied::BatchSettled(ids) => {
                #[cfg(target_os = "android")]
                host.attach_mut().runner.android_reads.discard(&ids);
                host.attach_mut().runner.pending_handles.settle_all(&ids);`,
  )
  patch("            Copied::Progress(attempt, loaded, total) => {",
    `$&
                #[cfg(target_os = "android")]
                if host.attach_ref().runner.android_reads.live_attempt(attempt, std::time::Instant::now()) == Some(false) { continue; }`,
  )
  patch("            Copied::Done(attempt, done) => {",
    `$&
                #[cfg(target_os = "android")]
                if host.attach_ref().runner.android_reads.live_attempt(attempt, std::time::Instant::now()) == Some(false) { continue; }`,
  )
  patch("    sync_wake(had_stall, host.attach_ref().uploads.next_stall(), tx);\n    changed\n}",
    `    sync_wake(had_stall, host.attach_ref().uploads.next_stall(), tx);
    #[cfg(target_os = "android")]
    { changed |= expire_android_reads(host, tx); sync_android_read_wake(host, tx); }
    changed
}`,
  )
  patch("            uploads::Effect::Abort(attempt) => {\n                let run",
    `            uploads::Effect::Abort(attempt) => {
                #[cfg(target_os = "android")]
                if let Some(cancelled) = host.attach_mut().runner.android_reads.cancel_attempt(attempt) {
                    cancel_android_batch(host, cancelled);
                }
                let run`,
  )
  patch("pub fn cancel_upload(host: &mut dyn AttachmentsHost, id: &str) {\n    let effects",
    `pub fn cancel_upload(host: &mut dyn AttachmentsHost, id: &str) {
    #[cfg(target_os = "android")]
    {
        let attempt = host.attach_ref().uploads.list().iter().find(|u| u.id == id).map(|u| u.attempt);
        if let Some(attempt) = attempt {
            let cancelled = host.attach_mut().runner.android_reads.cancel_attempt(attempt);
            if let Some(cancelled) = cancelled {
                cancel_android_batch(host, cancelled);
                let detail = if opencode_i18n::locale().id() == "ru" {
                    "Оставшиеся документы этой выборки отменены. При необходимости выберите их снова."
                } else { "Remaining documents in this selection were cancelled. Select them again if needed." };
                host.toast_say(opencode_i18n::t!("rune.attach.failed").into(), detail.to_owned());
                return;
            }
        }
    }
    cancel_upload_core(host, id);
}

fn cancel_upload_core(host: &mut dyn AttachmentsHost, id: &str) {
    let effects`,
  )
  patch("use super::{AttachmentsHost, Copied, FailKind, Failed, UploadRun, mime_for, uploads};",
    `$&
#[cfg(target_os = "android")]
use super::handles::android_reads::{Control as AndroidReadControl, gate as android_read_gate};`,
  )
  patch("    pub(super) stop: Arc<AtomicBool>,\n    pub(super) tag: String,",
    `    pub(super) stop: Arc<AtomicBool>,
    #[cfg(target_os = "android")]
    pub(super) control: Option<AndroidReadControl>,
    pub(super) tag: String,`,
  )
  patch("Some(PreparedUpload { attempt, name, mime, size, source, stop, tag })",
    `Some(PreparedUpload { attempt, name, mime, size, source, stop, tag,
        #[cfg(target_os = "android")]
        control: None,
    })`,
  )
  patch("let PreparedUpload { attempt, name, mime, size, source, stop, tag } = prepared;",
    `let PreparedUpload { attempt, name, mime, size, source, stop, tag,
        #[cfg(target_os = "android")]
        control,
    } = prepared;`,
  )
  patch("    stop: &AtomicBool,\n    out: std::sync::mpsc::Sender<Copied>,",
    `    stop: &AtomicBool,
    #[cfg(target_os = "android")]
    control: Option<&AndroidReadControl>,
    out: std::sync::mpsc::Sender<Copied>,`,
  )
  patch("    let mut sent = move |n: u64| {",
    `    #[cfg(target_os = "android")]
    let mut moved = 0u64;
    let mut sent = move |n: u64| {
        #[cfg(target_os = "android")]
        {
            if !android_read_gate(stop, control, n > moved) { return false; }
            moved = moved.max(n);
        }`,
  )
  patch("    server.upload_tagged(tag, directory, name, body, total, &mut sent).await",
    `    #[cfg(target_os = "android")]
    if !android_read_gate(stop, control, false) { return Err(UploadError::Aborted); }
    let result = server.upload_tagged(tag, directory, name, body, total, &mut sent).await;
    #[cfg(target_os = "android")]
    if !android_read_gate(stop, control, false) { return Err(UploadError::Aborted); }
    result`,
  )
  patch("    let body = match &*source {",
    `    #[cfg(target_os = "android")]
    let ready = android_read_gate(&stop, control.as_ref(), false);
    #[cfg(not(target_os = "android"))]
    let ready = true;
    let body = if !ready {
        Err(UploadError::Aborted)
    } else { match &*source {`,
  )
  patch("        UploadSource::Handle { handle, known_mime } => {\n            resolve_handle_body(handle, &name, known_mime.is_some(), &stop).await.map(|resolved| {\n                if let Some(resolved_mime) = resolved.mime {\n                    final_mime = resolved_mime;\n                }\n                if resolved.announce_total {\n                    out.send(Copied::Progress(attempt, 0, resolved.total)).ok();\n                    notify_waker(wake.as_ref());\n                }\n                (resolved.body, resolved.total)\n            })\n        }",
    `        UploadSource::Handle { handle, known_mime } => {
            #[cfg(target_os = "android")]
            let resolved = resolve_handle_body(handle, &name, known_mime.is_some(), &stop, control.as_ref()).await;
            #[cfg(not(target_os = "android"))]
            let resolved = resolve_handle_body(handle, &name, known_mime.is_some(), &stop).await;
            resolved.and_then(|resolved| {
                #[cfg(target_os = "android")]
                if !android_read_gate(&stop, control.as_ref(), false) { return Err(UploadError::Aborted); }
                if let Some(resolved_mime) = resolved.mime {
                    final_mime = resolved_mime;
                }
                if resolved.announce_total {
                    out.send(Copied::Progress(attempt, 0, resolved.total)).ok();
                    notify_waker(wake.as_ref());
                }
                Ok((resolved.body, resolved.total))
            })
        }`,
  )
  patch("    };\n    let copied = match body {\n        Ok((mut body, total)) => {",
    `    } };
    #[cfg(target_os = "android")]
    let ready = android_read_gate(&stop, control.as_ref(), false);
    #[cfg(not(target_os = "android"))]
    let ready = true;
    let copied = match body {
        Ok((_, _)) if !ready => Err(UploadError::Aborted),
        Ok((mut body, total)) => {`,
  )
  patch("            send_body(server, &tag, directory, &name, attempt, &stop, out.clone(), wake.clone(), reader, total).await",
    `            #[cfg(target_os = "android")]
            let sent = send_body(server, &tag, directory, &name, attempt, &stop, control.as_ref(), out.clone(), wake.clone(), reader, total).await;
            #[cfg(not(target_os = "android"))]
            let sent = send_body(server, &tag, directory, &name, attempt, &stop, out.clone(), wake.clone(), reader, total).await;
            sent`,
  )
  return src + androidReadTransfer
}


// Leave all existing HTTP authorization, request/response, and remote server paths intact.
// The optional owner is populated only after the embedded server acknowledges our reservation.
function uploadOwnershipClient(src: string) {
  function patch(before: string, after: string) {
    if (src.split(before).length !== 2) throw Error(`Review upload ownership: ${before}`)
    src = src.replace(before, after)
  }
  const call = "self.upload_inner(directory, name, body, size, sent)"
  if (src.split(call).length !== 4) throw Error("Review upload ownership call sites")
  src = src.replaceAll(call, "self.upload_inner(directory, name, body, size, sent, #[cfg(target_os = \"android\")] None)")
  patch("    // Outlined behind `BoxFuture`", `    #[cfg(target_os = "android")]
    pub async fn upload_tagged_owned(&self, tag: &str, directory: &str, name: &str, body: &mut (dyn Read + Send), size: u64, sent: &mut (dyn FnMut(u64) -> bool + Send), ownership: &mut Option<Box<dyn FnOnce() + Send>>) -> Result<String, UploadError> {
        let _ = tag;
        if ownership.is_some() { return Err(UploadError::failed("Upload ownership already set")); }
        self.upload_inner(directory, name, body, size, sent, Some(ownership)).await
    }

    $&`)
  patch("        sent: &'a mut (dyn FnMut(u64) -> bool + Send + 's),", `$&
        #[cfg(target_os = "android")] ownership: Option<&'a mut Option<Box<dyn FnOnce() + Send>>>,`)
  patch(
    'let target = format!("{}/uploads/{}/{name}", tmp.trim_end_matches(\'/\'), message_id());',
    `#[cfg(target_os = "android")]
            let embedded = self.is_local() && std::env::var("OPENCODE_SERVER_URL").as_deref() == Ok(self.base.as_str());
            #[cfg(target_os = "android")]
            let tmp = if embedded {
                std::env::var("HOME").ok().filter(|p| std::path::Path::new(p).is_absolute())
                    .ok_or_else(|| UploadError::failed("Missing private upload directory"))?
            } else { tmp.to_owned() };
            #[cfg(target_os = "android")]
            let name = document_name(name);
            #[cfg(target_os = "android")]
            let (upload_id, reservation) = if embedded && ownership.is_some() && size <= owned_upload::MAX_OWNED_BYTES {
                let id = message_id();
                match owned_upload::reserve(&tmp, &id, &name) {
                    Some(reservation) => (id, Some(reservation)),
                    // Never write into a directory that we failed to reserve. Retain the
                    // ordinary fresh-target HTTP behavior with no cleanup capability.
                    None => (message_id(), None),
                }
            } else { (message_id(), None) };
            #[cfg(not(target_os = "android"))]
            let upload_id = message_id();
            let target = format!("{}/uploads/{upload_id}/{name}", tmp.trim_end_matches('/'));`,
  )
  patch("let mut reader = Progress { body, sent: 0, report: sent, stopped: false };", `let mut reader = Progress {
                body, sent: 0, report: sent, stopped: false,
                #[cfg(target_os = "android")]
                fingerprint: reservation.as_ref().map(|_| owned_upload::Fingerprint::new()),
            };`)
  patch("    stopped: bool,\n}", `    stopped: bool,
    #[cfg(target_os = "android")]
    fingerprint: Option<owned_upload::Fingerprint>,
}`)
  patch("let n = self.body.read(buf)?;\n        self.sent", `let n = self.body.read(buf)?;
        #[cfg(target_os = "android")]
        if let Some(fingerprint) = &mut self.fingerprint { fingerprint.push(&buf[..n]); }
        self.sent`)
  patch("            Ok(written)\n        })", `            #[cfg(target_os = "android")]
            if written == target && let (Some(reservation), Some(slot), Some(fingerprint)) = (reservation, ownership, reader.fingerprint) {
                *slot = reservation.confirm(&written, size, fingerprint);
            }
            Ok(written)
        })`)
  return src + '\n#[cfg(target_os = "android")]\n' + names + ownedUpload
}

// A non-cloneable capability follows the result through the existing upload machine.
// Destruction means the acknowledged copy was not handed to a draft; successful reference
// handoff disarms it first. Failures with no exact ownership capability are never deleted.
const completedUpload = String.raw`
#[derive(Default)]
struct UploadOwnership(Option<Box<dyn FnOnce() + Send>>);

impl UploadOwnership {
    fn keep(&mut self) { self.0 = None; }
}

impl Drop for UploadOwnership {
    fn drop(&mut self) {
        if let Some(cleanup) = self.0.take() { cleanup(); }
    }
}

pub struct UploadedAttachment {
    attachment: PathAttachment,
    ownership: UploadOwnership,
}
`

function uploadOwnershipTransfer(src: string) {
  function patch(before: string, after: string) {
    if (src.split(before).length !== 2) throw Error(`Review attachment completion ownership: ${before}`)
    src = src.replace(before, after)
  }
  patch(
    "fn finish_upload(name: String, mime: String, copied: Result<String, UploadError>) -> Result<PathAttachment, Option<Failed>> {",
    "fn finish_upload(name: String, mime: String, copied: Result<String, UploadError>, ownership: UploadOwnership) -> Result<UploadedAttachment, Option<Failed>> {",
  )
  patch(
    "Ok(at) => Ok(PathAttachment { name, mime, path: at, mentions: Vec::new() }),",
    "Ok(at) => Ok(UploadedAttachment { attachment: PathAttachment { name, mime, path: at, mentions: Vec::new() }, ownership }),",
  )
  patch(
    "    body: &mut (dyn std::io::Read + Send),\n    total: u64,\n) -> Result<String, UploadError> {",
    "    body: &mut (dyn std::io::Read + Send),\n    total: u64,\n    ownership: &mut UploadOwnership,\n) -> Result<String, UploadError> {",
  )
  patch(
    "    let result = server.upload_tagged(tag, directory, name, body, total, &mut sent).await;",
    `    #[cfg(target_os = "android")]
    let result = server.upload_tagged_owned(tag, directory, name, body, total, &mut sent, &mut ownership.0).await;
    #[cfg(not(target_os = "android"))]
    let result = server.upload_tagged(tag, directory, name, body, total, &mut sent).await;`,
  )
  patch("    let mut final_mime = mime;", "    let mut ownership = UploadOwnership::default();\n$&")
  patch(
    "let sent = send_body(server, &tag, directory, &name, attempt, &stop, control.as_ref(), out.clone(), wake.clone(), reader, total).await;",
    "let sent = send_body(server, &tag, directory, &name, attempt, &stop, control.as_ref(), out.clone(), wake.clone(), reader, total, &mut ownership).await;",
  )
  patch(
    "let sent = send_body(server, &tag, directory, &name, attempt, &stop, out.clone(), wake.clone(), reader, total).await;",
    "let sent = send_body(server, &tag, directory, &name, attempt, &stop, out.clone(), wake.clone(), reader, total, &mut ownership).await;",
  )
  patch("finish_upload(name, final_mime, copied)", "finish_upload(name, final_mime, copied, ownership)")
  patch("mut done: Option<Result<PathAttachment, Option<Failed>>>", "mut done: Option<Result<UploadedAttachment, Option<Failed>>>")
  patch("if let (Some(run), Some(Ok(r))) = (run, done.take()) {", "if let (Some(run), Some(Ok(mut r))) = (run, done.take()) {")
  patch("host.on_attachment_replaced(&file, &r.path);", `// The replacement can create a persistent pill referencing the new path.
                        r.ownership.keep();
                        host.on_attachment_replaced(&file, &r.attachment.path);`)
  patch("host.land_upload(&run.server, run.draft.as_deref(), r);", `// The host may add or park the path. Once it receives the reference, retain
                    // it conservatively even when the host cannot report whether it landed.
                    r.ownership.keep();
                    host.land_upload(&run.server, run.draft.as_deref(), r.attachment);`)
  return src + completedUpload
}

export function mobileAttachments(adapt: Adapt) {
  adapt("features/composer-input/src/attachments/mod.rs", (src) => {
    const field = "pub(crate) pending_handles: PendingHandles,"
    const init = "pending_handles: PendingHandles::default(),"
    const done = "Done(Attempt, Result<PathAttachment, Option<Failed>>)"
    if ([field, init, done].some((hook) => src.split(hook).length !== 2)) throw Error("Review Android pending handle and completion state")
    return src.replace(field, `$&\n    #[cfg(target_os = "android")]\n    android_reads: handles::android_reads::Book,`)
      .replace(init, `$&\n            #[cfg(target_os = "android")]\n            android_reads: handles::android_reads::Book::default(),`)
      .replace(done, "Done(Attempt, Result<transfer::UploadedAttachment, Option<Failed>>)")
  })
  adapt("crates/opencode-kit/src/client/upload.rs", uploadOwnershipClient)

  adapt("features/composer-input/src/attachments/handles.rs", (src) => {
    const start = "let inline_ok = bytes.len() <= MAX_BYTES"
    if (src.split(start).length !== 2) throw Error("Review inline document reader")
    return handleLifecycle(src.replace(
      start,
      `#[cfg(target_os = "android")]
                            if bytes.is_empty() || bytes.len() > MAX_BYTES ||
                                handle.size().is_some_and(|n| n != 0 && n != bytes.len() as u64) {
                                let error = if bytes.len() > MAX_BYTES {
                                    opencode_i18n::t!("desktop.picker.error.sizeLimit", limit = MAX_BYTES >> 20).to_string()
                                } else { opencode_i18n::t!("rune.attach.failed").to_string() };
                                guard.settle_one(read_id, Copied::ReadFailed { read_id, name, error });
                                continue;
                            }
                            $&`,
    ))
  })

  adapt("features/composer-input/src/attachments/transfer.rs", (src) => {
    function patch(before: string, after: string) {
      if (src.split(before).length !== 2) throw Error(`Review mobile attachment reader: ${before}`)
      src = src.replace(before, after)
    }

    // SAF can report zero for an unknown size. Keep streaming positive sizes, but verify
    // EOF before releasing the last chunk so a low estimate cannot silently truncate a file.
    patch(
      "async fn resolve_handle_body(\n    handle: &rune::FileHandle,\n    name: &str,\n    has_known_mime: bool,\n    stop: &AtomicBool,",
      `async fn resolve_handle_body(
    handle: &rune::FileHandle,
    name: &str,
    has_known_mime: bool,
    #[cfg(target_os = "android")] stop: &Arc<AtomicBool>,
    #[cfg(not(target_os = "android"))] stop: &AtomicBool,
    #[cfg(target_os = "android")] control: Option<&AndroidReadControl>,`,
    )
    patch(
      "let known_size = handle.size();",
      `$&
    #[cfg(target_os = "android")]
    let known_size = known_size.filter(|&size| size != 0);
    #[cfg(target_os = "android")]
    let too_large = || UploadError::failed(opencode_i18n::t!("desktop.picker.error.sizeLimit", limit = MAX_BYTES >> 20));
    #[cfg(target_os = "android")]
    if known_size.is_some_and(|size| size > MAX_BYTES as u64) {
        return Err(too_large());
    }`,
    )
    patch(
      "let reader = handle.reader().map_err(|e| upload_io_error(name, e))?;",
      `$&
            #[cfg(target_os = "android")]
            if !android_read_gate(stop, control, true) { return Err(UploadError::Aborted); }
            #[cfg(target_os = "android")]
            let reader = Box::new(SizedDocument { reader, left: total as usize, stop: Arc::clone(stop), control: control.cloned() });`,
    )
    patch(
      "let bytes = handle.read().await.map_err(|e| upload_io_error(name, e))?;",
      `#[cfg(not(target_os = "android"))]
    $&
    #[cfg(target_os = "android")]
    let bytes = {
        use std::io::Read;
        let mut reader = handle.reader().map_err(|e| upload_io_error(name, e))?.take(MAX_BYTES as u64 + 1);
        if !android_read_gate(stop, control, true) { return Err(UploadError::Aborted); }
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 16 << 10];
        loop {
            if !android_read_gate(stop, control, false) { return Err(UploadError::Aborted); }
            let read = reader.read(&mut chunk);
            if !android_read_gate(stop, control, false) { return Err(UploadError::Aborted); }
            let n = match read {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(upload_io_error(name, e)),
            };
            if bytes.len() + n > MAX_BYTES { return Err(too_large()); }
            if !android_read_gate(stop, control, true) { return Err(UploadError::Aborted); }
            bytes.extend_from_slice(&chunk[..n]);
        }
        bytes
    };`,
    )
    return (
      uploadOwnershipTransfer(transferLifecycle(src)) +
      `
#[cfg(target_os = "android")]
struct SizedDocument {
    reader: Box<dyn std::io::Read + Send>,
    left: usize,
    stop: Arc<AtomicBool>,
    control: Option<AndroidReadControl>,
}

#[cfg(target_os = "android")]
impl std::io::Read for SizedDocument {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let len = self.left.min(buf.len());
        if len == 0 { return Ok(0); }
        let mut read = |out: &mut [u8]| loop {
            // Progress checks the stop flag even on EOF and reports UploadError::Aborted.
            if !android_read_gate(&self.stop, self.control.as_ref(), false) { return Ok(0); }
            match self.reader.read(out) {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                result => return result,
            }
        };
        let n = read(&mut buf[..len])?;
        if !android_read_gate(&self.stop, self.control.as_ref(), false) { return Ok(0); }
        // Refresh only for real bytes, then still check after the potentially blocking EOF probe.
        if n != 0 && !android_read_gate(&self.stop, self.control.as_ref(), true) { return Ok(0); }
        let changed = n == 0 || (n == self.left && read(&mut [0])? != 0);
        if !android_read_gate(&self.stop, self.control.as_ref(), false) { return Ok(0); }
        if changed { return Err(std::io::Error::other("Document size changed during upload")); }
        self.left -= n;
        Ok(n)
    }
}
`
    )
  })
}
