import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { narrowProjectSettings, phoneLayout } from "../scripts/phone-layout"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

const base = "upstream/opencode/packages/desktop"
const shellPath = "features/settings/src/shell.rs"
const routePath = "features/settings/src/pages/route.rs"
const projectPath = "features/settings/src/pages/project.rs"
const read = (file: string) => readFileSync(join(base, file), "utf8").replaceAll("\r\n", "\n")

function sources() {
  const files = new Map<string, string>()
  phoneLayout((path, change) => files.set(path, change(read(path))))
  return files
}

function section(source: string, start: string, end: string) {
  const a = source.indexOf(start)
  const b = source.indexOf(end, a + start.length)
  if (a < 0 || b <= a) throw Error("Review narrow Settings fixture anchors: " + start)
  return source.slice(a, b)
}

test("Android narrow Settings menu mirrors project tabs without changing the root/back route", () => {
  const raw = read(shellPath)
  const shell = sources().get(shellPath)!
  expect(shell).toBe(narrowProjectSettings(raw))
  expect(shell).toBe(narrowProjectSettings(raw.replaceAll("\n", "\r\n")))
  expect(section(shell, "fn press_back(", "#[derive(Clone, Debug, PartialEq, Eq)]\nstruct NarrowMenuScope").trimEnd())
    .toBe(section(raw, "fn press_back(", "fn build_narrow_menu(").trimEnd())
  expect(section(shell, "pub(crate) fn groups_with(", "/// Whether a built-in Settings page"))
    .toBe(section(raw, "pub(crate) fn groups_with(", "/// Whether a built-in Settings page")
      .replace("Page::Notifications, Page::Shortcuts]", "Page::Notifications]"))
  const menu = section(shell, "fn build_narrow_menu(", "fn pick_narrow_page(")
  expect(menu).toContain("narrow_menu_pages(&opened.page, || groups_with(s, frame.plugin_pages(s)))")
  expect(menu).toContain("let selected = opened.page.id().to_owned();")
  expect(menu).toContain("Item::new(page.id(), label_with(s, page, &frame)).icon(glyph_with(s, page, &frame)).checked(page.id() == selected)")
  const bar = shell.slice(shell.indexOf("fn narrow_bar<H: SettingsHost"))
  expect(bar).toContain("let opened = narrow_menu_scope(s);")
  expect(bar).toContain("let menu = build_narrow_menu(s, &opened);")
  expect(bar).toContain('popup::open(s, menu, "settings-mobile-menu", tx, move |s: &mut H, picked, tx| pick_narrow_page(s, &opened, picked, tx))')
  for (const [before, after] of [
    ["fn build_narrow_menu(s: &dyn SettingsHost) -> Menu {", "fn renamed_narrow_menu(s: &dyn SettingsHost) -> Menu {"],
    ["let menu = build_narrow_menu(s);", "let menu = another_menu(s);"],
    ["Page::parse(id), tx", "Page::parse(other), tx"],
  ]) {
    expect(() => narrowProjectSettings(raw.replace(before, after))).toThrow("Review narrow project settings adapter")
  }
  expect(() => narrowProjectSettings(raw + "\nfn build_narrow_menu(s: &dyn SettingsHost) -> Menu {\n"))
    .toThrow("Review narrow project settings adapter")
})

