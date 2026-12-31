import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { mobileAttachments } from "../scripts/mobile-attachments"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

function fragment(src: string, start: string, end?: string) {
  const from = src.indexOf(start)
  const to = end ? src.indexOf(end, from) : src.length
  if (from < 0 || to < 0) throw Error(`Review Android attachment fixture: ${start} ... ${end}`)
  // Enable the Android branches (including function parameters) on the host Rust target.
  return src.slice(from, to).replaceAll('target_os = "android"', "all()")
}

test("Android document uploads enforce size limits, cancellation and server-specific paths", async () => {
  const desktop = (file: string) => readFileSync(join("upstream/opencode/packages/desktop", file), "utf8")
  const files = new Map<string, string>()
  mobileAttachments((file, change) => files.set(file, change(desktop(file))))
  const source = files.get("features/composer-input/src/attachments/transfer.rs")!
  const handles = files.get("features/composer-input/src/attachments/handles.rs")!
  const readsAt = handles.lastIndexOf('#[cfg(target_os = "android")]\npub(super) mod android_reads {')
  expect(readsAt).toBeGreaterThan(-1)
  const reads = handles.slice(readsAt).replace('#[cfg(target_os = "android")]\n', "")
  const upload = files.get("crates/opencode-kit/src/client/upload.rs")!
  const limit = fragment(desktop("crates/session-view/src/composer/attachments.rs"), "pub const MAX_BYTES:", ";")
  const reader = fragment(source, "struct SizedDocument {")
  const resolve = fragment(
    source,
    "fn upload_io_error(",
    '#[cfg_attr(target_arch = "wasm32", inline(never))]\nfn finish_upload(',
  )
  const errors = fragment(upload, "#[derive(Clone, Debug, PartialEq, Eq)]", "impl Server {")
  const names = fragment(upload, "fn document_name(name:", '#[cfg(target_os = "android")]\nmod owned_upload {')
  const target = fragment(upload, '#[cfg(target_os = "android")]\n            let embedded', "let path = format!(").replaceAll(
    "std::env::var(",
    "env(",
  )
  const dir = mkdtempSync(join(scratch, "ocm-doc-reader-"))
  try {
    await Bun.write(
      join(dir, "document.rs"),
      `
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};
pub mod machine { pub type Attempt = u64; }
mod handles { ${reads} }
use handles::android_reads::{Control as AndroidReadControl, gate as android_read_gate, DEADLINE};
${limit};
${errors}
${reader}
${names}
${resolve}

mod opencode_i18n {
    macro_rules! t { ($key:literal, limit = $limit:expr) => { $key }; }
    pub(crate) use t;
}
fn mime_for(_: &Path, _: &[u8]) -> &'static str { unreachable!() }

extern crate self as rune;
#[derive(Clone)]
struct FileHandle {
    reported: Option<u64>,
    actual: usize,
    offset: usize,
    cancel: Option<Arc<AtomicBool>>,
    open_delay: Option<(Arc<AtomicBool>, Duration)>,
}
impl FileHandle {
    fn size(&self) -> Option<u64> { self.reported }
    fn reader(&self) -> std::io::Result<Box<dyn Read + Send>> {
        if let Some((started, delay)) = &self.open_delay {
            started.store(true, Ordering::Release);
            std::thread::sleep(*delay);
        }
        Ok(Box::new(self.clone()))
    }
    async fn read_range(&self, _: usize, _: usize) -> std::io::Result<Vec<u8>> { unreachable!() }
}
impl Read for FileHandle {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        assert!(buf.len() <= 16 << 10);
        assert!(self.offset + buf.len() <= MAX_BYTES + 1);
        if self.offset > 0 && let Some(stop) = &self.cancel {
            assert!(!stop.swap(true, Ordering::Relaxed));
            return Err(std::io::Error::other("provider closed during cancellation"));
        }
        let n = buf.len().min(4096).min(self.actual - self.offset);
        buf[..n].fill((self.offset / 4096) as u8);
        self.offset += n;
        Ok(n)
    }
}
fn resolve(reported: Option<u64>, actual: usize, cancel: bool) -> Result<ResolvedHandle, UploadError> {
    let stop = Arc::new(AtomicBool::new(false));
    let handle = FileHandle { reported, actual, offset: 0, cancel: cancel.then(|| stop.clone()), open_delay: None };
    let future = resolve_handle_body(&handle, "file.txt", true, &stop, None);
    let Poll::Ready(result) = std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop()))
        else { panic!("unexpected async read") };
    result
}

const EMBEDDED: &str = "http://127.0.0.1:4096";
struct Server { local: bool, base: String }
fn message_id() -> &'static str { "id" }
mod owned_upload { pub const MAX_OWNED_BYTES:u64=20<<20; pub fn reserve(_: &str, _: &str, _: &str) -> Option<()> { unreachable!("no owner requested") } }
impl Server {
    fn is_local(&self) -> bool { self.local }
    fn target(&self, home: &str, tmp: &str, name: &str) -> Result<String, UploadError> {
        let env = |key: &str| match key {
            "OPENCODE_SERVER_URL" => Ok(EMBEDDED.to_owned()),
            "HOME" => Ok(home.to_owned()),
            _ => Err(()),
        };
        let ownership: Option<()> = None;
        let size=0u64;
        ${target}
        Ok(target)
    }
}

fn main() {
    const LIMIT: usize = 20 << 20;
    let doc = |actual: usize, reported: usize| SizedDocument {
        reader: Box::new(std::io::repeat(42).take(actual as u64)),
        left: reported,
        stop: Arc::new(AtomicBool::new(false)),
        control: None,
    };
    let copy = |mut doc: SizedDocument| std::io::copy(&mut doc, &mut std::io::sink());
    assert_eq!(copy(doc(LIMIT, LIMIT)).unwrap(), LIMIT as u64);
    assert!(copy(doc(LIMIT + 1, LIMIT)).is_err());
    assert!(copy(doc(512, 1024)).is_err());
    let mut cancelled = doc(LIMIT, LIMIT);
    assert_eq!(cancelled.read(&mut [0; 8]).unwrap(), 8);
    cancelled.stop.store(true, Ordering::Relaxed);
    assert_eq!(copy(cancelled).unwrap(), 0);

    assert!(matches!(resolve(Some(1), 1, false).unwrap().body, UploadBody::Reader(_)));
    for reported in [Some(0), None] {
        let resolved = resolve(reported, 8193, false).unwrap();
        assert_eq!(resolved.total, 8193);
        assert!(resolved.announce_total);
        let UploadBody::Owned(bytes) = resolved.body else { panic!("expected buffered upload") };
        assert_eq!(bytes.into_inner(), [vec![0u8; 4096], vec![1; 4096], vec![2]].concat());
        assert_eq!(resolve(reported, LIMIT, false).unwrap().total, LIMIT as u64);
        assert_eq!(resolve(reported, LIMIT + 1, false).err(),
            Some(UploadError::failed("desktop.picker.error.sizeLimit")));
        assert_eq!(resolve(reported, 8193, true).err(), Some(UploadError::Aborted));
    }

    // The real Android resolver returns after the idle deadline with no UI timer.
    // The provider did start and the only stop signal is the worker-side gate.
    let entered = Arc::new(AtomicBool::new(false));
    let control = AndroidReadControl::new(Instant::now() - DEADLINE + Duration::from_millis(150));
    let flag = control.flag();
    let handle = FileHandle { reported: None, actual: 1, offset: 0, cancel: None,
        open_delay: Some((entered.clone(), Duration::from_millis(350))) };
    let future = resolve_handle_body(&handle, "late.txt", true, &flag, Some(&control));
    let Poll::Ready(late) = std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop()))
        else { panic!("unexpected async provider read") };
    assert!(entered.load(Ordering::Acquire));
    assert!(matches!(late, Err(UploadError::Aborted)));
    assert!(flag.load(Ordering::Acquire));

    let home = if cfg!(windows) { "C:/private" } else { "/private" };
    let target = |local, base: &str, home: &str| {
        Server { local, base: base.to_owned() }.target(home, "/server/tmp/", "отчёт?.txt")
    };
    assert_eq!(target(true, EMBEDDED, home).unwrap(), format!("{home}/uploads/id/file.txt"));
    assert!(target(true, EMBEDDED, "relative").is_err());
    for (local, base) in [(false, "https://remote.invalid"), (true, "http://127.0.0.1:4097"), (false, EMBEDDED)] {
        assert_eq!(target(local, base, home).unwrap(), "/server/tmp/uploads/id/file.txt");
    }

    assert_eq!(document_name("Мой файл.txt"), "Мой файл.txt");
    assert_eq!(document_name("отчёт?.txt"), "file.txt");
    assert_eq!(document_name("Aux.pdf"), "file.pdf");
    let boundary = format!("{}.jpg", "я".repeat(118));
    assert_eq!(boundary.len(), 240);
    assert_eq!(document_name(&boundary), boundary);
    assert_eq!(document_name(&format!("a{boundary}")), "file.jpg");
    assert_eq!(document_name(&format!("{}.jpg", "я".repeat(126))), "file.jpg");
    assert_eq!(document_name(".."), "file");
}`,
    )
    const exe = join(dir, process.platform === "win32" ? "document.exe" : "document")
    run(["rustc", `+${versions.rust}`, "--edition=2024", "document.rs", "-o", exe], dir)
    expect(run([exe], dir)).toBe("")
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)
