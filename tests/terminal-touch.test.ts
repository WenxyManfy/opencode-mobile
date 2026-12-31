import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { run, scratch } from "../scripts/tools"
import { touchFixes } from "../scripts/touch-fixes"
import versions from "../versions.json"

function rust(src: string, name: string, stop?: string) {
  const fn = src.match(new RegExp(`^.*\\bfn ${name}\\b[^]*?^}`, "m"))?.[0]
  if (!fn || (stop && !fn.includes(stop))) throw Error(`Review Android terminal fixture: ${name}`)
  return stop ? fn.slice(0, fn.indexOf(stop)) : fn
}

test("narrow touch keys follow the active workspace and tab without side-pane focus", async () => {
  const dir = "features/terminal-surface/src"
  const read = (path: string) => readFileSync(join("upstream/opencode/packages/desktop", path), "utf8")
  const files = new Map<string, string>()
  touchFixes((path, change) => files.set(path, change(read(path))))
  const keys = files.get(`${dir}/touch_keys.rs`)!
  const side = files.get(`${dir}/side_ops.rs`) ?? read(`${dir}/side_ops.rs`)
  const tmp = mkdtempSync(join(scratch, "ocm-terminal-touch-"))
  try {
    // Run the Android press and lookup through session.send_key; omit echo, speech and blink updates.
    await Bun.write(
      join(tmp, "touch.rs"),
      `
use std::{cell::Cell, collections::HashMap};
mod opencode_ui { pub mod style { pub fn touch_controls() -> bool { true } } }
struct Pane { workspaces: HashMap<String, Workspace>, ctrl_latch: Latch }
struct Workspace { active: Option<String>, tabs: Vec<TerminalTab> }
struct TerminalTab { id: String, session: Session, retained: Retained }
struct Retained { wide_touch_bar: Cell<bool> }
trait TerminalSurfaceHost {
    fn terminal_untracked(&self) -> &Pane;
    fn narrow_terminal_active(&self) -> bool { true }
    fn allows_terminal_input(&self) -> bool { true }
    fn side_tab_visible(&self, _: &str) -> bool { false }
}
impl TerminalSurfaceHost for Pane { fn terminal_untracked(&self) -> &Pane { self } }
mod ops {
    use super::*;
    pub fn active_terminal_workspace_key(_: &dyn TerminalSurfaceHost) -> Option<String> { Some("current".into()) }
    ${rust(read(`${dir}/ops.rs`), "terminal_tab_untracked")}
}
mod side_ops {
    use super::*;
    pub fn terminal_focus(_: &dyn TerminalSurfaceHost) -> Option<(String, String)> { None }
    ${rust(side, "ws_active_matches")}
}
fn panel_key(id: &str) -> String { id.into() }
fn wide_ime(_: &dyn TerminalSurfaceHost) -> bool { false }
fn reset_ctrl_latch(_: &mut dyn TerminalSurfaceHost) {}
struct Latch;
impl Latch { fn is_active(&self) -> bool { false } }
struct Tx;
impl Tx { fn instant(&mut self) {} }
struct TouchKey;
struct KeyInput { text: Option<String> }
impl TouchKey { fn to_key_input(self, _: bool) -> KeyInput { KeyInput { text: None } } }
mod input { pub fn reset_view(_: &super::Session) {} }
struct Session(String);
impl Session {
    fn interact(&self) {}
    fn send_key(&self, _: KeyInput) { print!("{} ", self.0); }
}
${rust(keys, "is_bar_active")}
${rust(keys, "active_for")}
${rust(keys, "send_key_core", "if let Some(txt)")}
    None
}
${rust(keys, "press_key", "host.speech_terminal_key")}
}
fn main() {
    let workspaces = ["current", "other"].map(|wk| {
        let tabs = ["one", "two"].map(|id| TerminalTab {
            id: id.into(), session: Session(format!("{wk}:{id}")), retained: Retained { wide_touch_bar: Cell::new(false) },
        });
        (wk.into(), Workspace { active: Some("two".into()), tabs: tabs.into() })
    });
    let mut pane = Pane { workspaces: workspaces.into(), ctrl_latch: Latch };
    pane.workspaces.get_mut("current").unwrap().active = None;
    assert!(is_bar_active(&pane));
    press_key(&mut pane, "current", "one", TouchKey, &mut Tx); // first tab fallback
    pane.workspaces.get_mut("current").unwrap().active = Some("two".into());
    press_key(&mut pane, "current", "one", TouchKey, &mut Tx); // still open, no longer selected
    press_key(&mut pane, "other", "two", TouchKey, &mut Tx); // same id, different workspace
    press_key(&mut pane, "current", "two", TouchKey, &mut Tx);
}`,
    )
    const exe = join(tmp, process.platform === "win32" ? "touch.exe" : "touch")
    run(["rustc", `+${versions.rust}`, "--edition=2024", "touch.rs", "-o", exe], tmp)
    expect(run([exe], tmp)).toBe("current:one current:two")
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)
