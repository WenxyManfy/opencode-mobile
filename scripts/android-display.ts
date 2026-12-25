// Exercise the installed Desktop window. No taps: keep the session or settings page chosen by the tester.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { basename, join } from "node:path"
import { emulator } from "./emulator"
import { sha, work } from "./tools"

const { shell, capture, verifyInstalled, digest, serial, api } = await emulator("app")
verifyInstalled()
const checkIME = Bun.argv.includes("--hidden-ime")
const visible: string[] = []
function keyboardShown() {
  const state = shell("dumpsys", "input_method").match(/\bmInputShown=(true|false)\b/)?.[1]
  assert.ok(state, "Android did not report the keyboard state")
  return state === "true"
}
const wm = (...args: string[]) => shell("wm", ...args)
const pid = () => shell("pidof", "dev.ocmobile.app.preview")
const desktop = pid()
assert.match(desktop, /^\d+$/)
function foreground() {
  assert.equal(pid(), desktop, "Desktop process changed")
  assert.match(
    shell("dumpsys", "activity", "activities"),
    /ResumedActivity.*dev\.ocmobile\.app\.preview\/\.DesktopActivity/,
  )
}
foreground()
if (checkIME) assert.ok(!keyboardShown(), "Dismiss the keyboard before testing rotation")
// Never replace a custom size, density or rotation chosen by the user.
const size = wm("size").match(/^Physical size: (\d+)x(\d+)$/)
const density = wm("density").match(/^Physical density: (\d+)$/)
assert.ok(
  size && density && Number(size[1]) < Number(size[2]),
  "Use a portrait emulator with default display settings",
)
assert.equal(wm("user-rotation"), "free", "Enable automatic rotation on the emulator")
const dir = mkdtempSync(join(work, `display-${serial}-`))
const frames: { file: string; width: number; height: number; dpi: number; sha256: string }[] = []
async function record(label: string, w: number, h: number, dpi: number) {
  foreground()
  // Discard the transition frame. Keep the last of a bounded sequence if the cursor is blinking.
  let previous = ""
  for (let i = 0; i < 4; i++) {
    const { target, width, height } = await capture(label, dir)
    const sha256 = await sha(target)
    if (i === 3 || (i >= 2 && previous === sha256 && width === w && height === h)) {
      assert.deepEqual([width, height], [w, h], `Unexpected display size: ${label}`)
      frames.push({ file: basename(target), width, height, dpi, sha256 })
      console.log(`${label}: ${width} × ${height} px, ${dpi} dpi`)
      break
    }
    previous = sha256
  }
  foreground()
  if (checkIME && keyboardShown()) visible.push(label)
}

try {
  wm("user-rotation", "lock", "0")
  wm("density", "240")
  wm("size", "780x1688")
  await record("scale-150", 780, 1688, 240)
  wm("density", "320")
  await record("scale-200", 780, 1688, 320)
  assert.notEqual(frames[0].sha256, frames[1].sha256, "No visible change after a density-only update")
  wm("density", "240")
  wm("size", "585x1266")
  await record("phone", 585, 1266, 240)
  wm("user-rotation", "lock", "1")
  await record("rotated", 1266, 585, 240)
  wm("size", "900x1500")
  await record("tablet", 1500, 900, 240)
} finally {
  // Attempt every reset even if one of them fails.
  try {
    wm("density", "reset")
  } finally {
    try {
      wm("size", "reset")
    } finally {
      wm("user-rotation", "free")
    }
  }
}
assert.equal(wm("size"), size[0])
assert.equal(wm("density"), density[0])
assert.equal(wm("user-rotation"), "free")
await record("portrait", Number(size[1]), Number(size[2]), Number(density[1]))
await Bun.write(
  join(dir, "display.json"),
  JSON.stringify({ serial, api, apk: digest, frames }, null, 2) + "\n",
)
console.log(`Same Desktop process throughout; inspect the six screenshots in ${dir}`)
if (checkIME) {
  assert.deepEqual(visible, [], "The dismissed keyboard reopened during display changes")
  console.log("Keyboard stayed hidden in all six display configurations")
}
