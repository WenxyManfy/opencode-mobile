import { test } from "bun:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { configReferenceWatch } from "../scripts/config-reference-watch"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { events, request } from "./chat-client"

test("config reference adapter rejects missing or ambiguous upstream hooks", async () => {
  const dist = join(import.meta.dir, "../node_modules/@opencode/core/dist")
  const entry = await Bun.file(join(dist, "config.js")).text()
  const chunk = entry.match(/exports_config\s*\} from "(\.\/chunks\/[\w-]+\.js)"/)?.[1]
  assert.ok(chunk)
  const source = await Bun.file(join(dist, chunk)).text()
  const patched = configReferenceWatch(source)
  assert.throws(() => configReferenceWatch(patched), /Review OpenCode/)
  assert.throws(() => configReferenceWatch(source + source), /Review OpenCode/)
})

test("bundled service follows edits, replacement and retargeting of a global {file:shell.txt}", async () => {
  const home = mkdtempSync(join(scratch, "ocm-config-ref-"))
  const directory = join(home, "projects/Workspace")
  const route = `config?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const settings = join(home, "config/opencode.json")
  const shell = join(home, "config/shell.txt")
  const nested = join(home, "config/Профили/shell.txt")
  try {
    await Bun.write(join(directory, "opencode.json"), JSON.stringify({ shell: "project-disabled" }))
    await Bun.write(shell, "first\n")
    await Bun.write(settings, JSON.stringify({ shell: "{file:shell.txt}" }))
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const read = async () => {
        const entries = (await (await request(api, route)).json()) as { info?: { shell?: string } }[]
        const shells = entries.map((entry) => entry.info?.shell)
        assert.ok(!shells.includes("project-disabled"))
        return shells.findLast((value) => value !== undefined)
      }
      assert.equal(await read(), "first")
      const stream = await events({ ...api, timeout: 10000 })
      try {
        // Other open locations can publish the same event before this one reloads.
        const changed = async (expected: string) => {
          for (let i = 0; i < 12; i++) {
            await stream.next("config.updated")
            if ((await read()) === expected) return
          }
          assert.equal(await read(), expected)
        }
        // A startup reload could mask one missed write. Require two independent saves.
        await Bun.write(shell, "second\n")
        await changed("second")
        await Bun.write(shell + ".new", "third\n")
        renameSync(shell + ".new", shell)
        await changed("third")

        await Bun.write(nested, "fourth")
        await Bun.write(settings, JSON.stringify({ shell: "{file:Профили/shell.txt}" }))
        await changed("fourth")
        await Bun.write(nested, "пятый\n")
        await changed("пятый")
        rmSync(nested)
        await changed("")
        await Bun.write(nested, "restored")
        await changed("restored")
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
