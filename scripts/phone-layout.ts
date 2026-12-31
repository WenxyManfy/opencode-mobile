import { readFileSync } from "node:fs"
import { join } from "node:path"
import { root } from "./native"
import { previewMenuEdits } from "./web-preview"
import { publicReaderMenuEdits } from "./public-reader"
import { contextRawLayout } from "./context-raw-layout"
import { chatFindApp, chatFindHost, chatFindMenu } from "./chat-find"

// Only the disposable Android copy changes. Keep the same Desktop views, actions and translations.
type Adapt = (path: string, change: (src: string) => string) => void

const narrowScope = String.raw`
#[derive(Clone, Debug, PartialEq, Eq)]
struct NarrowMenuScope {
    page: Page,
    active_server: opencode_kit::servers::ServerKey,
    selected_server: opencode_kit::servers::ServerKey,
    live_base: Option<String>,
    project_id: Option<String>,
}

fn narrow_menu_scope(host: &dyn SettingsHost) -> NarrowMenuScope {
    let page = host.settings_pages().page.clone();
    let project_id = match &page {
        Page::Project(dir, _) => host.project_at(dir).filter(|p| !p.id.is_empty()).map(|p| p.id.clone()),
        _ => None,
    };
    NarrowMenuScope { page, active_server: host.active_server_key(),
        selected_server: host.settings_pages().server.key.clone(),
        live_base: host.live_server_base().filter(|base| !base.is_empty()), project_id }
}

fn narrow_menu_pages(opened: &Page, global: impl FnOnce() -> Vec<Vec<Page>>) -> Vec<Vec<Page>> {
    match opened {
        Page::Project(dir, _) => vec![pages::project::Tab::ALL.iter()
            .map(|tab| Page::Project(dir.clone(), *tab)).collect()],
        _ => global(),
    }
}

fn narrow_page_pick(opened: &NarrowMenuScope, current: &NarrowMenuScope,
    picked: Option<&str>, visible: bool) -> Option<Page> {
    let id = picked?;
    if !visible || current != opened { return None; }
    match &opened.page {
        Page::Project(dir, _) => {
            // A server switch may still be settling. Do not select a project tab for
            // an active server different from the one selected in Settings.
            if opened.active_server != opened.selected_server
                || opened.live_base.as_deref().is_none_or(str::is_empty)
                || opened.project_id.as_deref().is_none_or(str::is_empty) { return None; }
            let tab = pages::project::Tab::ALL.into_iter().find(|tab| tab.id() == id)?;
            Some(Page::Project(dir.clone(), tab))
        }
        _ => {
            // Project tab IDs are not root tabs; Page::parse deliberately maps them
            // to Projects because it cannot reconstruct a project's directory.
            if pages::project::Tab::ALL.iter().any(|tab| tab.id() == id) { return None; }
            Some(Page::parse(id))
        }
    }
}

`

// Android's narrow settings dropdown must mirror the wide project navigation. Keep
// root settings groups, labels, icons and Page::parse behavior on their normal path.
export function narrowProjectSettings(source: string) {
  let src = source.replaceAll("\r\n", "\n")
  const once = (before: string, after: string) => {
    if (src.split(before).length !== 2) throw Error("Review narrow project settings adapter: " + before.slice(0, 100))
    src = src.replace(before, () => after)
  }
  once("Page::Notifications, Page::Shortcuts]", "Page::Notifications]")
  const build = "fn build_narrow_menu(s: &dyn SettingsHost) -> Menu {"
  once(build, narrowScope + "fn build_narrow_menu(s: &dyn SettingsHost, opened: &NarrowMenuScope) -> Menu {")
  once(
    "    let groups = groups_with(s, frame.plugin_pages(s));\n    let selected = s.settings_pages().page.id().to_owned();",
    "    let groups = narrow_menu_pages(&opened.page, || groups_with(s, frame.plugin_pages(s)));\n    let selected = opened.page.id().to_owned();",
  )
  once(
    "fn pick_narrow_page(host: &mut dyn SettingsHost, picked: Option<&str>, tx: &mut Tx) {\n    if let Some(id) = picked {\n        pages::open_page(host, Page::parse(id), tx);\n    }\n}",
    "fn pick_narrow_page(host: &mut dyn SettingsHost, opened: &NarrowMenuScope, picked: Option<&str>, tx: &mut Tx) {\n    let current = narrow_menu_scope(host);\n    if let Some(page) = narrow_page_pick(opened, &current, picked, host.settings_open() || host.is_settings_window()) {\n        pages::open_page(host, page, tx);\n    }\n}",
  )
  once(
    "            let menu = build_narrow_menu(s);\n            popup::open(s, menu, \"settings-mobile-menu\", tx, |s: &mut H, picked, tx| pick_narrow_page(s, picked, tx));",
    "            let opened = narrow_menu_scope(s);\n            let menu = build_narrow_menu(s, &opened);\n            popup::open(s, menu, \"settings-mobile-menu\", tx, move |s: &mut H, picked, tx| pick_narrow_page(s, &opened, picked, tx));",
  )
  return src
}

