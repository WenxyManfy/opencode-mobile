import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { root } from "../scripts/native"
import { phoneLayout } from "../scripts/phone-layout"
import { chatFindApp, chatFindHost, chatFindMenu } from "../scripts/chat-find"
import versions from "../versions.json"

const base = join(root, "upstream/opencode/packages/desktop")
const source = (path: string) => readFileSync(join(base, path), "utf8").replaceAll("\r\n", "\n")
const hostPath = "features/narrow/src/host.rs"
const appPath = "apps/desktop/src/shell/narrow.rs"
const menuPath = "features/narrow/src/session.rs"
const paths = [hostPath, appPath, menuPath]
const generated = new Map<string, string>()
phoneLayout((path, change) => {
  if (paths.includes(path)) generated.set(path, change(source(path)))
})
const host = generated.get(hostPath)!
const app = generated.get(appPath)!
const menu = generated.get(menuPath)!

test("scoped Find row composes with the pinned More menu and existing localized controls", () => {
  expect(host).toContain("pub struct ChatFindScope")
  expect(host).toContain("fn chat_find_scope(&self) -> Option<ChatFindScope> { None }")
  expect(host).toContain("fn open_chat_find(&mut self, _opened: &ChatFindScope, _tx: &mut Tx) {}")
  expect(menu.match(/key\("narrow-more-chat-find"\)/g)).toHaveLength(1)
  expect(menu).toContain('if let Some(opened) = s.chat_find_scope() {')
  expect(menu).toContain('let find_label = t!("rune.command.session.find");')
  expect(menu).toContain('.role("button").label_static(find_label).focusable(true).w_full().min_h(44.0)')
  expect(menu).toContain('icon(&ic::MAGNIFYING_GLASS, 16.0)')
  expect(menu).toContain("el.on_press(move |s: &mut H, tx: &mut Tx| s.open_chat_find(&opened, tx))")
  expect(menu).toContain('key("narrow-more-html-preview")')
  expect(menu).toContain('key("narrow-more-public-reader")')
  expect(menu).toContain('let Some(id) = s.active_session_id()')
  // Only the root menu draws the button, not a nested panel.
  expect(menu.indexOf('if let Some(view) = s.narrow_state().more.drawn_view()')).toBeLessThan(menu.indexOf('if let Some(opened) = s.chat_find_scope()'))
  expect(menu.indexOf("return match nested")).toBeLessThan(menu.indexOf('if let Some(opened) = s.chat_find_scope()'))
  expect(JSON.parse(source("crates/opencode-i18n/locales/rune/en.json"))["rune.command.session.find"]).toBe("Find in session")
  expect(JSON.parse(source("crates/opencode-i18n/locales/rune/ru.json"))["rune.command.session.find"]).toBe("Найти в сессии")
})

test("existing Find opens the actual conversation, not global search and not a new scan", () => {
  const method = rustMethod(app, "open_chat_find")
  expect(method.indexOf("if self.chat_find_scope().as_ref() != Some(opened)")).toBeLessThan(method.indexOf("self.open_find(tx);"))
  expect(method.match(/self\.open_find\(tx\);/g)).toHaveLength(1)
  expect(method).not.toContain("open_session_search")
  expect(method).not.toContain("open_find_at")
  const entry = source("apps/desktop/src/session/timeline/find.rs")
  expect(entry).toContain('pub fn open_find(&mut self, tx: &mut Tx) {\n        split::open(self, tx);')
  expect(entry).toContain('s.more_drawer(crate::narrow::MoreEvent::Close, tx);')
  expect(entry).toContain('s.select_narrow_view(session, crate::narrow::CONVERSATION, tx);')
  const core = source("features/find/src/lib.rs")
  expect(core).toContain("s.reveal_timeline(&id, tx);")
  expect(core).toContain("Event::Open { source_id, session: &id }")
  expect(core).toContain("Effect::FocusInput => {")
  expect(core).toContain("input.focused = true;")
  expect(source("features/find/src/machine.rs")).toContain("Effects::one(Effect::FocusInput)")
  expect(source("apps/desktop/src/shell/view/session.rs")).toContain(".then(|| narrow_find_bar(s, p, chrome_now.hairline))")
})

