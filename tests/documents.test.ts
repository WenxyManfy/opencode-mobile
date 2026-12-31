import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { documents } from "../scripts/documents"

const base = join(import.meta.dir, "..", "upstream/opencode/packages/desktop")
const importPath = "features/projects/src/import.rs"
const source = (path: string) => readFileSync(join(base, path), "utf8")

function adapt(path: string, input = source(path)) {
  const results: string[] = []
  documents((file, change) => {
    if (path === file) results.push(change(input))
  })
  expect(results).toHaveLength(1)
  return results[0]!
}

test("2.7 session import carries Android JSON or native PathBuf consistently through the picker and upload", () => {
  const generated = adapt(importPath)
  expect(generated).toContain(`#[cfg(not(target_os = "android"))]
use std::path::PathBuf as ImportFile;
#[cfg(target_os = "android")]
type ImportFile = serde_json::Value;`)
  expect(generated).toContain("Picked { attempt: Attempt, file: Option<ImportFile> }")
  expect(generated).toContain("Upload { attempt: Attempt, target: Target, file: ImportFile }")
  expect(generated).toContain("upload_session(host, attempt, target, file, token, tx);")
  expect(generated).toContain("path: ImportFile,")
  expect(generated).toContain(`#[cfg(target_os = "android")]
    let parsed: Result<Value, String> = Ok(path);
    #[cfg(not(target_os = "android"))]
    let parsed = std::fs::read_to_string(path)`)
  expect(generated.match(/\bImportFile\b/g)).toHaveLength(5)
  expect(generated).not.toContain("use std::path::Path;")
  expect(generated).not.toContain("path: &Path,")
  expect(generated).toContain("Ok(Value::Object(map)) => map,")
  expect(generated).toContain('payload.insert("location".into(), json!({ "directory": target.directory }));')
  expect(generated).toContain("!target_server_listed(host, &target.server) || is_unauthorized")
})

test("session import preparation rejects missing or duplicate anchors before compiling Rust", () => {
  const original = source(importPath)
  for (const before of [
    `#[cfg(not(target_arch = "wasm32"))]
use std::path::Path;
use std::path::PathBuf;`,
    "file: Option<PathBuf>",
    "file: PathBuf",
    "target, &file, token",
    "path: &Path,",
    "    let parsed = std::fs::read_to_string(path)",
  ]) {
    expect(original.split(before)).toHaveLength(2)
    expect(() => adapt(importPath, original.replace(before, "__changed__"))).toThrow("Review Desktop JSON import adapter")
    expect(() => adapt(importPath, original + "\n" + before)).toThrow("Review Desktop JSON import adapter")
  }
})

test("Android session picker keeps bounded SAF JSON parsing and the native file chooser separate", () => {
  const host = adapt("features/projects/src/host.rs")
  expect(host).toContain("Result<Option<serde_json::Value>, String>")
  expect(host).toContain("Result<Option<PathBuf>, String>")
  const picker = adapt("apps/desktop/src/workspace/projects.rs")
  expect(picker).toContain('#[cfg(target_os = "android")]\n    tx.pick_file')
  expect(picker).toContain("const LIMIT: u64 = 32 * 1024 * 1024;")
  expect(picker).toContain("r.take(LIMIT + 1).read_to_end(&mut bytes)")
  expect(picker).toContain("if n as u64 > LIMIT")
  expect(picker).toContain("serde_json::from_slice(&bytes).map(Some)")
  expect(picker).toContain('#[cfg(not(target_os = "android"))]\n    tx.open_file')
})

test("Android ZIP completion uses the pinned Desktop toast host when the picker is no longer current", () => {
  const bridge = readFileSync(join(import.meta.dir, "..", "android/phone/import.rs"), "utf8")
  const toast = source("apps/desktop/src/shell/chrome/status_toast.rs")
  const api = source("crates/opencode-ui/src/toast/state.rs")
  expect(toast).toMatch(/pub use opencode_ui::toast::\{[^}]*\bsay\b/)
  expect(toast).toContain("impl ToastHost for App {")
  expect(api).toContain("pub fn say<S: ToastHost>(s: &mut S, title: impl Into<String>, description: impl Into<String>)")
  expect(bridge).not.toContain("ProjectsHost::toast_say")
  expect(bridge).toContain(".is_some_and(|o| o.end_zip(token, error));")
  expect(bridge).toContain("Ok(Some(path)) if current => {")
  expect(bridge).toContain("remote_picker::navigate(s, path.to_string_lossy().into_owned(), tx)")
  expect(bridge).toContain('Ok(Some(path)) => crate::status_toast::say(s, "ZIP", path.to_string_lossy().into_owned()),')
  expect(bridge).toContain("Ok(None) => {}")
  expect(bridge).toContain("Err(_) if current => {}")
  expect(bridge).toContain('Err(error) => crate::status_toast::say(s, "ZIP", message(&error)),')
})
