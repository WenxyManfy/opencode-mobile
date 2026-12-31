import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { phoneLayout } from "../scripts/phone-layout"
import { root } from "../scripts/native"

const desktop = join(root, "upstream/opencode/packages/desktop")
const sourcePath = "features/connect/src/steps/mod.rs"
function source() {
  const original = readFileSync(join(desktop, sourcePath), "utf8")
  let adapted = original
  phoneLayout((path, change) => {
    if (path === sourcePath) adapted = change(adapted)
  })
  return { original, adapted }
}

// Use the pinned Console sign-in view and the real long Russian labels, not live OAuth.
// This is an adapter/layout-contract test, not a rendered Android screenshot.
test("360pt Android device sign-in uses a vertical action group for long localized labels", () => {
  const { adapted } = source()
  const labels = Object.assign(
    {},
    JSON.parse(readFileSync(join(desktop, "crates/opencode-i18n/locales/official/ru.json"), "utf8")),
    JSON.parse(readFileSync(join(desktop, "crates/opencode-i18n/locales/fill/ru.json"), "utf8")),
  )
  const copy = labels["provider.connect.console.copyLink"]
  const open = labels["provider.connect.console.openBrowserAgain"]
  const waiting = labels["provider.connect.console.waiting"]
  expect([copy, open, waiting].every((label) => typeof label === "string" && label.length >= 20)).toBe(true)

  const compact = adapted.match(/let compact = cfg!\(target_os = "android"\) && rune::memo::layout_size\("zoom"\)\.is_none_or\(\|\[width, _\]\| width < (\d+\.\d+)\);/)
  expect(compact).not.toBeNull()
  const limit = Number(compact![1])
  // Model the emitted predicate on representative viewport fixtures. Missing layout
  // size at first Android dialog mount uses the compact path via is_none_or.
  const layout = (android: boolean, width?: number) => android && (width === undefined || width < limit)
  expect(layout(true, 360)).toBe(true)
  expect(layout(true, 390)).toBe(true)
  expect(layout(true)).toBe(true)
  expect(layout(true, 844)).toBe(false)
  expect(layout(false, 360)).toBe(false)
  expect(layout(false)).toBe(false)

  const actions = adapted.match(/let actions = if compact \{([^]*?)\} else \{([^]*?)\};/)
  expect(actions).not.toBeNull()
  const narrow = actions![1]
  expect(narrow).toContain('col().key("console-actions").w_full()')
  expect(narrow).toContain(".child(copy_btn.w_full())")
  expect(narrow).toContain(".child(open_btn.w_full())")
  expect(narrow).toContain(".child(auth::wait_button(p, waiting).w_full())")
  expect(narrow).not.toContain("spacer()")
  // The dialog already wraps its body in a vertical scroller; stacking must remain
  // reachable in a short landscape window or with large Android font settings.
  expect(adapted).toContain('scroller("connect-content")')
})

test("desktop device sign-in retains its existing row and both original actions", () => {
  const { original, adapted } = source()
  const before = original.match(/let actions = (row\(\)\s*\.key\("console-actions"\)[^]*?\.child\(auth::wait_button\(p, waiting\)\));/)
  const after = adapted.match(/let actions = if compact \{([^]*?)\} else \{([^]*?)\};/)
  expect(before).not.toBeNull()
  expect(after).not.toBeNull()
  const normalized = (s: string) => s.replace(/\s+/g, " ").trim()
  expect(normalized(after![2])).toBe(normalized(before![1]))
  const originalHandlers = original.slice(original.indexOf("fn console_sign_in"), original.indexOf("fn build_console_sign_in_layout"))
  const adaptedHandlers = adapted.slice(adapted.indexOf("fn console_sign_in"), adapted.indexOf("fn build_console_sign_in_layout"))
  expect(adaptedHandlers).toBe(originalHandlers)
  expect(adaptedHandlers).toContain('key("console-copy-link")')
  expect(adaptedHandlers).toContain('key("console-open-browser")')
})