test("actual generated Rust picker uses pinned Tab and Page routes, rejects stale scopes", () => {
  const files = sources()
  const shell = files.get(shellPath)!
  // Use the real pinned/generated enums and their ID/parse methods, not a second
  // independently invented registry that could pass while production drifts.
  const route = files.get(routePath)!
  const project = read(projectPath)
  const pageEnum = section(route, "#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]\npub enum Page", "impl Page {")
  const pageIds = section(route, "impl Page {", "    /// Its name (") + "}\n"
  const tabEnum = section(project, "#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]\npub enum Tab", "    pub fn label(self)")
    + "}\n"
  const helpers = section(shell, "#[derive(Clone, Debug, PartialEq, Eq)]\nstruct NarrowMenuScope", "fn build_narrow_menu(")
  const picker = section(shell, "fn pick_narrow_page(", "/// ")
  const dir = mkdtempSync(join(scratch, "ocm-narrow-settings-"))
  try {
    const rust = join(dir, "routing.rs")
    const bin = join(dir, process.platform === "win32" ? "routing.exe" : "routing")
    writeFileSync(rust, [
      "mod opencode_kit { pub mod servers { #[derive(Clone, Debug, PartialEq, Eq)] pub struct ServerKey(pub String); } }",
      "use opencode_kit::servers::ServerKey;",
      "mod pages { pub mod project {", tabEnum, "}",
      "pub fn open_page(host: &mut dyn super::SettingsHost, page: super::Page, _: &mut super::Tx) { host.navigate(page); } }",
      "use pages::project;",
      pageEnum, pageIds,
      fixtureHost, helpers, picker, fixtureTests,
    ].join("\n"))
    run(["rustc", "+" + versions.rust, "--edition=2024", "--test", rust, "-o", bin])
    expect(run([bin])).toContain("4 passed; 0 failed")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
})

const fixtureHost = `
struct Project { directory: String, id: String }
struct Scope { key: ServerKey }
struct SettingsPages { page: Page, server: Scope }
struct Tx;
trait SettingsHost {
    fn settings_pages(&self) -> &SettingsPages;
    fn active_server_key(&self) -> ServerKey;
    fn live_server_base(&self) -> Option<String>;
    fn project_at(&self, dir: &str) -> Option<&Project>;
    fn settings_open(&self) -> bool;
    fn is_settings_window(&self) -> bool;
    fn navigate(&mut self, page: Page);
}
struct Host {
    pages: SettingsPages, active: ServerKey, base: Option<String>, project: Option<Project>,
    open: bool, window: bool, navigated: Vec<Page>,
}
impl SettingsHost for Host {
    fn settings_pages(&self) -> &SettingsPages { &self.pages }
    fn active_server_key(&self) -> ServerKey { self.active.clone() }
    fn live_server_base(&self) -> Option<String> { self.base.clone() }
    fn project_at(&self, dir: &str) -> Option<&Project> { self.project.as_ref().filter(|p| p.directory == dir) }
    fn settings_open(&self) -> bool { self.open }
    fn is_settings_window(&self) -> bool { self.window }
    fn navigate(&mut self, page: Page) { self.pages.page = page.clone(); self.navigated.push(page); }
}
fn server(name: &str) -> ServerKey { ServerKey(name.into()) }
fn dir() -> String { "/fixture/projects/Проект with spaces".into() }
fn host() -> Host {
    Host {
        pages: SettingsPages { page: Page::Project(dir(), project::Tab::General), server: Scope { key: server("sidecar") } },
        active: server("sidecar"), base: Some("http://127.0.0.1:23456".into()), project: Some(Project { directory: dir(), id: "fixture-1".into() }),
        open: true, window: false, navigated: Vec::new(),
    }
}
`

const fixtureTests = `
#[test]
fn same_project_tabs_and_typed_routes() {
    let h = host();
    let scope = narrow_menu_scope(&h);
    let groups = narrow_menu_pages(&scope.page, || panic!("project menu read global pages"));
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].iter().map(Page::id).collect::<Vec<_>>(),
        ["project-general", "project-workspaces", "project-extensions"]);
    assert_eq!(groups[0], project::Tab::ALL.map(|tab| Page::Project(dir(), tab)));
    assert_eq!(scope.page.id(), "project-general");
    // Root parser can't reconstruct that directory; every project pick is typed.
    assert_eq!(Page::parse("project-extensions"), Page::Projects);
    for tab in project::Tab::ALL {
        let mut h = host();
        let opened = narrow_menu_scope(&h);
        pick_narrow_page(&mut h, &opened, Some(tab.id()), &mut Tx);
        assert_eq!(h.navigated, vec![Page::Project(dir(), tab)]);
    }
}
#[test]
fn reject_nonproject_and_stale_project_picks() {
    for picked in [None, Some("general"), Some("extensions"), Some("projects"),
        Some("project-unknown"), Some("plugin-custom"), Some("PROJECT-EXTENSIONS")] {
        let mut h = host();
        let opened = narrow_menu_scope(&h);
        pick_narrow_page(&mut h, &opened, picked, &mut Tx);
        assert!(h.navigated.is_empty(), "{picked:?}");
    }
    for change in 0..8 {
        let mut h = host();
        let opened = narrow_menu_scope(&h);
        match change {
            0 => h.pages.page = Page::Project("/fixture/other".into(), project::Tab::General),
            1 => h.pages.page = Page::Project(dir(), project::Tab::Worktrees),
            2 => h.pages.page = Page::Projects,
            3 => h.active = server("remote"),
            4 => h.pages.server.key = server("remote"),
            5 => h.project.as_mut().unwrap().id = "replacement".into(),
            6 => h.open = false,
            7 => h.base = Some("http://127.0.0.1:23457".into()),
            _ => unreachable!(),
        }
        pick_narrow_page(&mut h, &opened, Some("project-extensions"), &mut Tx);
        assert!(h.navigated.is_empty(), "stale scope {change}");
    }
}
#[test]
fn pending_server_switch_and_project_identity() {
    // The same missing or empty identity is not proof of the same project.
    for id in [None, Some("")] {
        let mut h = host();
        h.project = id.map(|id| Project { directory: dir(), id: id.into() });
        let opened = narrow_menu_scope(&h);
        assert_eq!(opened.project_id, None);
        pick_narrow_page(&mut h, &opened, Some("project-extensions"), &mut Tx);
        assert!(h.navigated.is_empty(), "unknown project {id:?}");
    }
    for base in [None, Some("")] {
        let mut h = host();
        h.base = base.map(str::to_owned);
        let opened = narrow_menu_scope(&h);
        assert_eq!(opened.live_base, None);
        pick_narrow_page(&mut h, &opened, Some("project-workspaces"), &mut Tx);
        assert!(h.navigated.is_empty(), "unknown server base {base:?}");
    }
    let mut h = host();
    h.pages.server.key = server("remote");
    let opened = narrow_menu_scope(&h);
    pick_narrow_page(&mut h, &opened, Some("project-workspaces"), &mut Tx);
    assert!(h.navigated.is_empty());
    let mut h = host();
    h.project = None;
    let opened = narrow_menu_scope(&h);
    h.project = Some(Project { directory: dir(), id: "loaded-after-menu".into() });
    pick_narrow_page(&mut h, &opened, Some("project-workspaces"), &mut Tx);
    assert!(h.navigated.is_empty());
}
#[test]
fn global_groups_and_parser_keep_normal_behavior() {
    let mut h = host();
    h.pages.page = Page::General;
    let scope = narrow_menu_scope(&h);
    let expected = vec![vec![Page::General, Page::Appearance], vec![Page::Extensions, Page::Plugin("fixture".into())]];
    assert_eq!(narrow_menu_pages(&scope.page, || expected.clone()), expected);
    for id in ["general", "extensions", "providers", "worktrees", "fixture"] {
        h.pages.page = Page::General;
        h.navigated.clear();
        let opened = narrow_menu_scope(&h);
        pick_narrow_page(&mut h, &opened, Some(id), &mut Tx);
        assert_eq!(h.navigated, vec![Page::parse(id)]);
    }
    h.pages.page = Page::General;
    h.navigated.clear();
    let opened = narrow_menu_scope(&h);
    pick_narrow_page(&mut h, &opened, Some("project-extensions"), &mut Tx);
    assert!(h.navigated.is_empty());
    h.open = false;
    h.window = true;
    pick_narrow_page(&mut h, &opened, Some("about"), &mut Tx);
    assert_eq!(h.navigated, vec![Page::About]);
}
`
