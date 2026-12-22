import { mkdtempSync, rmSync, copyFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { bundle, entry } from "./bundle"
import { scratch } from "./tools"
import assert from "node:assert/strict"

await bundle()
const home = mkdtempSync(join(scratch, "ocmobile-"))
try {
  const script = join(home, "runtime.mjs")
  copyFileSync(entry, script)
  const run = (...commands: object[]) => {
    const p = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", script], {
      stdin: Buffer.from(commands.map((x) => JSON.stringify(x) + "\n").join("")),
      cwd: home,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        USERPROFILE: home,
        HOME: home,
        OCM_HOME: home,
        TEMP: home,
        TMP: home,
        LOCALAPPDATA: home,
        APPDATA: home,
        XDG_DATA_HOME: home,
        XDG_STATE_HOME: home,
        XDG_CACHE_HOME: home,
        XDG_CONFIG_HOME: home,
      },
      timeout: 30000,
    })
    if (!p.success) throw Error(p.stderr.toString().slice(-2000))
    const result = p.stdout
      .toString()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    assert.match(result[0].id, /^ses_/)
    assert.equal(result[0].agent, "build")
    return result
  }
  const [first, second, saved, files, invalid] = run(
    { op: "new" },
    { op: "save", path: "Тест.txt", id: "new", text: "Привет Android" },
    { op: "files" },
    { op: "read", path: "../sessions.sqlite" },
  )
  assert.notEqual(first.id, second.id)
  assert.equal(saved.text, "Привет Android", JSON.stringify(saved))
  assert.deepEqual(files.items, [{ name: "Тест.txt", folder: false }])
  assert.equal(invalid.type, "error")
  assert.equal(readFileSync(join(home, "projects", "Workspace", "Тест.txt"), "utf8"), saved.text)
  const [restored, selected, file, bad, duplicate] = run(
    { op: "open", id: first.id },
    { op: "read", path: "Тест.txt" },
    { op: "connect", url: "http://insecure.example", model: "test", key: "test" },
    { op: "save", id: "new", path: "Тест.txt", text: "replaced" },
  )
  assert.equal(restored.sessions.length, 2)
  assert.equal(selected.id, first.id)
  assert.equal(file.text, saved.text)
  assert.equal(bad.type, "error")
  assert.equal(duplicate.type, "error")
  console.log("SDK: two sessions, file write/read after restart, path and connection checks passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