export function phoneLayout(adapt: Adapt) {
  // Fail the update if one part of a multi-line change no longer applies to the pinned Desktop.
  function patch(path: string, edits: [string | RegExp, string][], finish?: (src: string) => string) {
    adapt(path, (src) => {
      for (const [before, after] of edits) {
        const next = src.replace(before, after)
        if (next === src) throw Error(`Review phone layout: ${path} (${before})`)
        src = next
      }
      return finish ? finish(src) : src
    })
  }

  // The Chrome Web Store tip covers the bottom of the editor on Android. Filter it in
  // the normal eligibility check, also used when restoring a previously visible tip.
  patch("features/tips/src/queue.rs", [
    [
      "Tip::Browse => !installed.browse,",
      'Tip::Browse => !cfg!(target_os = "android") && !installed.browse,',
    ],
  ])
  // A single tap should grant just this request. Preserve the original split button,
  // session checks and the separate path for requests whose grants cannot be saved.
  patch("crates/session-view/src/dock/permission.rs", [
    [
      'let main = answer("perm-always", t!("ui.permission.allowAlways"), Variant::Submit, "always");',
      'let main = answer("perm-once", t!("ui.permission.allowOnce"), Variant::Submit, "once");',
    ],
  ])
  patch("apps/desktop/src/session/timeline/permission/mod.rs", [
    [
      'Item::new("once", t!("ui.permission.allowOnce"))',
      'Item::new("always", t!("ui.permission.allowAlways"))',
    ],
  ])

  // Closing the last permission dock can precede a tool's OpenPanel by a frame.
  // Don't refocus the hidden prompt on touch; keep keyboard-driven focus return.
  patch("crates/session-view/src/dock/ops.rs", [
    ["if s.dock_refocus() && focus_left_in_dock(tx) {", "if s.dock_refocus() && focus_left_in_dock(tx) && (!crate::style::narrow() || tx.by_keys()) {"],
  ])
  // The phone needn't reserve a whole extra row for absent activity pills.
  // Keep the normal bottom fade and Desktop's clearance when pills are present.
  patch("crates/session-view/src/timeline/mod.rs", [
    [
      "let mut stack = prep.marks.stack(",
      `let stack_base = if crate::style::narrow() && lane == 0.0 {
        stack_base.pb(s.fade_floor(lane).max(14.0))
    } else { stack_base };
    $&`,
    ],
  ])
  // On narrow screens the fixed-width recommendation badge otherwise runs into the Connect button.
  patch("features/settings/src/pages/providers/view.rs", [
    ["popular_row(ops, p, id, name)", "popular_row(ops, p, id, name, !s.narrow_sm())"],
    [
      "fn popular_row(ops: &dyn ProvidersOps, p: &Pal, id: &str, name: &str)",
      "fn popular_row(ops: &dyn ProvidersOps, p: &Pal, id: &str, name: &str, phone: bool)",
    ],
    ["popular_row_frame(p, id, name, btn)", "popular_row_frame(p, id, name, btn, phone)"],
    ["name: &str, connect_btn: El)", "name: &str, connect_btn: El, phone: bool)"],
    [
      "let mut main = row().gap(8.0).center_y().child(text(name.to_owned()).font(NAME).color(p.text));",
      `let title = text(name.to_owned()).font(NAME).color(p.text);
    let mut main = if phone {
        col().w_full().items_start().gap(4.0).child(title.w_full().wrap())
    } else {
        row().gap(8.0).center_y().child(title)
    };`,
    ],
    ['text(t!("settings.providers.connected.empty")).font(NAME_REGULAR).color(p.muted)', "$&.wrap()"],
  ])

  patch("features/settings/src/pages/extensions.rs", [
    [/fn extensions_page_frame\(\s*p: &Pal,/, "$&\n    phone: bool,"],
    [/extensions_page_frame\(\s*p,/, "$&\n        !s.narrow_sm(),"],
    [
      /let heading = row\(\)[^;]*?text\(t!\("settings.extensions.availableAll"\)\)[^;]*?\.child\(link\);/,
      `let title = text(t!("settings.extensions.availableAll")).font(LINE).color(p.text);
    let heading = if phone {
        col().w_full().gap(4.0).child(title.wrap()).child(link)
    } else {
        row().w_full().min_h(24.0).gap(8.0).center_y().wrap()
            .child(title.grow(1.0).shrink().min_w(0.0)).child(link)
    };`,
    ],
    ['text(t!("settings.extensions.manageConfig")).font(LINE).color(p.muted)', "$&.wrap()"],
    [
      "row().gap(12.0).center_y().child(manage(p)).children(check_btn)",
      "if s.narrow_sm() { $& } else { col().w_full().gap(8.0).child(manage(p)).children(check_btn) }",
    ],
  ])
  // Rune normally focuses the first text field in a modal, even when the TextEdit
  // itself starts unfocused. Give the list a non-editable initial focus target.
  const listFocus = ".focusable(true).tab_index(-1).no_focus_ring().autofocus()"
  patch("features/connect/src/view.rs", [
    ['text(opencode_i18n::t!("dialog.provider.description")).font(DESCRIPTION).color(p.muted)', "$&.wrap()"],
    ["build_picker_frame(p, Some(field), sections)", `$&${listFocus}`],
  ])
  patch("features/connect/src/lib.rs", [
    ['search: focused(""),', 'search: TextEdit::new(""),'],
    ['open.search = focused("");', 'open.search = TextEdit::new("");'],
    ['tx.focus("connect-models-search", false);', 'tx.focus("connect-body", false);'],
    [
      "open.search.focused = open.dialog.provider.is_none() && open.dialog.group.is_none();",
      "open.search.focused = false;",
    ],
  ])
  patch("features/connect/src/steps/models.rs", [['.key("connect-body")', `$&${listFocus}`]])
  // Console device sign-in has three independently long, localized controls. A single
  // row overflows the phone dialog; its existing vertical content scroller can hold all three.
  patch("features/connect/src/steps/mod.rs", [
    [
      /let actions = (row\(\)\s*\.key\("console-actions"\)[^]*?\.child\(auth::wait_button\(p, waiting\)\));/,
      `let compact = cfg!(target_os = "android") && rune::memo::layout_size("zoom").is_none_or(|[width, _]| width < 640.0);
    let actions = if compact {
        col().key("console-actions").w_full().gap(8.0)
            .child(copy_btn.w_full())
            .child(open_btn.w_full())
            .child(auth::wait_button(p, waiting).w_full())
    } else {
        $1
    };`,
    ],
  ])
  patch("features/switcher/src/actions.rs", [
    ["sw.search.focused = true;", "if !was_open { sw.search.focused = false; }"],
  ])
  // Touch keeps the current editor (if any); only keyboard navigation requests focus.
  const focusSearch: [string, string] = ['tx.focus("switcher-input", false);', "if tx.by_keys() { $& }"]
  patch("features/switcher/src/tabs.rs", [focusSearch])
  patch("features/switcher/src/scope.rs", [
    ["sw.search = TextEdit::new(value);", "let focused = sw.search.focused;\n    $&"],
    ["sw.search.focused = true;\n    sw.query_changed();", "sw.search.focused = focused;\n    sw.query_changed();"],
    ["sw.search.focused = true;\n    if let Some(tx) = tx {", "if let Some(tx) = tx {"],
    focusSearch,
  ])
  patch("features/switcher/src/view/entry_row.rs", [
    [
      ".on_press(move |s: &mut H, tx: &mut Tx| crate::run_action(s, action.clone(), tx))",
      ".preserve_focus_on_press(s.unified_search() && matches!(&action, Action::Project { .. } | Action::AllProjects))\n        $&",
    ],
  ])
  // Measure the results against the same safe area and IME clearance as the modal.
  const ime = "opencode_ui::style::keyboard_inset() > 0.0 || opencode_ui::style::keyboard_resizes_viewport()"
  const switcherLayout: [string | RegExp, string][] = [
    [
      /let win = cx\s*\.layout_size\("window"\)\s*\.or_else\(\|\| cx\.layout_size\("zoomed"\)\)\s*\.unwrap_or\(\[[^;]+\]\);/,
      "let win = opencode_ui::widgets::dialog_window(cx, s.zoom());",
    ],
    [
      "let size = DialogSize::Large;",
      `let ime = ${ime};
    let size = if ime && win[1] < 480.0 { DialogSize::Fullscreen } else { DialogSize::Large };`,
    ],
  ]
  patch("features/switcher/src/view.rs", [
    ...switcherLayout,
    ['dlg::compact_search_row("switcher-field", search_metrics, leading, input, trailing)', `$&${listFocus}`],
  ])
  patch("features/switcher/src/project/mod.rs", [
    ["ps.search.focused = true;", "ps.search.focused = false;"],
    [
      /ps\.search\.focused = true;(?=\s+match lit \{)/,
      'ps.search.focused = tx.by_keys() || tx.focused() == Some("project-switcher-input");',
    ],
  ])
  patch("features/switcher/src/project/view.rs", [
    ...switcherLayout,
    ["ops.wire_back(search_back_shell(p))", "$&.preserve_focus_on_press(true)"],
    ['drill_shell(p, &format!("psw-drill-{id}"), t!("session.new.location.worktrees"))', "$&.preserve_focus_on_press(true)"],
    [
      'dlg::compact_search_row("project-switcher-field", dlg::COMPACT_SEARCH_ROW, leading, input, None)',
      `$&${listFocus}`,
    ],
  ])
  patch("features/connect/src/unpaid.rs", [
    [
      "row().w_full().h(32.0).px(2.0).pb(8.0).center_y().child(",
      "row().w_full().min_h(32.0).px(2.0).pb(8.0).center_y().child(",
    ],
    ['text(t!("dialog.model.unpaid.addMore.title"))', "$&.w_full().wrap()"],
  ])

  // On small screens open submenus below their parent so translated labels can wrap.
  patch("crates/opencode-ui/src/popup/view.rs", [
    [
      "if let Some((o, sub)) = inner::first_standard_sub(shown.menu, shown.subs) {",
      `$&
            let phone = s.max_width().is_some_and(|w| w < 512.0);`,
    ],
    [
      "popover::place(s.knobs(), surface, anchor, Side::Right, Align::Start, 0.0)",
      `popover::place(s.knobs(), surface,
                    if phone { "popup-menu" } else { anchor },
                    if phone { Side::Bottom } else { Side::Right }, Align::Start, 0.0)`,
    ],
  ])
  patch("crates/opencode-ui/src/popup/standard.rs", [
    [
      /\.label\(title\)\s*\.h\(ROW_H\)/,
      ".label(title)\n        .min_h(ROW_H).py(4.0)",
    ],
    ["p.standard.weak }).grow(1.0)", "$&.shrink().min_w(0.0).wrap()"],
  ])
  patch("apps/desktop/src/shell/menus/app_menu.rs", [
    [
      "Act::ToggleTerminal => s.active_session_id().is_some(),",
      "Act::NewWindow | Act::Minimize | Act::Maximize | Act::FullScreen => false,\n        $&",
    ],
  ])

  // The Android launch surface draws the same wordmark while Bun boots, including on restored
  // sessions. Skip only the redundant first-run overlay; Desktop still runs onboarding normally.
  patch("apps/desktop/src/shell/view/splash.rs", [
    ["fn should_show(s: &App) -> bool {", '$&\n    !cfg!(target_os = "android") &&'],
  ])
  // Android grants traversal through / and /data but the app UID cannot open either for
  // directory reads. MainActivity sets HOME to the canonical, app-owned filesDir. Anchor only
  // strict walks inside that directory there; preserve the original per-component checks,
  // physical root requirement and symlink rejection all the way through the project path.
  patch("crates/browser-policy/src/local_fs/unix.rs", [
    [
      'let root_c = CString::new("/").map_err(|_| LocalPathError::UnsafePath)?;\n    // SAFETY: constant NUL-terminated path "/".\n    let root_fd = unsafe { libc::open(root_c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };',
      `let home = std::env::var("HOME").ok().filter(|dir| {
        alias_hops.is_none() && dir.starts_with('/') && !dir.ends_with('/') &&
        (walked == *dir || walked.strip_prefix(dir.as_str()).is_some_and(|tail| tail.starts_with('/')))
    });
    let anchor = home.as_deref().unwrap_or("/");
    let root_c = CString::new(anchor).map_err(|_| LocalPathError::UnsafePath)?;
    // SAFETY: root_c is a live NUL-terminated CString. Never follow a substituted filesDir.
    let root_fd = unsafe { libc::open(root_c.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC) };`,
    ],
    ["let segs: Vec<&str> = walked.split('/')", "let segs: Vec<&str> = walked[anchor.len()..].split('/')"],
    [
      'return Ok((VerifiedLocalPath { path: "/".into(), is_dir: true, is_file: false }, held));',
      "return Ok((VerifiedLocalPath { path: anchor.into(), is_dir: true, is_file: false }, held));",
    ],
  ])
  // The service, Android's document provider and the first Desktop draft share one folder.
  // Existing sessions still have their original directory, regardless of the user's locale.
  patch("apps/desktop/src/workspace/lifecycle/launch/onboarding.rs", [
    [
      'documents_dir().map(|d| d.join(opencode_i18n::t!("desktop.onboarding.defaultProject")))',
      'std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|d| PathBuf::from(d).join("projects/Workspace"))',
    ],
    ["fn documents_dir() -> Option<PathBuf> {", "#[allow(dead_code)]\n$&"],
  ])
  patch("features/narrow/src/machine.rs", [
    [
      "width < BREAKPOINT || (touch && height",
      'width < BREAKPOINT || (!cfg!(target_os = "android") && touch && height',
    ],
  ])
  // Only elide the visible names, not the menu button's accessible label.
  const fitName = (value: string, key: string): [string, string] => {
    const label = `text(${value}).key("location-${key}").font(LABEL).color(ink).group_color(p.text)`
    return [`${label}.single_line()`, `fit_name(${label})`]
  }
  patch("apps/desktop/src/shell/view/location.rs", [
    [
      "let mut t = row()",
      "let fit_name = |label: El| if s.narrow() { label.truncate_middle() } else { label.single_line() };\n    $&",
    ],
    fitName("name", "project"),
    fitName("w", "worktree"),
  ])
  // The outer region must invalidate at the same threshold as the nested tab
  // trigger. Narrow's measured width is a Cell, so it is not a tracked read.
  patch("apps/desktop/src/shell/view/titlebar/band.rs", [
    ["let bar_inputs = (", "use crate::narrow::NarrowHost as _;\n    $&"],
    ["            sidebar_open,", "$&\n            chrome_now.narrow && s.narrow_state().width() < 380.0,"],
  ])
  patch("apps/desktop/src/shell/view/titlebar.rs", [
    [
      "current.as_deref(),\n        home,",
      "$&\n        s.automations_shown(),\n        s.narrow_state().width() < 380.0,",
    ],
    [
      "let trigger = narrow_tabs_trigger(s, p);",
      `let home = s.home_shown() && !s.settings_open();
        let nav = row().center_y().no_window_drag()
            .child(home_button(p, home).size(32.0, 30.0))
            .child(search_button(p, s.search_label()).size(32.0, 30.0))
            .child(automations_button(p, *s.route == Route::Automations && !s.settings_open()).size(32.0, 30.0));
        let bar = bar.leading(nav).trailing(new_button(p).size(32.0, 30.0));
        let trigger = narrow_tabs_trigger(s, p).fill(p.layer2);`,
    ],
    ["bar.trailing_padding(if items.is_some() { 8.0 } else { 8.0 + 6.0 })", "bar.trailing_padding(6.0)"],
  ])
  const view = (name: string) => readFileSync(join(root, `android/phone/${name}.rs`), "utf8").trimEnd()
  // Desktop offers Undo immediately. Only confirm the file count when the existing
  // rewind machine has accepted the matching session event, before or after HTTP.
  patch("features/history/src/rewind/mod.rs", [
    [
      "impl RewindState {",
      `$&
    pub fn android_matches_rewind(&self, undo: &UndoRewind, target: &str) -> bool {
        let Some(revert) = self.get_session(&undo.server, &undo.session) else { return false };
        match &revert.state {
            State::Running { attempt, operation: Operation::Rewind { message, .. }, echoed: true, .. }
            | State::Restored { attempt, boundary: message, .. } => {
                *attempt == undo.attempt && message == target && revert.expected().is_none()
            }
            _ => false,
        }
    }`,
    ],
  ])
  patch("apps/desktop/src/session/timeline/rewind.rs", [
    // Restoring a draft used to force the IME open and cover the action button
    // on the first frames. Preserve focus if the user was already editing.
    [
      "let focused = self.composer.focused || (!self.fixture_run.stage.is_some_and(|st| st.watch()) && self.has_composer());",
      "let focused = self.composer.focused;",
    ],
    [
      "split::ready_module(s).and_then(|m| (m.rewind_landed)(s, ty, data, sid))",
      `let next = $&;
    if ty == "session.revert.staged" { android_rewind_result(s, data, sid); }
    next`,
    ],
    [/$/, "\n" + view("rewind") + "\n"],
  ])
  patch("apps/desktop/src/shell/chrome/status_toast.rs", [
    // Keep the pending Undo action through a slow Git snapshot. A matching
    // session.revert.staged refreshes this entry for the usual five seconds.
    [
      /(pub fn rewound\(s: &mut App, undo: UndoRewind\) -> u64 \{[^]*?)show\(s, e, Some\(DURATION\)\)/,
      "$1show(s, e, Some(opencode_runtime::machines::rewind::TIMEOUT_SECS + DURATION))",
    ],
    [
      'Entry::new(opencode_i18n::t!("session.rewind.toast.title"), None, false)',
      `Entry::new(match opencode_i18n::locale().id() {
            "ru" => "Возврат к сообщению",
            "en" => "Rewinding conversation",
            _ => opencode_i18n::t!("common.loading"),
        }, None, false)`,
    ],
  ])
  // Desktop's overlay spans the whole window on Android, including the area under the
  // IME. The last measured dock can still be below the keyboard when a toast arrives.
  patch("crates/opencode-ui/src/toast/view.rs", [
    // The stack grows upwards. Put Undo in its bottom row from the start so a
    // later file count doesn't move the target out from under a finger.
    [
      "let one_line = entry.description.is_none()",
      `$&
        && !(crate::style::narrow() && matches!(&entry.action,
            Some(ToastAction::Custom(action)) if s.custom_action_meta(action).key == "toast-undo"))`,
    ],
    [
      "let stack = stack.h(reach.max(1.0));",
      `let inset = crate::style::safe_area()[2].max(crate::style::keyboard_inset());
    let floor = inset + 12.0;
    let bottom = if narrow && clearance == ComposerClearance::Session && inset > 0.0 {
        let height = rune::memo::layout_size("composer").map_or(0.0, |size| size[1]);
        let room = rune::memo::layout_size("window").map_or(floor, |size| {
            (size[1] - crate::style::safe_area()[0] - reach.max(64.0) - 8.0).max(floor)
        });
        bottom.max(floor + height + 8.0).min(room)
    } else { bottom.max(floor) };
    $&`,
    ],
  ])
  // On Android the embedded server already loads global plugins in Workspace. Loading a
  // second cold Location for the private filesDir competes with the restored session.
  // This relies on runtime/server.ts keeping executable project configuration disabled.
  patch("apps/desktop/src/plugin_host/runtime/sidecar/fetch.rs", [
    [
      "let mut retry_idx = if managed",
      `let home_dir = if is_local && server.android_embedded() {
        home_dir.map(|home| Path::new(&home).join("projects/Workspace").to_string_lossy().into_owned())
    } else { home_dir };
    $&`,
    ],
    [
      "for dir in project_dirs.iter().take(64) {",
      `$&
        if home_dir.as_deref() == Some(dir.as_str()) { continue; }`,
    ],
  ])
  patch("crates/opencode-kit/src/client/http/native.rs", [
    [
      "let url = self.endpoint_url(path);",
      `let timeout = if method == "GET" { timeout.map(|t| self.android_read_timeout(path, t)) } else { timeout };
        $&`,
    ],
    [/$/, "\n" + view("startup") + "\n"],
  ])
  // Grant the worker a longer first launch only. A plugin's synchronous Terminal:Create
  // still uses the regular deadline. Never replay a POST that may have created a shell.
  patch("crates/opencode-kit/src/persistent_pty.rs", [
    [
      "self.terminal_create_boxed(session_id, input).await",
      "self.terminal_create_boxed(session_id, input, Duration::from_secs(15)).await",
    ],
    [
      "fn terminal_create_boxed<'a>(&'a self, session_id: &'a str, input: &'a TerminalCreate)",
      "pub fn terminal_create_boxed<'a>(&'a self, session_id: &'a str, input: &'a TerminalCreate, timeout: Duration)",
    ],
    [
      'let res = self.write("POST", &path, Some(body)).await;',
      'let res = self.write_within("POST", &path, Some(body), timeout).await;',
    ],
  ])
  patch("features/terminal-surface/src/calls.rs", [
    [
      "/// The server's part of [`list`], off the UI thread.",
      `fn terminal_error(srv: &Server, error: opencode_kit::wire_error::WireError) -> String {
    if !srv.android_embedded() || !error.transient() { return error.to_string(); }
    if opencode_i18n::locale().id() == "ru" {
        "Локальная служба не ответила. Повторите попытку через несколько секунд.".to_owned()
    } else {
        "The local service did not respond. Try again in a few seconds.".to_owned()
    }
}

$&`,
    ],
    [
      "srv.terminal_list(session).await.map_err(|e| e.to_string())",
      "srv.terminal_list(session).await.map_err(|e| terminal_error(srv, e))",
    ],
    // A saved tab is not proof that its process survived. Only announce a loss after the
    // same local service has successfully listed an empty workspace on the active route.
    [
      "let (tabs, failure) = match (result, srv) {",
      `let previous_ended = !order.is_empty() && have.is_empty()
        && srv.as_ref().is_some_and(|server| server.android_embedded())
        && result.as_ref().is_ok_and(|list| !list.iter().any(|t| t.status == PtyStatus::Running));
    $&`,
    ],
    [
      `    tx.instant();
}

/// The terminal the server started joins`,
      `    if previous_ended && host.is_checked_out_server_routed()
        && ops::active_terminal_workspace_key(host).as_deref() == Some(ws_key) {
        let message = if opencode_i18n::locale().id() == "ru" {
            "Прошлый сеанс терминала завершён. Команды не запускались повторно."
        } else { "The previous terminal session ended. Its commands were not run again." };
        host.toast_say(opencode_i18n::t!("plugin.terminal.tab.title").to_owned(), message.to_owned());
    }
$&`,
    ],
    [
      "let result = srv.terminal_create(session, &create).await.map_err(|e| e.to_string())",
      `let timeout = srv.android_startup_timeout(std::time::Duration::from_secs(15));
    let result = srv.terminal_create_boxed(session, &create, timeout).await.map_err(|e| terminal_error(srv, e))`,
    ],
    [
      `            host.toast_fail(opencode_i18n::t!("plugin.terminal.create.failed").to_owned(), e);`,
      `            let inline = host.is_checked_out_server_routed()
                && ops::active_terminal_workspace_key(host).as_deref() == Some(ws_key)
                && host.terminal().workspaces.get(ws_key).is_some_and(|ws| ws.failure.is_some());
            if !inline {
                host.toast_fail(opencode_i18n::t!("plugin.terminal.create.failed").to_owned(), e);
            }`,
    ],
  ])
  // Reuse the full Desktop error pane. Its Retry action lists existing terminals
  // before starting a shell, so a late creation reply does not cause a duplicate.
  patch("features/terminal-surface/src/narrow.rs", [
    ["use opencode_ui::keymap::TERMINAL_NEW;\n", ""],
    ["        .help_keys(TERMINAL_NEW.keycaps())\n", ""],
    [
      "trait NarrowTerminalOps {",
      "$&\n    fn failed_pane(&self, p: &Pal, wk: &str, size: (f32, f32)) -> El;",
    ],
    [
      "impl<H: TerminalSurfaceHost + 'static> NarrowTerminalOps for H {",
      `$&
    fn failed_pane(&self, p: &Pal, wk: &str, size: (f32, f32)) -> El {
        grid::render_narrow_terminal_pane(self, p, wk, None, size, opencode_ui::scroller::device_scale(), false, true)
    }`,
    ],
    [
      /\(Some\(why\), _\) => col\(\)\s*\.key\("narrow-terminal-failed"\)[^]*?\.child\(text\(why\)\.font\(UI\)\.color\(p\.muted\)\),/,
      "(Some(_), _) => ops.failed_pane(p, &state.wk, size),",
    ],
  ])
  patch("features/terminal-surface/src/grid/shell.rs", [
    ["text(d.to_owned()).font(UI_SMALL).color(p.faint)", "$&.w_full().wrap()"],
    ["text(why).font(UI_SMALL).color(p.text)", "$&.w_full().wrap()"],
  ])
  patch("apps/desktop/src/session/pages/shown.rs", [
    [
      "crate::status_toast::waiting(self, STILL_TRYING)",
      `crate::status_toast::waiting(self, if opencode_i18n::locale().id() == "ru" {
                    "OpenCode пока не отвечает. Повторяем подключение…"
                } else { STILL_TRYING })`,
    ],
  ])
  // Desktop defers menu-only plugins until More opens and later puts them to sleep. Declare
  // the three tools as visible tabs so their real localized buttons survive both transitions.
  for (const plugin of ["file", "terminal", "context"]) {
    patch(`plugins/${plugin}/init.js`, [[/(mobile: \{ title: [^\n]*?, kind: )"menu"/, '$1"tab"']])
  }
  contextRawLayout(adapt)
  // The embedded server and client ship together. A slow first context read is not
  // evidence of an outdated server. Retry a failed transport once, within the same
  // in-flight job, and use the plugin's translated error on failure.
  patch("plugins/context/analyze.js", [
    ["new Set([UPGRADE_SERVER_ERR,", 'new Set(["rawModal.error.requestFailed", UPGRADE_SERVER_ERR,'],
    [
      "async function tryServerGet(env, path, timeout) {",
      `async function tryServerGet(env, path, timeout, retry = false) {`,
    ],
    [
      "if (res && res.ok && res.json) return res.json.data || res.json;\n    } catch (_e) {}",
      `if (res && res.ok && res.json) return res.json.data || res.json;
        if (res && res.status > 0 && res.status < 500) return null;
    } catch (_e) {}
    if (retry) return tryServerGet(env, path, timeout);`,
    ],
    // 2.7 coalesces usage requests per session. Keep the retry inside its in-flight job.
    [
      'const res = await env.Server.RequestAsync("GET", `/api/experimental/session/${sid}/context/usage`, null, { timeout: 8 });',
      `const request = () => env.Server.RequestAsync("GET", \`/api/experimental/session/\${sid}/context/usage\`, null, { timeout: 20 });
            let res;
            try { res = await request(); } catch (_e) {}
            if (!res || (!res.ok && (!(res.status > 0) || res.status >= 500 && res.status !== 501))) {
                res = await request();
            }`,
    ],
    ["/context/raw?includePrompt=true`, 8);", "/context/raw?includePrompt=true`, 20);"],
    ["reason: UPGRADE_SERVER_ERR, prev", 'reason: "rawModal.error.requestFailed", prev'],
    [
      'const failed = env.I18n.T("rawModal.error.requestFailed");\n                commit({ kind: "error", key, reason: res && res.error ? `${failed} ${res.error}` : failed, prev }, false);',
      'commit({ kind: "error", key, reason: "rawModal.error.requestFailed", prev }, false);',
    ],
    [
      'commit({ kind: "error", key, reason: String(e), prev }, false);',
      'commit({ kind: "error", key, reason: "rawModal.error.requestFailed", prev }, false);',
    ],
    [
      "return { ok: false, error: UPGRADE_SERVER_ERR };",
      'return { ok: false, error: "rawModal.error.requestFailed" };',
    ],
  ])
  patch("features/projects/src/remote_picker/view.rs", [
    ["enum PickerAction {", "$&\n    ImportZip,"],
    [
      "PickerAction::Close => super::close(s, tx),",
      "$&\n        PickerAction::ImportZip => s.import_project_zip(tx),",
    ],
    // Give the native single-line editor the entire row. Keep the same ZIP
    // action beside the title only when the editor would otherwise be squeezed.
    [
      "let titles = header_titles(o, p);",
      `let window = ops.window(host.zoom());
    let compact = window[0] < 480.0;
    let ime = ${ime};
    let short = (compact || ime) && window[1] < 480.0;
    let size = if short { DialogSize::Fullscreen } else { DialogSize::Large };
    let pad = if compact { 12.0 } else { 16.0 };
    $&`,
    ],
    [
      '.key("directory-picker-header").w_full().padding(16.0).items_start().child(titles).child(close);',
      `.key("directory-picker-header").w_full()${listFocus}.padding(pad).items_start().child(titles);`,
    ],
    [
      'let path = row().key("directory-picker-path").w_full().gap(8.0).center_y().child(input);',
      `$&
    let (header, path) = if o.local_zip() {
        let busy = o.importing_zip();
        let zip = button(if busy { "ZIP…" } else { "ZIP" }, ButtonVariant::Neutral).disabled(busy);
        let zip = ops.wire_action_btn(zip, PickerAction::ImportZip).build(k)
            .key("directory-picker-zip").label("ZIP").min_h(40.0).focus_default(p);
        if compact { (header.center_y().gap(12.0).child(zip), path) } else { (header, path.child(zip)) }
    } else { (header, path) };
    let header = header.child(close);`,
    ],
    [
      'let mut body = col().key("directory-picker-body").w_full().grow(1.0).min_h(0.0).gap(12.0).pt(14.0).px(16.0).child(path);',
      `let body = col().key("directory-picker-body").w_full();
    let body = if short { body } else { body.grow(1.0).min_h(0.0) };
    let mut body = body.gap(if compact { 8.0 } else { 12.0 }).pt(if compact { 10.0 } else { 14.0 }).px(pad).child(path);`,
    ],
    [
      "if !o.recent.is_empty() {",
      `if let Some(error) = o.zip_error() {
        body = body.child(text(error).key("directory-picker-zip-error").font(UI).color(p.text).wrap());
    }
    $&`,
    ],
    // Wrap whole buttons, not their text. With the keyboard up keep just one
    // scrollable strip so recents never push the folder tree off the screen.
    [
      '.key("directory-picker-recent-list").w_full().gap(8.0).wrap();',
      `.key("directory-picker-recent-list").w_full().min_w(0.0).gap(6.0);
        if compact || short {
            chips = if short { chips.scroll_x() } else { chips.gap(4.0).flex_wrap() };
        }`,
    ],
    [
      "row().gap(6.0).center_y().max_w(214.0).child(avatar).child(text(name).font(font).color(color).truncate().shrink().min_w(0.0))",
      `{
                    let line = row().center_y().shrink().min_w(0.0).child(avatar);
                    let name = text(name).font(font).color(color);
                    if short { line.gap(4.0).child(name) }
                    else if compact { line.gap(4.0).scroll_x().child(name) }
                    else { line.gap(6.0).max_w(214.0).child(name.truncate().shrink().min_w(0.0)) }
                }`,
    ],
    [
      "let chip = ops.wire_nav_btn(chip, to).build(k);",
      `let chip = ops.wire_nav_btn(chip, to).build(k).shrink().min_w(0.0);
            let chip = if compact { chip.px(5.0) } else { chip };`,
    ],
    [
      "let mut menu = menu.padding(MENU.inset).radius(MENU.radius()).fill(p.layer1).elevate(p.floating);",
      `$&
            if compact {
                menu = menu.w_full().max_h((window[1] * 0.2).min(144.0)).scroll(rune::ScrollSpec { stick_bottom: false });
            }`,
    ],
    [
      "let item = item.w_full().h(MENU.row_h).px(8.0)",
      `let item = if compact { item.min_h(MENU.row_h).py(4.0) } else { item.h(MENU.row_h) };
                let item = item.w_full().px(8.0)`,
    ],
    [
      "menu = menu.child(item.child(text(project.name.clone()).font(UI).color(p.text).truncate()));",
      `let name = text(project.name.clone()).font(UI).color(p.text);
                menu = menu.child(item.child(if compact { name.shrink().min_w(0.0).wrap_anywhere() } else { name.truncate() }));`,
    ],
    [
      "let crumbs = breadcrumbs(&b.root, &o.home);",
      `let mut crumbs = breadcrumbs(&b.root, &o.home);
        if o.local_zip() && crumbs.get(1).is_some_and(|(label, _)| label == "~") {
            crumbs.remove(0);
        }`,
    ],
    ['let mut nav = row().role("navigation")', 'let mut nav = row().w_full().min_w(0.0).role("navigation")'],
    [
      "for (i, (label, path)) in crumbs.into_iter().enumerate() {",
      "if compact { nav = nav.scroll_x(); }\n        $&",
    ],
    [
      `let crumb = ops.wire_nav_btn(button(label, ButtonVariant::Ghost).help(path.clone()), path);
            nav = nav.child(crumb.build(k).focus_default(p));`,
      `let entry = button(label.clone(), ButtonVariant::Ghost).help(path.clone())
                .label_with(move |font, color| text(label).font(font).color(color).truncate().shrink().min_w(0.0));
            let entry = ops.wire_nav_btn(entry, path).build(k).focus_default(p).min_w(0.0);
            nav = nav.child(if compact { entry.px(4.0) } else { entry.shrink() });`,
    ],
    // Never shorten the editable value. Show the verified path separately,
    // with its leaf visible even when it needs more than two lines.
    [
      "let picked = o.pickable().is_some();",
      "let selection = o.pickable();\n    let picked = selection.is_some();",
    ],
    [
      'row().key("directory-picker-footer").w_full().padding(16.0).gap(8.0).center_y().child(selection_label(o, p)).child(cancel).child(select)',
      `if compact {
        let actions = row().w_full().justify_end().gap(8.0).flex_wrap().child(cancel).child(select);
        col().key("directory-picker-footer").w_full().padding(pad).gap(6.0)
            .children(selection.map(|dir| {
                col().key("directory-picker-selection-scroll").w_full().max_h(32.0)
                    .scroll(rune::ScrollSpec { stick_bottom: true })
                    .child(text(super::display(&dir, &o.home)).key("directory-picker-selection")
                        .w_full().dir(Direction::Ltr).font(UI).color(p.muted).wrap_anywhere())
            })).child(actions)
    } else { $& }`,
    ],
    // Scroll the whole clipped surface, including the footer, without reparenting
    // the focused input when the keyboard appears. Keep the outer shadow intact.
    [
      "let card = col()",
      `let content = col().w_full().key("directory-picker-scroll").max_h(size.height(window[1]));
    let content = if short { content.scroll(rune::ScrollSpec { stick_bottom: false }) } else { content };
    $&`,
    ],
    ["col()\n                .w_full()\n                .clip_rounded(12.0)", "content.clip_rounded(12.0)"],
    [
      "DialogSize::Large, Fit::Content, ops.window(host.zoom()), card)",
      "size, Fit::Content, window, card)",
    ],
    [
      "let label = text(display).font(UI).color(if lit { p.text } else { p.muted }).truncate().dir(Direction::Ltr);",
      `let label = text(display).font(UI).color(if lit { p.text } else { p.muted }).dir(Direction::Ltr);
    let label = if opencode_ui::style::narrow() { label.shrink().min_w(0.0).truncate_head() } else { label.truncate() };`,
    ],
  ])
  // The narrow Files view has no floating sidebar toggle. Reclaim its 54 pt
  // inset for the actual path, without moving the wide pane's controls.
  patch("features/files/src/view.rs", [
    [
      "let filter_box = chrome::filter_field(",
      "let header = if opencode_ui::style::narrow() { header.pl(16.0) } else { header };\n    $&",
    ],
  ])
  patch("features/files/src/viewer/inner.rs", [
    [
      ".pl(if sidebar_open { 12.0 } else { TOGGLE_INSET })",
      ".pl(if sidebar_open || opencode_ui::style::narrow() { 12.0 } else { TOGGLE_INSET })",
    ],
    [
      "if !sidebar_open && dir_part.is_none() {",
      "if opencode_ui::style::narrow() { crumb = crumb.scroll_x(); }\n    $&",
    ],
  ])
  patch("plugins/review/init.js", [[`order: 10, kind: "tab"`, `$&, icon: "review"`]])
  // A new Git folder has no file rows until the wide sidebar expands it. Mobile's flat list has
  // no sidebar. Request the files for an opened local diff only; keep background summaries cheap.
  patch("crates/opencode-code-view/src/data/review.rs", [
    [
      "let url = match spec.mode {",
      `let untracked = if scope == ReviewFetchScope::Full && server.android_embedded() {
        "files"
    } else { "folders" };
    $&`,
    ],
    [/&untracked=folders&context=\{ctx\}/g, "&untracked={untracked}&context={ctx}"],
  ])
  // The plugin can call Focus before opening the panel. Use the engine's existing deferred
  // focus so the requested file doesn't get replaced by the first row on a full diff fetch.
  patch("apps/desktop/src/plugin_host/native/diff.rs", [
    [
      `with_review_mut(s, id, |sr| {
        sr.show(path);
        if sr.tree.reveal(path, tx) { sr.bump_tree_rev(); }
    });
    crate::review::request_missing_file_texts(s, id);`,
      `let rev = s.kernel.slots.get(&crate::review::REVIEW).revision;
    let mut ready = false;
    with_review_mut(s, id, |sr| { ready = !sr.defer_focus(path, None, Some(rev)); });
    if ready { crate::review::focus_change(s, id, path, None, tx); }`,
    ],
  ])
  patch("apps/desktop/src/surfaces/review/mod.rs", [
    ["impl ReviewHost for App {", "$&\n    fn narrow_review(&self) -> bool { self.narrow() }\n    fn android_git_writable(&self) -> bool { self.can_write() }\n    fn android_stage_target_active(&self, sid: &str) -> bool { self.active_session_id() == Some(sid) }"],
    [
      "self.composer.focused = saved_focus.0;",
      "self.composer.focused = saved_focus.0 && !(self.narrow() && self.narrow_view() == REVIEW_KEY);",
    ],
  ])
  patch("features/review/src/focus.rs", [
    [
      "let Some(sr) = host.review_mut().sessions.get_mut(sid) else { return false };",
      `let narrow = host.narrow_review();
        let wrap = host.wrap_lines();
        let expand = host.review().expand_mode;
        $&`,
    ],
    [
      "sr.show(path);",
      `$&
        if narrow && !sr.narrow.is_open(path) {
            sr.narrow.toggle(&sr.diffs, path, expand);
            sr.narrow.set_wrap(wrap);
            sr.stamp += 1;
        }
        if narrow { crate::mobile::reveal_file(sr, path, wrap, tx); }`,
    ],
  ])
  // The narrow list owns its scroll viewport. Target its actual row key even for an
  // already expanded file outside the viewport; the desktop viewer has its own keys.
  patch("features/review/src/mobile/flat.rs", [
    [
      "mod plan;",
      `$&

pub(crate) fn reveal_file(sr: &SessionReview, path: &str, wrap: bool, tx: &mut Tx) {
    match NarrowMode::for_session(wrap, sr) {
        NarrowMode::FlatVirtual => {
            let density = if opencode_ui::style::touch_controls() { "t" } else { "m" };
            with_row_key(b"nr:h:", &encode_file_key(path), Some(density), |k| tx.scroll_key_to(k, 0.0));
        }
        NarrowMode::UnwrappedAccordion => tx.scroll_key_to(format!("narrow-review-item-{path}"), 0.0),
    }
}`,
    ],
  ])
  // Keep Desktop's source picker, diff renderer, asynchronous Review jobs and translations.
  patch("features/review/src/lib.rs", [
    ["pub trait ReviewHost: opencode_kernel::AppEnv {", "$&\n    fn narrow_review(&self) -> bool;\n    fn android_git_writable(&self) -> bool { false }\n    fn android_stage_target_active(&self, _sid: &str) -> bool { false }"],
    ["pub mod mobile;", `$&\npub mod android_git {\n${view("git")}\n}`],
    ["pub struct ReviewPane {", "$&\n    pub git_init: android_git::State,\n    pub git_history: android_git::History,\n    pub git_commit: android_git::CommitUi,\n    pub git_stage: android_git::StageUi,\n    pub git_branch: android_git::BranchUi,"],
    ["sessions: HashMap::new(), empty_diffs:", "git_init: android_git::State::Ready, git_history: android_git::History::default(), git_commit: android_git::CommitUi::default(), git_stage: android_git::StageUi::default(), git_branch: android_git::BranchUi::default(), $&"],
    ["pub enum ReviewJob {", "$&\n    CreateGit { session_id: String, base: String, dir: String },\n    ReadGitHistory { session_id: String, base: String, dir: String, generation: u64 },\n    PreviewGitCommit { session_id: String, base: String, dir: String, generation: u64 },\n    CommitStaged { session_id: String, base: String, dir: String, generation: u64, request: android_git::CommitRequest },\n    ListGitUnstage { session_id: String, base: String, dir: String, generation: u64 },\n    PreviewGitStage { session_id: String, base: String, dir: String, generation: u64, selection: android_git::StageSelection },\n    StageTrackedFiles { session_id: String, base: String, dir: String, generation: u64, request: android_git::StagePreview },\n    ReadGitBranchBase { session_id: String, base: String, dir: String, generation: u64 },\n    PreviewGitBranch { session_id: String, base: String, dir: String, generation: u64, selection: android_git::BranchSelection },\n    CreateLocalGitBranch { session_id: String, base: String, dir: String, generation: u64, request: android_git::BranchPreview },"],
    [
      "pub enum ReviewReply {",
      "$&\n    CreatedGit { session_id: String, base: String, dir: String, result: Option<Result<(), WireError>> },\n    GitHistory { session_id: String, base: String, dir: String, generation: u64, result: Result<Vec<android_git::Commit>, android_git::HistoryError> },\n    GitCommitPreview { session_id: String, base: String, dir: String, generation: u64, result: Result<android_git::CommitPreview, android_git::CommitError> },\n    GitCommitted { session_id: String, base: String, dir: String, generation: u64, result: Result<String, android_git::CommitError> },\n    GitUnstageCandidates { session_id: String, base: String, dir: String, generation: u64, result: Result<Vec<String>, android_git::StageError> },\n    GitStagePreview { session_id: String, base: String, dir: String, generation: u64, result: Result<android_git::StagePreview, android_git::StageError> },\n    GitStaged { session_id: String, base: String, dir: String, generation: u64, result: Result<usize, android_git::StageError> },\n    GitBranchBase { session_id: String, base: String, dir: String, generation: u64, result: Result<android_git::BranchBase, android_git::BranchError> },\n    GitBranchPreview { session_id: String, base: String, dir: String, generation: u64, result: Result<android_git::BranchPreview, android_git::BranchError> },\n    GitBranchCreated { session_id: String, base: String, dir: String, generation: u64, result: Result<android_git::BranchPreview, android_git::BranchError> },",
    ],
    [
      "Self::FolderLoaded { session_id, server_base, path, mode, generation, result } => f",
      'Self::CreatedGit { .. } => f.write_str("CreatedGit"),\n            Self::GitHistory { .. } => f.write_str("GitHistory"),\n            Self::GitCommitPreview { .. } => f.write_str("GitCommitPreview"),\n            Self::GitCommitted { .. } => f.write_str("GitCommitted"),\n            Self::GitUnstageCandidates { .. } => f.write_str("GitUnstageCandidates"),\n            Self::GitStagePreview { .. } => f.write_str("GitStagePreview"),\n            Self::GitStaged { .. } => f.write_str("GitStaged"),\n            Self::GitBranchBase { .. } => f.write_str("GitBranchBase"),\n            Self::GitBranchPreview { .. } => f.write_str("GitBranchPreview"),\n            Self::GitBranchCreated { .. } => f.write_str("GitBranchCreated"),\n            $&',
    ],
  ])
  patch("features/review/src/engine.rs", [
    [
      "match job {",
      `$&
        ReviewJob::CreateGit { session_id, base, dir } => {
            if server.base != base { return ReviewReply::CreatedGit { session_id, base, dir, result: None } }
            let result = server.android_init_git(&opencode_search::query::percent_encode(&dir)).await;
            ReviewReply::CreatedGit { session_id, base, dir, result: Some(result) }
        }
        ReviewJob::ReadGitHistory { session_id, base, dir, generation } => {
            let result = crate::android_git::read_history(server, &base, &dir);
            ReviewReply::GitHistory { session_id, base, dir, generation, result }
        }
        ReviewJob::PreviewGitCommit { session_id, base, dir, generation } => {
            let result = crate::android_git::read_commit_preview(server, &base, &dir);
            ReviewReply::GitCommitPreview { session_id, base, dir, generation, result }
        }
        ReviewJob::CommitStaged { session_id, base, dir, generation, request } => {
            let result = crate::android_git::write_commit(server, &base, &dir, &request);
            ReviewReply::GitCommitted { session_id, base, dir, generation, result }
        }
        ReviewJob::ListGitUnstage { session_id, base, dir, generation } => {
            let result = crate::android_git::read_unstage_candidates(server, &base, &dir);
            ReviewReply::GitUnstageCandidates { session_id, base, dir, generation, result }
        }
        ReviewJob::PreviewGitStage { session_id, base, dir, generation, selection } => {
            let result = crate::android_git::read_stage_preview(server, &base, &dir, &selection);
            ReviewReply::GitStagePreview { session_id, base, dir, generation, result }
        }
        ReviewJob::StageTrackedFiles { session_id, base, dir, generation, request } => {
            let result = crate::android_git::write_stage(server, &base, &dir, &request);
            ReviewReply::GitStaged { session_id, base, dir, generation, result }
        }
        ReviewJob::ReadGitBranchBase { session_id, base, dir, generation } => {
            let result = crate::android_git::read_branch_base(server, &base, &dir);
            ReviewReply::GitBranchBase { session_id, base, dir, generation, result }
        }
        ReviewJob::PreviewGitBranch { session_id, base, dir, generation, selection } => {
            let result = crate::android_git::read_branch_preview(server, &base, &dir, &selection);
            ReviewReply::GitBranchPreview { session_id, base, dir, generation, result }
        }
        ReviewJob::CreateLocalGitBranch { session_id, base, dir, generation, request } => {
            let result = crate::android_git::write_branch(server, &base, &dir, &request);
            ReviewReply::GitBranchCreated { session_id, base, dir, generation, result }
        }`,
    ],
    [
      "match reply {",
      `$&
        ReviewReply::CreatedGit { session_id, base, dir, result } => {
            crate::android_git::completed(host, &session_id, base, dir, result, tx);
        }
        ReviewReply::GitHistory { session_id, base, dir, generation, result } => {
            crate::android_git::history_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitCommitPreview { session_id, base, dir, generation, result } => {
            crate::android_git::commit_preview_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitCommitted { session_id, base, dir, generation, result } => {
            crate::android_git::commit_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitUnstageCandidates { session_id, base, dir, generation, result } => {
            crate::android_git::unstage_candidates_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitStagePreview { session_id, base, dir, generation, result } => {
            crate::android_git::stage_preview_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitStaged { session_id, base, dir, generation, result } => {
            crate::android_git::stage_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitBranchBase { session_id, base, dir, generation, result } => {
            crate::android_git::branch_base_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitBranchPreview { session_id, base, dir, generation, result } => {
            crate::android_git::branch_preview_completed(host, &session_id, &base, &dir, generation, result, tx);
        }
        ReviewReply::GitBranchCreated { session_id, base, dir, generation, result } => {
            crate::android_git::branch_completed(host, &session_id, &base, &dir, generation, result, tx);
        }`,
    ],
  ])
  patch("features/review/src/mobile/mod.rs", [
    ["mod flat;", "$&\npub(crate) use flat::reveal_file;"],
    // History is its own bounded view; avoid building the virtual diff list (and its diff-only controls) while it is open.
    [
      "let (adds, dels) = sr.totals();",
      `if let Some(branch) = crate::android_git::branch_panel(s, p, id)
        && let Some(back) = crate::android_git::branch_button(s, p, id) {
        return view_frame(p, col().w_full().child(back), branch);
    }
    if let Some(stage) = crate::android_git::stage_panel(s, p, id)
        && let Some(back) = crate::android_git::stage_button(s, p, id) {
        return view_frame(p, col().w_full().child(back), stage);
    }
    if let Some(commit) = crate::android_git::commit_panel(s, p, id)
        && let Some(back) = crate::android_git::commit_button(s, p, id) {
        return view_frame(p, col().w_full().child(back), commit);
    }
    if let Some(history) = crate::android_git::history_panel(s, p, id)
        && let Some(back) = crate::android_git::history_button(s, p, id) {
        return view_frame(p, col().w_full().child(back), history);
    }
    $&`,
    ],
    [
      "view_frame(p, head, body)",
      `if let Some(history_button) = crate::android_git::history_button(s, p, id) {
        let mut controls = col().w_full().child(head).child(history_button);
        if let Some(stage_button) = crate::android_git::stage_button(s, p, id) {
            controls = controls.child(stage_button);
        }
        if let Some(unstage_button) = crate::android_git::unstage_button(s, p, id) {
            controls = controls.child(unstage_button);
        }
        if let Some(commit_button) = crate::android_git::commit_button(s, p, id) {
            controls = controls.child(commit_button);
        }
        if let Some(branch_button) = crate::android_git::branch_button(s, p, id) {
            controls = controls.child(branch_button);
        }
        view_frame(p, controls, body)
    } else {
        $&
    }`,
    ],
    // Give the totals a real gap on both sides. Shrink the labels, not the
    // counters or touch targets, when a large diff needs more digits.
    ['.key("narrow-review-header")', "$&\n        .gap(6.0)"],
    [/\.px\(if touch \{ 12\.0 \} else \{ 9\.0 \}\)/g, ".px(if touch { 8.0 } else { 9.0 })"],
    [".gap(20.0)\n        .center_y()", ".gap(8.0)\n        .center_y()"],
    ['.key("open-file")', "$&\n        .shrink()"],
    ['text(t!("ui.sessionReview.openFile")).font(BUTTON).color(p.text)', "$&.truncate().shrink().min_w(0.0)"],
    [
      ".py(if touch { 4.0 } else { 8.0 })\n        .px(12.0)\n        .gap(12.0)",
      ".py(if touch { 4.0 } else { 8.0 })\n        .px(12.0)\n        .gap(6.0)",
    ],
    // A ready background summary can contain just `src/` and no file rows. Wait for
    // the full diff before showing the empty message, and surface a failed read.
    [
      `let msg = match () {
        _ if !sr.load.ready() => t!("plugin.review.loadingChanges"),`,
      `if let Some(why) = sr.load.failed() {
        return col().key("narrow-review-error").w_full().px(8.0).py(8.0)
            .child(text(why.to_owned()).font(UI).color(p.danger).wrap_anywhere());
    }
    let msg = match () {
        _ if sr.needs_full_hydration() => t!("plugin.review.loadingChanges"),`,
    ],
    [
      "else { empty_state(p, sr) }",
      `else if sr.load.no_git() && sr.mode == crate::ChangeMode::Git {
        col().w_full().grow(1.0).center().gap(12.0).px(16.0)
            .child(text(t!("ui.sessionReviewV2.empty.noGit.title")).font(UI_MED).color(p.text).wrap())
            .child(text(t!("ui.sessionReviewV2.empty.noGit.description")).font(UI).color(p.muted).wrap())
            .child(crate::android_git::action(s, p, id))
    } $&`,
    ],
  ])
  patch("plugins/review/panel.js", [
    ["function noGit(env) {", "function noGit(env, doc) {"],
    ["main.push(noGit(env));", "main.push(noGit(env, doc));"],
    [
      /(function noGit\(env, doc\)[\s\S]*?mb: 4,\s*\}\),)/,
      '$&\n            ui.diffView({ diff: doc, mode: "unified", w: "full" }),',
    ],
    ["gap: 16, pad: 24, pb: 160", "gap: 12, pad: 16, pb: 16"],
  ])
  patch("apps/desktop/src/plugin_host/native/diff/ui_view.rs", [
    [
      "let sr = review.session_for(&sid, live_review_base_of(&app.source));",
      `$&
        if is_bundled_review && file.is_none() && sr.is_some_and(|r| r.load.no_git()) {
            return crate::review::android_git::action(app, &pal, &sid);
        }`,
    ],
  ])
  patch("apps/desktop/src/plugin_host/native/diff/versions.rs", [
    [
      /(pub\(crate\) fn (?:narrow|view)_version_impl\(app: &App, session: &str\) -> u64 \{\s*let mut h = std::hash::DefaultHasher::new\(\);)/g,
      "$&\n    app.kernel.slots.get(&crate::review::REVIEW).git_init.hash(&mut h);\n    app.kernel.slots.get(&crate::review::REVIEW).git_history.hash(&mut h);\n    app.kernel.slots.get(&crate::review::REVIEW).git_commit.hash(&mut h);\n    app.kernel.slots.get(&crate::review::REVIEW).git_stage.hash(&mut h);\n    app.kernel.slots.get(&crate::review::REVIEW).git_branch.hash(&mut h);",
    ],
  ])
  patch("features/plugin-boot/src/later.rs", [
    [
      'MOBILE_TAB_BUILTINS: &[&str] = &["review"]',
      'MOBILE_TAB_BUILTINS: &[&str] = &["review", "file", "terminal", "context"]',
    ],
  ])
  patch("features/narrow/src/session.rs", [
    ["{Elevate as _, Pal, kit}", "{Pal, kit}"],
    [".child(location_bar_memo(s, p, id, chrome.hairline))", ""],
    [
      "for v in all.iter().filter(|v| v.kind == Kind::Tab) {",
      "s.location_bar_stamp(id).hash(&mut h);\n    $&",
    ],
    [
      "all.iter().filter(|v| v.kind == Kind::Menu).chain",
      'all.iter().filter(|v| v.kind == Kind::Menu || matches!(v.id.as_str(), "file:main" | "terminal:main" | "context:main")).chain',
    ],
    [/fn location_bar_memo\([^]*?(?=\nfn view\(host:)/, view("session") + "\n"],
    [".min_h(44.0)", ".min_h(32.0)"],
    ["const BACK_H_TOUCH: f32 = 44.0;", "const BACK_H_TOUCH: f32 = 32.0;"],
    [".fill(if p.dark { p.layer1 } else { p.bg_base })\n        .elevate(p.raised)", ".fill(p.layer1)"],
    ...previewMenuEdits,
    ...publicReaderMenuEdits,
  ], chatFindMenu)
  patch("features/narrow/src/lib.rs", [
    ["    pub(crate) pull: sheet::Pull,\n", ""],
    [/    if !open \{\s*narrow\.pull\.clear\([^)]+\);\s*}\n/g, ""],
  ])
  patch("features/narrow/src/sheet.rs", [
    ["Cx, Drag, El, Phase, Tx", "Cx, El, Tx"],
    ["pub(crate) use opencode_ui::sheet::Pull;\n\n", ""],
    [/fn drag_sheet\([^]*/, view("popovers") + "\n"],
  ])
  // Home and Automations are routes without a selected tab. Keep the current
  // route in the memo key too, so changing routes cannot reuse a draft label.
  patch("features/narrow/src/host.rs", [
    ["fn home_shown(&self) -> bool {", "fn automations_shown(&self) -> bool { false }\n    $&"],
  ], chatFindHost)
  patch("apps/desktop/src/shell/narrow.rs", [
    [
      "fn home_shown(&self) -> bool {",
      "fn automations_shown(&self) -> bool { *self.route == Route::Automations }\n\n    $&",
    ],
    // A tab press and a foreground plugin OpenPanel use different entry paths.
    [
      "crate::plugin_host::native::diff::open_review(self, session_id);",
      `if self.composer.focused { self.composer.focused = false; }
            if tx.focused() == Some("prompt") { tx.blur(); }
            $&`,
    ],
    [
      "if placed {\n            if self.narrow_view() != CONVERSATION",
      `if placed {
            if self.narrow_view() == crate::review::REVIEW_KEY && self.composer.focused {
                self.composer.focused = false;
            }
            if self.narrow_view() != CONVERSATION`,
    ],
  ], chatFindApp)
  patch("features/narrow/src/tabs.rs", [
    [
      'None if s.home_shown() => t!("home.title").to_owned(),',
      'None if s.automations_shown() => t!("automations.title").to_owned(),\n        $&',
    ],
    // The project badge is already visible on the session toolbar just below.
    [
      '.child(row().key("avatar").size(16.0, 16.0).center().child(lead))',
      `.children((!s.automations_shown() && (s.narrow_state().width() >= 380.0 || tab.as_ref().is_none_or(|t| t.is_draft)))
            .then(|| row().key("avatar").size(16.0, 16.0).center().child(lead)))`,
    ],
    ["if home { p.text } else { p.faint }", "if home { p.text } else { p.muted }"],
    ["if home { p.icon } else { p.icon_faint }", "if home { p.icon } else { p.icon_muted }"],
    ["s.search_label(), p.faint, p.icon_faint", "s.search_label(), p.muted, p.icon_muted"],
    ['t!("sidebar.settings"), p.faint, p.icon_faint', 't!("sidebar.settings"), p.muted, p.icon_muted'],
    ['t!("sidebar.help"), p.faint, p.icon_faint', 't!("sidebar.help"), p.muted, p.icon_muted'],
    ["icon(&ic::XMARK_SMALL, 16.0).color(p.icon_faint)", "icon(&ic::XMARK_SMALL, 16.0).color(p.icon_muted)"],
    [".px(8.0)\n        .gap(8.0)", ".px(6.0)\n        .gap(5.0)"],
    ["const DRAWER_MT: f32 = 8.0;", "const DRAWER_MT: f32 = 0.0;"],
    ["const DRAWER_GAP: f32 = 8.0;", "const DRAWER_GAP: f32 = 3.0;"],
    [/44\.0/g, "34.0"],
    [/Some\(14\.0\), Some\((pin_end|draft_end)\)/g, "Some(9.0), Some($1)"],
    ["Some(12.0), Some(34.0)", "Some(7.0), Some(34.0)"],
    [
      '.child(text(s.tab_count().to_string()).key("count").font(ROW).color(p.muted));',
      `.child(text(s.tab_count().to_string()).key("count").font(ROW).color(p.muted))
        .child(icon(&ic::CHEVRON_DOWN, 12.0).color(p.icon_muted));`,
    ],
  ])

  // Use the real desktop model preset menu (search, favorites, recent and effort) and the
  // anchored menus for agents and speed. Open the same menu even before the first catalog
  // read: picker_model_opening loads the list, and the header always offers Connect.
  patch("apps/desktop/src/session/composer/pickers/mod.rs", [
    [
      /fn picker_uses_drawer\(&self, kind: Kind\) -> bool \{[^]*?\n    }/,
      "fn picker_uses_drawer(&self, _: Kind) -> bool { false }",
    ],
    [
      /fn picker_model_presets\(&self\) -> bool \{[^]*?\n    }/,
      "fn picker_model_presets(&self) -> bool { true }",
    ],
    [
      /    fn picker_open_unpaid\(&mut self, tx: &mut Tx\) -> bool \{\s*crate::connect::open_unpaid\(self, tx\);\s*true\s*}\n/,
      "",
    ],
    // Recent picks can seed one row before the first live /api/model reply. A
    // restored row alone doesn't mean the server's catalogue has loaded.
    [
      "crate::plugin_host::notify_picker_opening(self, Kind::Model, tx);",
      `$&
        if !self.composer_ext.pickers.models_loaded() || self.composer_ext.pickers.catalog.models.is_empty() {
            self.sync_catalogs(dir);
            return;
        }`,
    ],
    ["if self.composer_ext.pickers.catalog.models.is_empty() || missing_selected {", "if missing_selected {"],
    ["crate::tab_hints::picker_numbers(self)", "false"],
  ])
  // A local server can answer the very first GET before its provider plugins
  // register, including on the default directory, which upstream's Initial
  // confirmation skips. Keep that snapshot provisional. The picker state
  // machine owns the delays, per-directory attempts and SSE invalidations.
  patch("features/connect/src/picker_reads.rs", [
    [
      "fn step_catalog(state: &mut LocationCatalog, event: CatalogEvent<'_>) -> Effects<CatalogEffect> {",
      `fn cold_models(state: &LocationCatalog, list: &StoredList) -> bool {
    state.kind == PickerList::Models && state.projected_cid == 0 && list.is_empty()
}

$&`,
    ],
    [
      "if let Some((stored, canon)) = reply {",
      "if let Some((stored, canon)) = reply && !cold_models(state, &stored) {",
    ],
    [
      "if let Some((stored, canon)) = payload {",
      `$&
                // Confirm at most five times (0.5, 1, 2, 4, 5 s). Honor a genuinely empty
                // catalogue after that, and apply later removals immediately.
                if connected && cold_models(state, &stored) && !matches!(read, PickerRead::Retry(4..)) {
                    effects.push(state.start_fetch(dir, read.failed()));
                    return effects;
                }`,
    ],
    [
      "CatalogEvent::Seed { dir, stored, canon, now } => {",
      `$&
            if cold_models(state, &stored) {
                if !state.is_in_flight(dir) {
                    effects.push(state.start_fetch(dir, PickerRead::Retry(0)));
                }
                return effects;
            }`,
    ],
  ])
  // Anchor to the whole composer on phones, not its last row. This leaves the
  // draft readable while picking an agent or model. Keep the project trigger.
  patch("crates/opencode-pickers/src/view.rs", [
    [
      "pop::place(knobs, menu, anchor, Side::Top, Align::Start, 6.0)",
      `let anchor = if matches!(anchor, "agent" | "model" | "effort" | "speed") && opencode_ui::style::narrow() && rune::memo::layout_size("composer").is_some() {
        "composer"
    } else { anchor };
    pop::place(knobs, menu, anchor, Side::Top, Align::Start, 6.0)`,
    ],
  ])
  patch("crates/opencode-pickers/src/presets/view.rs", [
    [/pub\(super\) fn alt_label\(\)[^]*?\n}\n/, ""],
    [
      "provider: full.and_then(|name| visible_provider(pk, sel, name)),",
      'provider: full.filter(|_| rune::memo::layout_size("zoom").is_none_or(|[w, _]| w >= 480.0)).and_then(|name| visible_provider(pk, sel, name)),',
    ],
    [
      "let menu_w = MENU_W.min((win_w - 16.0).max(280.0));",
      `let [top, right, bottom, left] = opencode_ui::style::safe_area();
    let menu_w = MENU_W.min((win_w - left - right - 16.0).max(1.0));
    let win_h = (win_h - top - bottom.max(opencode_ui::style::keyboard_inset())).max(0.0);`,
    ],
    ["LIST_MAX_H.min(win_h * 0.5).max(120.0)", "LIST_MAX_H.min(win_h * 0.54).max(64.0)"],
    [
      "let anchored = pop::place_pinned(ops.knobs(), surface, &ops.anchor(), ops.presets_side(), Align::Start, 6.0)",
      `let trigger = ops.anchor();
    let anchor = if trigger.as_ref() == Kind::Model.key() && opencode_ui::style::narrow() && rune::memo::layout_size("composer").is_some() {
        "composer"
    } else { trigger.as_ref() };
    let anchored = pop::place_pinned(ops.knobs(), surface, anchor, ops.presets_side(), Align::Start, 6.0)`,
    ],
    [
      "row().w_full().pt(7.0).px(7.0).center_y().child(input)",
      `$&.gap(3.0)
        .children(s.picker_model_actions().into_iter().map(|action| crate::dialog::model_action::<S>(p, action)))`,
    ],
  ])
  patch("crates/opencode-pickers/src/dialog.rs", [
    ["fn model_action<S: PickerHost>", "pub(crate) fn model_action<S: PickerHost>"],
  ])
  // Leave room for model names. OpenCode's free section already labels both the
  // provider and the price. Preserve offers in Favorites, Recent and search results.
  patch("crates/opencode-pickers/src/presets/view/sections.rs", [
    [
      'text(opencode_i18n::t!("dialog.model.empty"))',
      `text(if pk.models_loaded() { opencode_i18n::t!("dialog.model.empty") } else { opencode_i18n::t!("common.loading") })`,
    ],
    ["(!heading.names_provider())", "(!heading.names_provider() && !r.model.free())"],
  ])
  patch("crates/opencode-pickers/src/presets/reorder.rs", [
    ["const ROW_H: f32 = 31.0;", "const ROW_H: f32 = 36.0;"],
  ])
  patch("crates/opencode-pickers/src/presets/view/rows.rs", [
    [
      "if let Some(offer) = d.offer {\n        let mut tag",
      "if let Some(offer) = d.offer.filter(|o| !(o.free && d.r.is_catalog_row() && d.r.model.free())) {\n        let mut tag",
    ],
    [".size(22.0, 22.0)", ".size(32.0, ROW_H)"],
    [".size(44.0, ROW_H)", ".size(if d.drag.is_some() { 54.0 } else { 32.0 }, ROW_H)"],
    ["Some(27.0), None)", "Some(37.0), None)"],
  ])
  // Don't raise the IME until the user taps a search field. With an IME visible
  // keep the scrollable list and its search field inside the unobstructed area.
  patch("crates/opencode-pickers/src/manage.rs", [
    [
      'let mut search = TextEdit::new("");\n        search.focused = true;',
      'let search = TextEdit::new("");',
    ],
  ])
  patch("crates/opencode-pickers/src/manage_ui.rs", [
    [
      'row()\n                        .key("manage-models-header")',
      `if rune::memo::layout_size("zoom").is_some_and(|[w, _]| w < 540.0) {
                        col().items_start().gap(8.0)
                    } else { row() }
                        .key("manage-models-header")${listFocus}`,
    ],
    [
      /col\(\)\s*\.grow\(1\.0\)\s*\.shrink\(\)\s*\.gap\(2\.0\)/,
      "col().w_full().min_w(0.0).shrink().gap(2.0)",
    ],
    [".font(TITLE)", "$&.w_full().wrap()"],
    [".font(DESCRIPTION)", "$&.w_full().wrap()"],
    [
      ".py(48.0)",
      `.pt(12.0 + opencode_ui::style::safe_area()[0])
        .pb(12.0 + opencode_ui::style::safe_area()[2].max(opencode_ui::style::keyboard_inset()))`,
    ],
  ])
  patch("crates/opencode-pickers/src/presets/tune.rs", [
    [/\n +\.help_keys\(vec!\[alt_label\(\).*\)/g, ""],
    ["SMALL_MED, alt_label, offer_tag", "SMALL_MED, offer_tag"],
    [".h(24.0)\n        .px(4.0)", ".h(30.0)\n        .px(3.0)"],
  ])
  patch("crates/opencode-pickers/src/host.rs", [
    ["s.pickers_mut().search.focused = true;", "s.pickers_mut().search.focused = false;"],
    [
      "let used = keys::picker_keys(self, ev, tx);",
      "if was.is_none() || ev.mods.cmd || ev.mods.ctrl || ev.mods.alt { return false; }\n        $&",
    ],
  ])
  patch("apps/desktop/src/shell/view/narrow.rs", [
    [
      "0..=2 => Agent::Name, 3..=5 => Agent::Icon, _ => Agent::Gone",
      "0..=4 => Agent::Name, _ => Agent::Icon",
    ],
    ["model_whole: k < 4", "model_whole: k < 3"],
  ])

  // No Desktop command accelerators on Android. Preserve native text edits, IME actions,
  // terminal input, unmodified menu navigation and the system Back gesture.
  patch("apps/desktop/src/shell/input/keys.rs", [
    [
      /if crate::key_sequence::window_key\(s, ev, tx\) \{\s*return true;\s*}/g,
      `if ev.mods.cmd || ev.mods.ctrl || ev.mods.alt || matches!(ev.key, Key::Command(_)) {
        return false;
    }`,
    ],
    [/crate::tab_hints::key_down\(s, ev, tx\);/g, ""],
    [
      "!is_bare_escape(ev, tx) && !yields_to_layout_text(ev, tx) && crate::shortcuts::run_global(s, ev, tx)",
      '!cfg!(target_os = "android") && $&',
    ],
    ["|| crate::shortcuts::run_window_accelerators(s, ev, tx)", ""],
  ])
  patch("apps/desktop/src/shell/view/composer/keys.rs", [
    [
      "crate::tab_hints::key_down(self, ev, tx);",
      "if ev.mods.cmd || ev.mods.ctrl || ev.mods.alt || matches!(ev.key, Key::Command(_)) { return false; }",
    ],
  ])
  patch("apps/desktop/src/shell/input/key_sequence.rs", [
    [
      "pub(crate) fn field_key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {",
      '$&\n    if cfg!(target_os = "android") { return false; }',
    ],
  ])
  patch("apps/desktop/src/surfaces/terminal/mod.rs", [
    ["self.settings.terminal_leader_key()", "None"],
    [
      "crate::key_sequence::terminal_key(self, ev, tx)",
      'if cfg!(target_os = "android") { TerminalKeyIntercept::Pass } else { $& }',
    ],
  ])
  patch("apps/desktop/src/shell/input/shortcuts.rs", [
    [
      "if with_field_sequence && crate::key_sequence::field_key(s, ev, tx) {",
      'if cfg!(target_os = "android") { return false; }\n    $&',
    ],
  ])
  patch("crates/opencode-ui/src/keymap/sequence.rs", [
    [
      "pub fn label(strokes: &[Chord]) -> String {",
      '$&\n    if cfg!(target_os = "android") { return String::new(); }',
    ],
    [
      "pub fn caps(strokes: &[Chord]) -> Vec<String> {",
      '$&\n    if cfg!(target_os = "android") { return Vec::new(); }',
    ],
  ])
  patch("crates/opencode-ui/src/keymap/base.rs", [
    [
      "pub fn label(chord: Chord) -> String {",
      '$&\n    if cfg!(target_os = "android") { return String::new(); }',
    ],
    [
      "pub fn caps(chord: Chord) -> Vec<String> {",
      '$&\n    if cfg!(target_os = "android") { return Vec::new(); }',
    ],
  ])
  patch("crates/opencode-ui/src/popup/menu.rs", [
    [
      /pub fn keycaps\(mut self, caps: Vec<String>\) -> Item \{[^]*?\n    }/,
      "pub fn keycaps(self, _: Vec<String>) -> Item { self }",
    ],
    [
      /fn shortcut_in\(mut self, keys: String\) -> Item \{[^]*?\n    }/,
      "fn shortcut_in(self, _: String) -> Item { self }",
    ],
  ])
  patch("crates/opencode-ui/src/keycap.rs", [
    [
      "pub fn cap(p: &Pal, label: &str, size: Size, tone: Tone) -> El {",
      '$&\n    if cfg!(target_os = "android") { return rune::el().size(0.0, 0.0); }',
    ],
    [
      "let mut iter = caps.into_iter();",
      'if cfg!(target_os = "android") { return rune::el().size(0.0, 0.0); }\n    $&',
    ],
  ])
  adapt("features/settings/src/shell.rs", narrowProjectSettings)
  patch("features/settings/src/pages/route.rs", [
    ['"shortcuts" | "keybinds" => Page::Shortcuts,', '"shortcuts" | "keybinds" => Page::General,'],
  ])
  patch("features/settings/src/search/mod.rs", [["append_shortcut_entries(s, &mut out);", ""]])
}
