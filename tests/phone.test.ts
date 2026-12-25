import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { phoneLayout } from "../scripts/phone-layout"
import { documents } from "../scripts/documents"
import { wordmark } from "../scripts/dex"
import { root } from "../scripts/native"

test("Desktop's eight wordmark paths keep their individual contours", () => {
  const source = wordmark()
  expect(source.match(/Path\(\).apply/g)).toHaveLength(8)
  expect(source.match(/moveTo\(/g)).toHaveLength(15)
  expect(source.match(/close\(\)/g)).toHaveLength(15)
  expect(source).toContain("moveTo(18f, 12f); lineTo(6f, 12f); lineTo(6f, 30f)")
  expect(source).toContain("lineTo(198f, 0f); lineTo(204f, 0f)")
})

test("Android view edits apply once per file to the pinned Desktop", () => {
  const files = new Map<string, string>()
  phoneLayout((path, change) => {
    expect(files.has(path)).toBe(false)
    const original = readFileSync(join(root, "upstream/opencode/packages/desktop", path), "utf8")
    const adapted = change(original)
    expect(adapted !== original).toBe(true)
    files.set(path, adapted)
  })
  expect(files.get("features/narrow/src/sheet.rs")).toContain(".anchored_fit(")
  expect(files.get("features/narrow/src/sheet.rs")).not.toContain("draggable_sheet(")
  expect(files.get("features/narrow/src/tabs.rs")).toContain(
    's.automations_shown() => t!("automations.title")',
  )
  expect(files.get("apps/desktop/src/shell/view/titlebar.rs")).toContain("s.automations_shown(),")
  const folder = files.get("features/projects/src/remote_picker/view.rs")!
  expect(folder).toContain('key("directory-picker-zip")')
  expect(folder).toContain("if o.local_zip()")
  expect(folder).toContain("PickerAction::ImportZip => s.import_project_zip(tx)")
  expect(files.get("features/review/src/lib.rs")).toContain('key("android-git-init")')
  expect(files.get("features/review/src/engine.rs")).toContain("server.android_init_git(")
  const vcs = readFileSync(join(root, "android/phone/vcs_client.rs"), "utf8")
  expect(vcs.match(/"POST"/g)).toHaveLength(1)
  expect(vcs).toContain("/api/vcs/init?{query}")
  expect(vcs).toContain("/api/vcs?{query}")
  expect(vcs).toContain('info.provider.as_deref() == Some("git")')
  expect(files.get("features/review/src/mobile/mod.rs")).toContain("crate::android_git::action(s, p, id)")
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