test("stale or ambiguous pinned adapters fail instead of silently omitting the new guard", () => {
  for (const [file, adapt, anchor, adapted] of [
    [hostPath, chatFindHost, "use crate::session::NarrowView;", host],
    [appPath, chatFindApp, "impl NarrowHost for App {", app],
    [menuPath, chatFindMenu, "trait MoreOps {\n", menu],
  ] as const) {
    const original = source(file)
    expect(() => adapt(original.replace(anchor, ""))).toThrow()
    expect(() => adapt(original + "\n" + anchor)).toThrow()
    expect(() => adapt(adapted)).toThrow()
  }
})

// Compile and execute the exact emitted scope and App methods against small, synthetic
// stand-ins for the real App, Route, tabs, source identity and Tx. The harness doesn't
// reimplement the guard; its action stand-in counts calls to App::open_find only.
function rustMethod(src: string, name: string) {
  const start = "    fn " + name + "("
  if (src.split(start).length !== 2) throw Error("missing or ambiguous emitted method: " + name)
  const from = src.indexOf(start)
  const to = src.indexOf("\n    }", from)
  if (to < 0) throw Error("missing method end: " + name)
  return src.slice(from, to + "\n    }".length)
}

test("actual emitted Rust rejects replaced routes, tabs, stores and stale or hidden More rows", () => {
  const scope = host.match(/#\[derive\(Clone, Debug, PartialEq, Eq\)\]\npub struct ChatFindScope \{[^]*?\n\}/)?.[0]
  if (!scope) throw Error("missing emitted ChatFindScope")
  const harness = `
#![allow(dead_code)]
mod opencode_feature_narrow {
    pub mod host { ${scope} }
    #[derive(Clone, Debug, PartialEq)]
    pub enum MoreDrawer { Closed, Menu, Panel { view: String } }
    #[derive(Clone, Debug, PartialEq)]
    pub enum Presence { Gone, Shown, Leaving { due_at: f64 } }
    #[derive(Clone, Debug, PartialEq)]
    pub enum TabsDrawer { Closed, Open }
}
use opencode_feature_narrow::{MoreDrawer, Presence, TabsDrawer};
use opencode_feature_narrow::host::ChatFindScope;
#[derive(Clone, Debug, Eq, PartialEq)]
struct ServerKey(String);
impl ServerKey {
    fn is_sidecar(&self) -> bool { self.0 == "sidecar" }
    fn as_str(&self) -> &str { &self.0 }
}
fn local() -> ServerKey { ServerKey("sidecar".into()) }
fn remote() -> ServerKey { ServerKey("synthetic-remote".into()) }
#[derive(Clone)]
enum Route { Home, Automations, Draft(String), Session { server: ServerKey, id: String } }
#[derive(Clone)]
struct Window { settings: bool }
impl Window { fn is_settings(&self) -> bool { self.settings } }
#[derive(Clone)]
struct Narrow {
    more: MoreDrawer, more_presence: Presence,
    tabs: TabsDrawer, tabs_presence: Presence,
}
#[derive(Clone)]
struct Tab { uid: String, server: ServerKey, draft: bool, visible: bool }
impl Tab {
    fn uid_str(&self) -> &str { &self.uid }
    fn is_draft(&self) -> bool { self.draft }
}
#[derive(Clone)]
struct App {
    narrow: bool, window: Window, settings: bool, opening: Option<()>, live: bool,
    state: Narrow, route: Box<Route>, active: ServerKey, desired: ServerKey,
    session: Option<String>, uid: Option<String>, tabs: Vec<Tab>, route_key: String, source_id: u64,
}
fn active(a: &App) -> &ServerKey { &a.active }
mod servers {
    pub mod runtime {
        pub fn desired(a: &crate::App) -> crate::ServerKey { a.desired.clone() }
    }
}
mod session_view {
    pub trait TimelineHost { fn transcript_source_id(&self) -> u64; }
    impl TimelineHost for crate::App { fn transcript_source_id(&self) -> u64 { self.source_id } }
}
#[derive(Default)]
struct Tx { opened: Vec<(String, String, u64)> }
impl App {
    fn narrow(&self) -> bool { self.narrow }
    fn settings_open(&self) -> bool { self.settings }
    fn live(&self) -> bool { self.live }
    fn narrow_state(&self) -> &Narrow { &self.state }
    fn active_session_id(&self) -> Option<&str> { self.session.as_deref() }
    fn current_tab_str(&self) -> Option<&str> { self.uid.as_deref() }
    fn tab_in_strip(&self, t: &Tab) -> bool { t.visible }
    fn write_route_key(&self, out: &mut String) { out.push_str(&self.route_key) }
    fn open_find(&mut self, tx: &mut Tx) {
        tx.opened.push((self.active.0.clone(), self.session.clone().unwrap(), self.source_id));
        self.state.more = MoreDrawer::Closed;
        self.state.more_presence = Presence::Leaving { due_at: 4.0 };
    }
${rustMethod(app, "chat_find_scope")}
${rustMethod(app, "open_chat_find")}
}
fn fixture() -> App {
    App {
        narrow: true, window: Window { settings: false }, settings: false, opening: None, live: true,
        state: Narrow { more: MoreDrawer::Menu, more_presence: Presence::Shown,
                        tabs: TabsDrawer::Closed, tabs_presence: Presence::Gone },
        route: Box::new(Route::Session { server: local(), id: "synthetic-child".into() }),
        active: local(), desired: local(), session: Some("synthetic-child".into()),
        uid: Some("synthetic-root-tab".into()),
        tabs: vec![Tab { uid: "synthetic-root-tab".into(), server: local(), draft: false, visible: true }],
        route_key: "route:synthetic-child".into(), source_id: 17,
    }
}
fn set_session(a: &mut App, id: &str) {
    *a.route = Route::Session { server: local(), id: id.into() };
    a.session = Some(id.into());
}
fn main() {
    let mut a = fixture();
    let opened = a.chat_find_scope().expect("real routed child can use its visible root tab");
    assert_eq!(opened.server, "sidecar");
    assert_eq!(opened.session, "synthetic-child");
    assert_eq!(opened.tab_uid, "synthetic-root-tab");
    assert_eq!(opened.route_key, "route:synthetic-child");
    assert_eq!(opened.source_id, 17);
    let mut tx = Tx::default();
    a.open_chat_find(&opened, &mut tx);
    assert_eq!(tx.opened, vec![("sidecar".into(), "synthetic-child".into(), 17)]);
    a.open_chat_find(&opened, &mut tx);
    assert_eq!(tx.opened.len(), 1, "closed menu cannot repeat the action");

    let blocked: [(&str, fn(&mut App)); 23] = [
        ("wide", |a| a.narrow = false),
        ("settings overlay", |a| a.settings = true),
        ("settings window", |a| a.window.settings = true),
        ("opening", |a| a.opening = Some(())),
        ("not live", |a| a.live = false),
        ("closed More", |a| a.state.more = MoreDrawer::Closed),
        ("nested More", |a| a.state.more = MoreDrawer::Panel { view: "synthetic-panel".into() }),
        ("leaving", |a| a.state.more_presence = Presence::Leaving { due_at: 4.0 }),
        ("gone", |a| a.state.more_presence = Presence::Gone),
        ("tabs visible", |a| a.state.tabs = TabsDrawer::Open),
        ("tabs slide", |a| a.state.tabs_presence = Presence::Leaving { due_at: 4.0 }),
        ("draft", |a| *a.route = Route::Draft("synthetic-draft".into())),
        ("home", |a| *a.route = Route::Home),
        ("automations", |a| *a.route = Route::Automations),
        ("remote all three", |a| { *a.route = Route::Session { server: remote(), id: "synthetic-child".into() }; a.active=remote(); a.desired=remote(); a.tabs[0].server=remote(); }),
        ("active peer switch", |a| a.active=remote()),
        ("desired peer switch", |a| a.desired=remote()),
        ("empty id", |a| set_session(a, "")),
        ("different active id", |a| a.session=Some("synthetic-different".into())),
        ("no tab", |a| a.uid=None),
        ("tab hidden", |a| a.tabs[0].visible=false),
        ("tab draft", |a| a.tabs[0].draft=true),
        ("tab peer mismatch", |a| a.tabs[0].server=remote()),
    ];
    for (name, mutate) in blocked {
        let mut a = fixture();
        let opened = a.chat_find_scope().unwrap();
        mutate(&mut a);
        assert!(a.chat_find_scope().is_none(), "{name}: must not draw");
        let before = a.state.more.clone();
        let mut tx = Tx::default();
        a.open_chat_find(&opened, &mut tx);
        assert!(tx.opened.is_empty(), "{name}: stale callback opened Find");
        assert_eq!(a.state.more, before, "{name}: stale callback changed menu");
    }
    let replaced: [(&str, fn(&mut App)); 4] = [
        ("child route within same tab", |a| set_session(a, "another-synthetic-child")),
        ("tab uid", |a| { a.uid=Some("another-synthetic-tab".into()); a.tabs[0].uid="another-synthetic-tab".into(); }),
        ("route key", |a| a.route_key="another-synthetic-route".into()),
        ("transcript store identity", |a| a.source_id=18),
    ];
    for (name, mutate) in replaced {
        let mut a = fixture();
        let opened = a.chat_find_scope().unwrap();
        mutate(&mut a);
        let fresh = a.chat_find_scope().expect("replacement is also a valid chat");
        assert_ne!(fresh, opened, "{name}: snapshot must differ");
        let mut tx=Tx::default();
        a.open_chat_find(&opened, &mut tx);
        assert!(tx.opened.is_empty(), "{name}: stale action");
        assert_eq!(a.state.more, MoreDrawer::Menu);
        a.open_chat_find(&fresh, &mut tx);
        assert_eq!(tx.opened.len(), 1, "{name}: fresh action");
    }
    println!("chat Find fixture: 1 valid, 23 denied, 4 replacement scopes");
}
`
  const tempRoot = realpathSync(join(root, ".build"))
  const dir = realpathSync(mkdtempSync(join(tempRoot, "chat-find-test-")))
  if (dirname(dir) !== tempRoot) throw Error("unexpected chat Find fixture directory")
  try {
    const input = join(dir, "fixture.rs")
    const exe = join(dir, "fixture" + (process.platform === "win32" ? ".exe" : ""))
    writeFileSync(input, harness)
    const run = (args: string[]) => {
      const p = Bun.spawnSync(args, { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 60_000 })
      if (!p.success) throw Error(args[0] + ": " + p.stderr.toString() + "\n" + p.stdout.toString())
      return p.stdout.toString()
    }
    run(["rustc", "+" + versions.rust, "--edition=2024", input, "-o", exe])
    expect(run([exe])).toContain("chat Find fixture: 1 valid, 23 denied, 4 replacement scopes")
  } finally {
    // The test owns only this newly-created directory. Resolve its parent again
    // before removing it, never the existing build directory itself.
    const resolved = realpathSync(dir)
    if (resolved === dir && dirname(resolved) === tempRoot) rmSync(resolved, { recursive: true, force: true })
  }
}, 90_000)
