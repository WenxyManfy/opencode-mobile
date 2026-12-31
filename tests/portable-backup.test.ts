import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { documents } from "../scripts/documents"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

const base = join(import.meta.dir, "..", "upstream/opencode/packages/desktop")
const exportPath = "features/session-menu/src/export.rs"
const pickerPath = "apps/desktop/src/workspace/projects.rs"
const save = `#[cfg(not(target_arch = "wasm32"))]
fn save(host: &mut dyn SessionMenuHost, tx: &mut Tx, target: ExportTarget, name: String, text: String, format: ExportFormat) {`
const source = (path: string) => readFileSync(join(base, path), "utf8")
function adapt(path: string, input = source(path)) {
  const results: string[] = []
  documents((file, change) => { if (path === file) results.push(change(input)) })
  expect(results).toHaveLength(1)
  return results[0]!
}

test("Android restore and portable JSON export have the same inclusive byte limit before Save", () => {
  const picker = adapt(pickerPath)
  const exported = adapt(exportPath)
  const limit = picker.match(/const LIMIT: u64 = ([^;]+);/)?.[1]
  expect(limit).toBe("32 * 1024 * 1024")
  expect(picker).toContain("r.take(LIMIT + 1).read_to_end(&mut bytes)")
  expect(picker).toContain("if n as u64 > LIMIT")
  expect(picker).toContain("serde_json::from_slice(&bytes).map(Some)")
  const guard = `#[cfg(target_os = "android")]\n    if format == ExportFormat::Json && text.len() > ${limit} {`
  expect(exported.split(guard)).toHaveLength(2)
  expect(exported.indexOf(guard)).toBeGreaterThan(exported.indexOf(save))
  expect(exported.indexOf(guard)).toBeLessThan(exported.indexOf("let opts = rune::FileDialogOptions"))
  expect(exported.indexOf("return failed(host, &target, reason.to_owned());")).toBeLessThan(exported.indexOf("host.save_file("))
  expect(exported).toContain("Ok(None) => {\n                h.menus_mut().exports.step(&target, Event::Finished);")
  expect(exported).toContain("let result = path.write_bytes(text.as_bytes());")
  expect(exported).toContain('#[cfg(not(target_os = "android"))]\n                    let result = std::fs::write(&path, text);')
})

test("portable backup preparation rejects missing or duplicate import/export anchors", () => {
  for (const [path, anchors] of [
    [exportPath, [save, "let saved_name = path", "let result = std::fs::write(&path, text);",
      'Err(e) => failed(h, &job, format!("{}: {e}", path.display())),']],
    [pickerPath, ["    fn before_open_project_dialog(&mut self) -> bool {",
      "    tx.open_file(options, move |s: &mut App, result, tx| {"]],
  ] as const) {
    const original = source(path)
    for (const anchor of anchors) {
      expect(original.split(anchor)).toHaveLength(2)
      expect(() => adapt(path, original.replace(anchor, "__missing__"))).toThrow("Review Desktop portable JSON")
      expect(() => adapt(path, original + "\n" + anchor)).toThrow("Review Desktop portable JSON")
    }
  }
})

