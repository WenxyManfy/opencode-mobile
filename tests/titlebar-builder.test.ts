import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { phoneLayout } from "../scripts/phone-layout"
import { root } from "../scripts/native"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

test("Android narrow titlebar extends the pinned immutable builder without losing the app menu", async () => {
  const path = "apps/desktop/src/shell/view/titlebar.rs"
  const original = readFileSync(join(root, "upstream/opencode/packages/desktop", path), "utf8")
  let generated = ""
  phoneLayout((file, change) => {
    if (file === path) generated = change(original)
  })
  const unique = (source: string, pattern: RegExp) => {
    const matches = Array.from(source.matchAll(pattern))
    expect(matches).toHaveLength(1)
    return matches[0][0]
  }
  const menu = unique(generated, /^\s*let bar = bar\.leading\(crate::app_menu::button\(s, p\)\.motion\(GLIDE\)\);$/gm)
  const narrow = generated.slice(generated.indexOf("if chrome.narrow {"), generated.indexOf("if !top {"))
  const controls = unique(narrow, /^\s*(?:let )?bar = bar\.leading\(nav\)\.trailing\(new_button\(p\)\.size\(32\.0, 30\.0\)\);$/gm)
  const build = unique(narrow, /^\s*let mut built = bar\.trailing_padding\(6\.0\)\.tabs\(trigger\);$/gm)
  const items = unique(narrow, /if let Some\(items\) = items \{\n\s+built = built\.trailing\(items\);\n\s+\}/g)
  expect(generated).toContain('#[cfg(not(any(target_os = "macos", target_arch = "wasm32")))]\n    let bar = bar.leading(crate::app_menu::button(s, p).motion(GLIDE));')

  // Compile the actual ownership-sensitive generated statements with the real pinned builder
  // methods. Only the UI elements and unrelated construction/rendering are stand-ins.
  const rune = readFileSync(join(root, "upstream/rune/crates/rune-kit-core/src/shell/titlebar.rs"), "utf8")
  const methods = ["leading", "trailing", "trailing_padding", "tabs"].map((name) =>
    unique(rune, new RegExp("pub fn " + name + "\\(mut self, [^\\n]+\\) -> Self \\{[^}]+\\}", "g")))
  const dir = mkdtempSync(join(scratch, "ocm-titlebar-builder-"))
  try {
    const harness = join(dir, "titlebar.rs")
    const binary = join(dir, process.platform === "win32" ? "titlebar.exe" : "titlebar")
    await Bun.write(harness, [
      "#[derive(Debug,PartialEq,Eq)] struct El(&'static str); impl El { fn motion(self, _: ()) -> Self { self } fn size(self, _: f32, _: f32) -> Self { self } }",
      "#[derive(Default)] struct WindowTitlebar { leading: Vec<El>, trailing: Vec<El>, trailing_pad: f32, tabs: Option<El>, center: Option<El>, title: Option<String> }",
      "impl WindowTitlebar {", ...methods, "}",
      "const GLIDE: () = (); mod app_menu { use super::El; pub fn button(_: (), _: ()) -> El { El(\"menu\") } }",
      "fn new_button(_: ()) -> El { El(\"new\") }",
      "fn header(narrow: bool) -> WindowTitlebar { let s = (); let p = (); let bar = WindowTitlebar::default();",
      menu,
      "if narrow { let nav = El(\"nav\"); let trigger = El(\"tabs\"); let items = Some(El(\"plugin\"));",
      controls, build, items, "return built; } bar }",
      "fn main() { let normal = header(false); assert_eq!(normal.leading, vec![El(\"menu\")]); assert!(normal.trailing.is_empty());",
      "let narrow = header(true); assert_eq!(narrow.leading, vec![El(\"menu\"), El(\"nav\")]); assert_eq!(narrow.trailing, vec![El(\"new\"), El(\"plugin\")]); assert_eq!(narrow.tabs, Some(El(\"tabs\"))); assert_eq!(narrow.trailing_pad, 6.0); }",
    ].join("\n"))
    run(["rustc", "+" + versions.rust, "--edition=2024", harness, "-o", binary])
    expect(run([binary])).toBe("")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
