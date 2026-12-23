import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { phoneLayout } from "../scripts/phone-layout"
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
  expect(picker).toContain("fn picker_uses_drawer(&self, _: Kind) -> bool { false }")
  expect(files.get("apps/desktop/src/shell/input/keys.rs")).not.toContain("key_sequence::window_key(")
  expect(files.get("features/settings/src/shell.rs")).not.toContain("Page::Notifications, Page::Shortcuts]")
})
