import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { phoneLayout } from "../scripts/phone-layout"
import { taskLinks } from "../scripts/task-links"
import { touchFixes } from "../scripts/touch-fixes"
import { mobileLocale } from "../scripts/mobile-locale"
import { mobileAttachments } from "../scripts/mobile-attachments"
import { documents } from "../scripts/documents"
import { preserveHiddenKeyboard, wordmark } from "../scripts/dex"
import { root } from "../scripts/native"
import { kotlin } from "../scripts/tools"

test("Desktop's eight wordmark paths keep their individual contours", () => {
  const source = wordmark()
  expect(source.match(/Path\(\).apply/g)).toHaveLength(8)
  expect(source.match(/moveTo\(/g)).toHaveLength(15)
  expect(source.match(/close\(\)/g)).toHaveLength(15)
  expect(source).toContain("moveTo(18f, 12f); lineTo(6f, 12f); lineTo(6f, 30f)")
  expect(source).toContain("lineTo(198f, 0f); lineTo(204f, 0f)")
})

test("rotation respects a dismissed keyboard and a new tap can show it again", () => {
  const view = preserveHiddenKeyboard(readFileSync(join(kotlin, "dev/rune/RuneView.kt"), "utf8"))
  expect(view).toContain("newConfig.orientation != screenOrientation")
  expect(view).toContain("rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == false")
  expect(view).toContain("MotionEvent.ACTION_DOWN) keyboardDisplay = KeyboardDisplay.FollowFocus")
  expect(view).toContain("KeyboardDisplay.FollowFocus && !imm.showSoftInput(this, 0)")
  expect(view).toContain("accessibilityManager?.isTouchExplorationEnabled != true")
})

// Exercise the adapter on the pinned file, including paths not yet patched by phoneLayout.
function phoneSource(path: string) {
  let src = readFileSync(join(root, "upstream/opencode/packages/desktop", path), "utf8")
  phoneLayout((file, change) => {
    if (file === path) src = change(src)
  })
  return src
}

test("switching search tabs by touch does not request the keyboard; keyboard navigation still does", () => {
  const tabs = phoneSource("features/switcher/src/tabs.rs")
  expect(tabs.match(/.*tx\.focus\("switcher-input".*/)?.[0].trim()).toBe(
    'if tx.by_keys() { tx.focus("switcher-input", false); }',
  )
  expect(phoneSource("features/switcher/src/view/tabs.rs")).toContain(".preserve_focus_on_press(true)")
  expect(phoneSource("features/switcher/src/actions.rs")).toContain("if !was_open { sw.search.focused = false; }")
})

test("the project filter preserves editing across query replacement without focusing a dormant search", () => {
  const scope = phoneSource("features/switcher/src/scope.rs")
  const edit = scope.slice(scope.indexOf("fn set_input("), scope.indexOf("fn reset_list("))
  expect(edit).toContain("let focused = sw.search.focused;")
  expect(edit).toContain("sw.search.focused = focused;")
  expect(scope).not.toContain("sw.search.focused = true;")
  expect(scope).toContain('if tx.by_keys() { tx.focus("switcher-input", false); }')
  expect(scope).toContain('tx.scroll_to_y("switcher-scroll", 0.0)')
})

test("worktree drill and Back restore the active row without forcing the project keyboard", () => {
  const project = phoneSource("features/switcher/src/project/mod.rs")
  const focus = project.slice(project.indexOf("location::Effect::Focus(lit)"), project.indexOf("location::Effect::Close =>"))
  expect(focus).toContain('ps.search.focused = tx.by_keys() || tx.focused() == Some("project-switcher-input");')
  expect(focus).toContain("Some(key) => open.active.set(key)")
  expect(focus).toContain("None => open.active.clear()")
  expect(project).not.toContain("ps.search.focused = true;")
  expect(project).toContain("ps.search.focus = query.len();")
})

for (const path of ["features/switcher/src/view.rs", "features/switcher/src/project/view.rs"]) {
  test(`${path} sizes its results and modal from the same keyboard-free window`, () => {
    const view = phoneSource(path)
    expect(view.match(/let win = [^;]+;/)?.[0]).toBe("let win = opencode_ui::widgets::dialog_window(cx, s.zoom());")
    expect(view).toContain("if ime && win[1] < 480.0 { DialogSize::Fullscreen } else { DialogSize::Large }")
    expect(view).toContain("size.height(win[1])")
    expect(view).toContain("p, size, win,")
  })
}

test("a wide folder picker can scroll past the tree to its actions above a landscape IME", () => {
  const folder = phoneSource("features/projects/src/remote_picker/view.rs")
  // These two emitted Rust comparisons also work as JS; use the actual adapter output, not a copy.
  const compact = folder.match(/let compact = (.*);/)![1]
  const short = folder.match(/let short = (.*);/)![1]
  for (const [width, height, ime, expected] of [
    [800, 156, true, true],
    [800, 360, false, false],
    [390, 410, false, true],
    [800, 480, true, false],
  ] as const) {
    expect(runInNewContext(`let compact = ${compact}; ${short}`, { window: [width, height], ime })).toBe(expected)
  }
  expect(folder).toContain("opencode_ui::style::keyboard_inset() > 0.0 || opencode_ui::style::keyboard_resizes_viewport()")
  expect(folder).toContain("if short { chips.scroll_x() }")
  expect(folder).toContain('key("directory-picker-scroll").max_h(size.height(window[1]))')
  expect(folder).toContain("size, Fit::Content, window, card)")
})

test("the narrow location trigger keeps both ends of project and worktree names and its full accessible label", () => {
  const location = phoneSource("apps/desktop/src/shell/view/location.rs")
  expect(location.match(/fit_name\(text\(.*?\.key\("location-(?:project|worktree)"\)/g) ?? []).toHaveLength(2)
  expect(location).toContain("if s.narrow() { label.truncate_middle() } else { label.single_line() }")
  expect(location).toContain(".label(label.into_owned())")
  expect(location).toContain(".menu_button(TRIGGER,")
})

test("the Android session tabs rove independently of the project and do not open More on arrow focus", () => {
  const view = phoneSource("features/narrow/src/session.rs")
  const bar = view.slice(view.indexOf("fn tabs<"), view.indexOf("fn view(host:"))
  expect(bar).toMatch(/\.role\("tablist"\)\s*\.focus_group\(\)/)
  expect(bar).toMatch(/s\.location_trigger\(p, id\)[\s\S]*?\.map\(\|t\| t\.focus_group_item\(false\)/)
  expect(bar).toContain('.role("tab")')
  expect(bar).toContain(".focus_selected(selected)")
  const more = bar.slice(bar.indexOf('"narrow-view-more"'))
  expect(more).toContain(".no_focus_follows()")
  expect(more).toContain("MoreEvent::Open")
})

test("2.7 scoped pickers keep their new header anchor while composer pickers remain mobile-friendly", () => {
  const view = phoneSource("crates/opencode-pickers/src/view.rs")
  expect(view).toContain('matches!(anchor, "agent" | "model" | "effort" | "speed")')
  expect(view).toContain('} else { anchor };')
  expect(view).toContain('finish_picker_menu(s.knobs(), p, &s.picker_anchor(kind),')
  const presets = phoneSource("crates/opencode-pickers/src/presets/view.rs")
  expect(presets).toContain("let trigger = ops.anchor();")
  expect(presets).toContain("trigger.as_ref() == Kind::Model.key()")
  expect(presets).toContain("} else { trigger.as_ref() };")
})

test("local Git history uses the existing off-thread Review job and memo invalidation", () => {
  const review = phoneSource("features/review/src/lib.rs")
  expect(review).toContain("pub git_history: android_git::History")
  expect(review).toContain("git_history: android_git::History::default()")
  expect(review).toContain("ReadGitHistory { session_id: String, base: String, dir: String, generation: u64 }")
  const engine = phoneSource("features/review/src/engine.rs")
  expect(engine).toContain("let result = crate::android_git::read_history(server, &base, &dir);")
  expect(engine).toContain("crate::android_git::history_completed(host, &session_id, &base, &dir, generation, result, tx)")
  const view = phoneSource("features/review/src/mobile/mod.rs")
  expect(view).toContain("if let Some(history_button) = crate::android_git::history_button(s, p, id)")
  const historyView = "return view_frame(p, col().w_full().child(back), history);"
  expect(view).toContain("if let Some(history) = crate::android_git::history_panel(s, p, id)")
  expect(view).toContain(historyView)
  expect(view.indexOf(historyView)).toBeLessThan(view.indexOf("let toggle = has.then("))
  expect(view.indexOf(historyView)).toBeLessThan(view.indexOf("let body = if has"))
  expect(view).not.toContain("history_panel(s, p, id).unwrap_or(body)")
  expect(view).toContain("} else {\n        view_frame(p, head, body)")
  const versions = phoneSource("apps/desktop/src/plugin_host/native/diff/versions.rs")
  expect(versions.match(/\.git_history\.hash\(&mut h\)/g)).toHaveLength(2)
})

test("Android view edits apply once per file to the pinned Desktop", () => {
  const files = new Map<string, string>()
  const mobile = (path: string, change: (src: string) => string) => {
    expect(files.has(path)).toBe(false)
    const original = readFileSync(join(root, "upstream/opencode/packages/desktop", path), "utf8")
    const adapted = change(original)
    expect(adapted !== original).toBe(true)
    files.set(path, adapted)
  }
  phoneLayout(mobileLocale(touchFixes(mobile)))
  taskLinks(mobile)
  mobileAttachments(mobile)
  const links = files.get("apps/desktop/src/workspace/system/deep_links/session.rs")!
  expect(links).toContain('strip_prefix("android-local:")')
  expect(links).toContain("keys.retain(|(_, server)| Some(server.base.as_str()) == endpoint.as_deref())")
  expect(links).toContain("s.select_narrow_view(&session_id, crate::narrow::CONVERSATION, tx)")
  const prefs = files.get("features/session-menu/src/preferences.rs")!
  expect(prefs).toContain("pub fn android_muted(endpoint: &str)")
  expect(prefs).toContain("server == ServerKey::SIDECAR || server == endpoint")
  const ru = JSON.parse(files.get("crates/opencode-i18n/locales/rune/ru.json")!)
  expect(ru["rune.permission.edit"]).toBe("Изменить этот файл?")
  expect(ru["rune.permission.tool"]).toContain("{{action}}")
  expect(files.get("features/composer-input/src/attachments/transfer.rs")).toContain("MAX_BYTES as u64 + 1")
  expect(files.get("features/composer-input/src/attachments/handles.rs")).toContain("n != bytes.len() as u64")
  expect(files.get("crates/opencode-kit/src/client/upload.rs")).toContain("let name = document_name(name)")
  expect(files.get("features/narrow/src/sheet.rs")).toContain(".anchored_fit(")
  expect(files.get("features/narrow/src/sheet.rs")).not.toContain("draggable_sheet(")
  expect(files.get("features/narrow/src/tabs.rs")).toContain(
    's.automations_shown() => t!("automations.title")',
  )
  expect(files.get("apps/desktop/src/shell/view/titlebar.rs")).toContain("s.automations_shown(),")
  expect(files.get("apps/desktop/src/shell/view/titlebar/band.rs")).toContain("s.narrow_state().width() < 380.0")
  expect(files.get("features/narrow/src/session.rs")).toContain('t!("ui.sessionReview.title.git")')
  const label = files.get("crates/session-view/src/activity/label.rs")!
  expect(label).toContain('matches!(t.name, "patch" | "apply_patch")')
  expect(label).toContain('clause("pending-patch", None, t!("ui.tool.patch").to_owned())')
  expect(files.get("features/tips/src/queue.rs")).toContain(
    'Tip::Browse => !cfg!(target_os = "android") && !installed.browse',
  )
  const permission = files.get("crates/session-view/src/dock/permission.rs")!
  expect(permission).toContain(
    'let main = answer("perm-once", t!("ui.permission.allowOnce"), Variant::Submit, "once");',
  )
  expect(permission).not.toContain('answer("perm-always"')
  expect(permission).toContain('answer("perm-deny", t!("ui.permission.deny"), Variant::Neutral, "reject")')
  expect(permission).toContain("let approve = if !can_save {")
  const menu = files.get("apps/desktop/src/session/timeline/permission/mod.rs")!
  expect(menu).toContain('Item::new("always", t!("ui.permission.allowAlways"))')
  expect(menu).toContain(
    "if let Some(decision) = picked && matches_dock(s, &id, &server, session.as_deref())",
  )
  const folder = files.get("features/projects/src/remote_picker/view.rs")!
  expect(folder).toContain('key("directory-picker-zip")')
  expect(folder).toContain('key("directory-picker-zip-error")')
  const policy = files.get("crates/browser-policy/src/local_fs/unix.rs")!
  expect(policy).toContain("let anchor = home.as_deref()")
  expect(policy).toContain("walked[anchor.len()..]")
  expect(policy).toContain("libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_DIRECTORY")
  expect(folder).toContain("wire_nav_btn(chip, to).build(k).shrink().min_w(0.0)")
  expect(folder).toContain("let window = ops.window(host.zoom())")
  expect(folder).toContain("let compact = window[0] < 480.0")
  expect(folder).toContain("if compact { (header.center_y().gap(12.0).child(zip), path) }")
  expect(folder).toContain("ops.wire_nav_btn(entry, path).build(k).focus_default(p).min_w(0.0)")
  expect(folder).toContain("if compact { nav = nav.scroll_x(); }")
  expect(folder).toContain('key("directory-picker-selection-scroll")')
  expect(folder).toContain("text(super::display(&dir, &o.home))")
  expect(folder).toContain(".dir(Direction::Ltr).font(UI).color(p.muted).wrap_anywhere()")
  expect(folder).toContain("stick_bottom: true")
  expect(folder).toContain("chosen = chosen.help(full)")
  expect(files.get("apps/desktop/src/workspace/lifecycle/launch/onboarding.rs")).toContain(
    'join("projects/Workspace")',
  )
  expect(folder).toContain("if o.local_zip()")
  expect(folder).toContain("PickerAction::ImportZip => s.import_project_zip(tx)")
  const inventory = files.get("apps/desktop/src/plugin_host/runtime/sidecar/fetch.rs")!
  expect(inventory).toContain("if is_local && server.android_embedded()")
  expect(inventory).toContain('join("projects/Workspace")')
  expect(inventory).toContain("if home_dir.as_deref() == Some(dir.as_str()) { continue; }")
  const http = files.get("crates/opencode-kit/src/client/http/native.rs")!
  expect(http).toContain('if method == "GET" { timeout.map(|t| self.android_read_timeout(path, t)) }')
  expect(http).toContain("remaining <= normal || !self.android_embedded()")
  const pty = files.get("crates/opencode-kit/src/persistent_pty.rs")!
  expect(pty).toContain("self.terminal_create_boxed(session_id, input, Duration::from_secs(15)).await")
  expect(pty.match(/write_within\("POST", &path, Some\(body\), timeout\)/g)).toHaveLength(1)
  expect(files.get("features/terminal-surface/src/calls.rs")).toContain(
    "srv.terminal_create_boxed(session, &create, timeout)",
  )
  const calls = files.get("features/terminal-surface/src/calls.rs")!
  expect(calls.match(/map_err\(\|e\| terminal_error\(srv, e\)\)/g)).toHaveLength(2)
  expect(calls).toContain("!srv.android_embedded() || !error.transient()")
  expect(calls).toContain("if !inline {")
  expect(calls).toContain("previous_ended = !order.is_empty() && have.is_empty()")
  expect(calls).toContain(
    "result.as_ref().is_ok_and(|list| !list.iter().any(|t| t.status == PtyStatus::Running))",
  )
  expect(calls).toContain("ops::active_terminal_workspace_key(host).as_deref() == Some(ws_key)")
  const rewind = files.get("apps/desktop/src/session/timeline/rewind.rs")!
  expect(rewind).toContain('if ty == "session.revert.staged"')
  expect(rewind).toContain("undo.session != sid || undo.server != s.rewind_server()")
  expect(rewind).toContain('let Some(files) = revert["files"].as_array() else { return }')
  expect(rewind).toContain("status_toast::update_id(s, updated.id, updated,")
  expect(rewind).toContain("let focused = self.composer.focused;")
  expect(rewind).toContain("Список файлов пуст. Проверьте правки на диске.")
  const toast = files.get("crates/opencode-ui/src/toast/view.rs")!
  expect(toast).toContain("crate::style::safe_area()[2].max(crate::style::keyboard_inset())")
  expect(toast).toContain("bottom.max(floor + height + 8.0).min(room)")
  expect(rewind).not.toContain("let focused = self.composer.focused ||")
  expect(files.get("features/history/src/rewind/mod.rs")).toContain(
    "*attempt == undo.attempt && message == target && revert.expected().is_none()",
  )
  expect(files.get("apps/desktop/src/shell/chrome/status_toast.rs")).toContain("Возврат к сообщению")
  expect(files.get("apps/desktop/src/shell/chrome/status_toast.rs")).toContain("rewind::TIMEOUT_SECS + DURATION")
  expect(files.get("apps/desktop/src/shell/chrome/status_toast.rs")).toContain('opencode_i18n::t!("common.loading")')
  const narrowTerminal = files.get("features/terminal-surface/src/narrow.rs")!
  expect(narrowTerminal).toContain("ops.failed_pane(p, &state.wk, size)")
  expect(narrowTerminal).toContain("grid::render_narrow_terminal_pane(self, p, wk, None, size,")
  expect(narrowTerminal).not.toContain(".help_keys(")
  expect(files.get("features/terminal-surface/src/grid/shell.rs")).toContain(
    "text(d.to_owned()).font(UI_SMALL).color(p.faint).w_full().wrap()",
  )
  expect(files.get("features/review/src/lib.rs")).toContain('key("android-git-init")')
  expect(files.get("features/review/src/engine.rs")).toContain("server.android_init_git(")
  const changes = files.get("crates/opencode-code-view/src/data/review.rs")!
  expect(changes).toContain("scope == ReviewFetchScope::Full && server.android_embedded()")
  expect(changes.match(/&untracked=\{untracked\}&context=/g)).toHaveLength(2)
  expect(files.get("features/review/src/focus.rs")).toContain("!sr.narrow.is_open(path)")
  expect(files.get("features/review/src/focus.rs")).toContain(
    "crate::mobile::reveal_file(sr, path, wrap, tx)",
  )
  const flat = files.get("features/review/src/mobile/flat.rs")!
  expect(flat).toContain("match NarrowMode::for_session(wrap, sr)")
  expect(flat).toContain('with_row_key(b"nr:h:", &encode_file_key(path), Some(density)')
  expect(flat).toContain('tx.scroll_key_to(format!("narrow-review-item-{path}"), 0.0)')
  expect(files.get("apps/desktop/src/plugin_host/native/diff.rs")).toContain("sr.defer_focus(path, None,")
  const vcs = readFileSync(join(root, "android/phone/vcs_client.rs"), "utf8")
  expect(vcs.match(/"POST"/g)).toHaveLength(1)
  expect(vcs).toContain("/api/vcs/init?{query}")
  expect(vcs).toContain("/api/vcs?{query}")
  expect(vcs).toContain('info.provider.as_deref() == Some("git")')
  expect(files.get("features/review/src/mobile/mod.rs")).toContain("crate::android_git::action(s, p, id)")
  const review = files.get("features/review/src/mobile/mod.rs")!
  expect(review).toContain('sr.needs_full_hydration() => t!("plugin.review.loadingChanges")')
  expect(review).toContain("sr.load.failed()")
  expect(files.get("plugins/review/panel.js")).toContain("main.push(noGit(env, doc))")
  expect(
    files.get("apps/desktop/src/plugin_host/native/diff/versions.rs")?.match(/git_init.hash/g),
  ).toHaveLength(2)
  for (const path of [
    "crates/opencode-pickers/src/manage_ui.rs",
    "features/connect/src/view.rs",
    "features/switcher/src/view.rs",
    "features/switcher/src/project/view.rs",
  ]) {
    expect(files.get(path)).toContain(".tab_index(-1).no_focus_ring().autofocus()")
  }
  for (const id of ["file", "context", "terminal"]) {
    expect(files.get(`plugins/${id}/init.js`)).toMatch(/mobile: \{ title: .*kind: "tab"/)
    expect(files.get("features/plugin-boot/src/later.rs")).toMatch(
      new RegExp(`MOBILE_TAB_BUILTINS: .*"${id}"`),
    )
  }
  expect(files.get("crates/opencode-pickers/src/presets/view.rs")).toContain("picker_model_actions()")
  const picker = files.get("apps/desktop/src/session/composer/pickers/mod.rs")
  expect(picker).toContain("fn picker_model_presets(&self) -> bool { true }")
  expect(picker).not.toContain("open_unpaid(")
  expect(picker).toContain("self.sync_catalogs(dir);")
  expect(picker).toContain("!self.composer_ext.pickers.models_loaded()")
  const reads = files.get("features/connect/src/picker_reads.rs")!
  expect(reads.match(/cold_models\(state, &stored\)/g)).toHaveLength(3)
  expect(reads).toContain("state.kind == PickerList::Models && state.projected_cid == 0 && list.is_empty()")
  expect(reads).toContain("!matches!(read, PickerRead::Retry(4..))")
  expect(files.get("crates/opencode-pickers/src/host.rs")).not.toContain(
    "s.pickers_mut().search.focused = true;",
  )
  expect(files.get("crates/opencode-pickers/src/manage.rs")).not.toContain("search.focused = true;")
  expect(picker).toContain("fn picker_uses_drawer(&self, _: Kind) -> bool { false }")
  expect(files.get("apps/desktop/src/shell/input/keys.rs")).not.toContain("key_sequence::window_key(")
  expect(files.get("features/settings/src/shell.rs")).not.toContain("Page::Notifications, Page::Shortcuts]")
})

test("ZIP import is limited to the local service and stays bound to the originating folder picker", () => {
  const files = new Map<string, string>()
  documents((path, change) => {
    files.set(path, change(readFileSync(join(root, "upstream/opencode/packages/desktop", path), "utf8")))
  })
  const picker = files.get("features/projects/src/remote_picker/mod.rs")!
  expect(picker.match(/zip: Archive::Ready/g)).toHaveLength(2)
  expect(picker).toContain('std::env::var("OPENCODE_SERVER_URL")')
  expect(picker).toContain("std::sync::Arc::ptr_eq(t, token)")
  expect(picker).toContain('format!("{home}/projects")')
  expect(picker).toContain("o.home = home.clone()")
  expect(picker).toContain("error.map_or(Archive::Ready, Archive::Failed)")
  expect(picker).toContain('self.input.focused = !cfg!(target_os = "android")')
  expect(files.get("features/projects/src/host.rs")).toContain("fn import_project_zip(")
  expect(files.get("apps/desktop/src/workspace/projects.rs")).toContain(
    "crate::android::import_zip(self, tx)",
  )
})

test("the Android context panel retries a transient read once and keeps client errors local", async () => {
  const path = "plugins/context/analyze.js"
  const original = readFileSync(join(root, "upstream/opencode/packages/desktop", path), "utf8")
  let src = ""
  phoneLayout((file, change) => {
    if (file === path) src = change(original)
  })
  for (const [statuses, expected] of [
    [[0, 200], "ready"],
    [[503, 503, 200], "error"],
    [[404, 200], "error"],
  ] as const) {
    let reads = 0
    const tasks: Promise<void>[] = []
    const panel = runInNewContext(src + "\nmodule.exports", {
      module: {},
      task: { spawn: (work: () => Promise<void>) => tasks.push(work()) },
    })
    const env = {
      Server: {
        async RequestAsync() {
          const status = statuses[reads++]
          if (status === 0) throw Error("local transport unavailable")
          return { status, ok: status === 200, json: { data: { buckets: [] } } }
        },
      },
      refresh() {},
    }
    const db: Record<string, { kind: string; reason?: string }> = {}
    panel.load(env, db, "fixture", null)
    await Promise.all(tasks)
    expect(reads).toBe(statuses[0] === 404 ? 1 : 2)
    expect(db.fixture.kind).toBe(expected)
    if (expected === "error") expect(db.fixture.reason).toBe("rawModal.error.requestFailed")
  }
})