test("actual generated Save flow: UTF-8 limit, cancellation, Markdown and desktop behavior", async () => {
  const exported = adapt(exportPath)
  const from = exported.indexOf("fn failed(")
  const end = exported.indexOf('\n#[cfg(target_arch = "wasm32")]\nfn save(', from)
  expect(from).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(from)
  // Compile the actual failed/saved/native save functions. Only the target cfg
  // is substituted; the fake SAF chooser never opens real files.
  const native = exported.slice(from, end).replaceAll('target_os = "android"', "mobile_fixture")
  const temp = realpathSync(scratch)
  for (let parent = temp; ; parent = dirname(parent)) {
    if (existsSync(join(parent, ".git"))) throw Error("Use a scratch root outside checkouts")
    if (dirname(parent) === parent) break
  }
  const dir = mkdtempSync(join(temp, "ocm-portable-backup-"))
  try {
    expect(realpathSync(dir)).toBe(dir)
    expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    await Bun.write(join(dir, "backup.rs"), `
use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};
type ExportTarget = (String, String);
#[derive(Clone, Copy, PartialEq, Eq)]
enum ExportFormat { Json, Markdown }
impl ExportFormat {
    fn filter_name(self) -> &'static str { match self { Self::Json => "JSON", Self::Markdown => "Markdown" } }
    fn ext(self) -> &'static str { match self { Self::Json => "json", Self::Markdown => "md" } }
}
macro_rules! t {
    ($key:literal) => { $key };
    ($key:literal, filename = $name:expr) => { format!("{}: {}", $key, $name) };
}
static RUSSIAN: AtomicBool = AtomicBool::new(false);
mod opencode_i18n {
    pub struct Locale;
    impl Locale { pub fn id(&self) -> &'static str { if super::RUSSIAN.load(super::Ordering::Relaxed) { "ru" } else { "en" } } }
    pub fn locale() -> Locale { Locale }
}
#[derive(Default)]
struct State { pending: bool, picks: usize, writes: usize, bytes: usize, error: String, success: bool }
type Shared = Arc<Mutex<State>>;
struct Tx;
enum Event { Finished }
struct Exports(Shared);
impl Exports {
    fn step(&mut self, _: &ExportTarget, _: Event) -> bool {
        std::mem::take(&mut self.0.lock().unwrap().pending)
    }
}
struct Menus { exports: Exports }
mod rune {
    #[derive(Default)]
    pub struct FileDialogOptions { pub title: String, pub file_name: Option<String> }
    impl FileDialogOptions { pub fn filter(self, _: &str, _: &[&str]) -> Self { self } }
    pub struct FileHandle(pub super::Shared);
    impl FileHandle {
        pub fn name(&self) -> &'static str { "fixture.json" }
        pub fn write_bytes(&self, bytes: &[u8]) -> Result<(), String> {
            let mut state = self.0.lock().unwrap();
            state.writes += 1; state.bytes = bytes.len(); Ok(())
        }
    }
    pub mod task {
        pub fn spawn(_: &str, task: impl FnOnce() + Send + 'static) -> Result<(), String> { task(); Ok(()) }
    }
}
#[cfg(mobile_fixture)]
type Picked = rune::FileHandle;
#[cfg(not(mobile_fixture))]
type Picked = std::path::PathBuf;
type SaveDone = Box<dyn FnOnce(&mut dyn SessionMenuHost, Result<Option<Picked>, String>, &mut Tx) + Send>;
type Completion = Box<dyn FnOnce(&mut dyn SessionMenuHost, &mut Tx) + Send>;
type Deliver = Box<dyn FnOnce(Completion) + Send>;
trait SessionMenuHost {
    fn menus_mut(&mut self) -> &mut Menus;
    fn toast_fail(&mut self, _: &str, reason: &str);
    fn toast_succeed(&mut self, _: &str, _: &str);
    fn deliverer(&self) -> Option<Deliver>;
    fn save_file(&mut self, _: rune::FileDialogOptions, tx: &mut Tx, done: SaveDone);
}
struct Host { state: Shared, menus: Menus, cancel: bool }
impl Host {
    fn new(state: Shared, cancel: bool) -> Self {
        Self { menus: Menus { exports: Exports(state.clone()) }, state, cancel }
    }
}
impl SessionMenuHost for Host {
    fn menus_mut(&mut self) -> &mut Menus { &mut self.menus }
    fn toast_fail(&mut self, _: &str, reason: &str) { self.state.lock().unwrap().error = reason.into(); }
    fn toast_succeed(&mut self, _: &str, _: &str) { self.state.lock().unwrap().success = true; }
    fn deliverer(&self) -> Option<Deliver> {
        let state = self.state.clone();
        Some(Box::new(move |done| done(&mut Host::new(state, false), &mut Tx)))
    }
    fn save_file(&mut self, _: rune::FileDialogOptions, tx: &mut Tx, done: SaveDone) {
        self.state.lock().unwrap().picks += 1;
        if self.cancel { return done(self, Ok(None), tx); }
        #[cfg(mobile_fixture)]
        { let file = rune::FileHandle(self.state.clone()); done(self, Ok(Some(file)), tx); }
        #[cfg(not(mobile_fixture))]
        unreachable!("desktop fixture always cancels before any filesystem write");
    }
}
${native}
fn attempt(text: String, format: ExportFormat, cancel: bool, russian: bool) -> Shared {
    RUSSIAN.store(russian, Ordering::Relaxed);
    let state = Arc::new(Mutex::new(State { pending: true, ..Default::default() }));
    let mut host = Host::new(state.clone(), cancel);
    save(&mut host, &mut Tx, ("fixture".into(), "session".into()), "fixture".into(), text, format);
    assert!(!state.lock().unwrap().pending, "export lock released");
    state
}
fn blocked(text: String, russian: bool) {
    let state = attempt(text, ExportFormat::Json, false, russian);
    let s = state.lock().unwrap();
    assert_eq!((s.picks, s.writes, s.bytes, s.success), (0, 0, 0, false));
    assert!(s.error.contains(if russian { "32 МиБ" } else { "32 MiB" }));
    assert!(s.error.contains(if russian { "Файл не создан" } else { "No file was created" }));
}
fn saved_ok(text: String, format: ExportFormat) {
    let bytes = text.len();
    let state = attempt(text, format, false, false);
    let s = state.lock().unwrap();
    assert_eq!((s.picks, s.writes, s.bytes, s.success), (1, 1, bytes, true));
    assert!(s.error.is_empty());
}
fn cancelled(text: String, format: ExportFormat) {
    let s = attempt(text, format, true, false);
    let s = s.lock().unwrap();
    assert_eq!((s.picks, s.writes, s.success), (1, 0, false));
    assert!(s.error.is_empty());
}
fn main() {
    const LIMIT: usize = 32 * 1024 * 1024;
    #[cfg(mobile_fixture)] {
        cancelled(String::new(), ExportFormat::Json); // size-only guard, parser still rejects empty JSON
        saved_ok("a".repeat(LIMIT), ExportFormat::Json);
        blocked("a".repeat(LIMIT + 1), false);
        saved_ok("я".repeat(LIMIT / 2), ExportFormat::Json);
        blocked("я".repeat(LIMIT / 2) + "a", true); // characters fit, UTF-8 bytes do not
        saved_ok("x".repeat(LIMIT + 1), ExportFormat::Markdown);
        cancelled("{}".into(), ExportFormat::Json);
    }
    #[cfg(not(mobile_fixture))] {
        cancelled("a".repeat(LIMIT + 1), ExportFormat::Json);
        cancelled("x".repeat(LIMIT + 1), ExportFormat::Markdown);
    }
    println!("backup fixture passed");
}
`)
    for (const mobile of [true, false]) {
      const exe = join(dir, process.platform === "win32" ? "backup.exe" : "backup")
      run(["rustc", `+${versions.rust}`, "--edition=2024", ...(mobile ? ["--cfg", "mobile_fixture"] : []),
        "backup.rs", "-o", exe], dir)
      expect(run([exe], dir)).toBe("backup fixture passed")
    }
  } finally {
    if (realpathSync(dir) !== dir || dirname(dir) !== temp || lstatSync(dir).isSymbolicLink())
      throw Error("Unexpected backup fixture scratch identity")
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)
