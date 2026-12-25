import { test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { checkCatalog, config, events } from "./chat-client"
import { initialFiles, undoCheck } from "./undo-client"
import assert from "node:assert/strict"

test("agent changes: session and Git diff, file undo and redo", async () => {
  const home = mkdtempSync(join(scratch, "ocm-undo-"))
  const dir = join(home, "projects/Проект с пробелами")
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    for (const [name, content] of Object.entries(initialFiles)) await Bun.write(join(dir, name), content)
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(["git", "-c", "core.autocrlf=false", ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      })
      assert.ok(p.success, p.stderr.toString())
    }
    git("init", "--template=", "-b", "main")
    git("add", "--", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "seed")
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const stream = await events(api)
      await checkCatalog(api, stream).finally(() => stream.close())
      await undoCheck(api, dir, (name) => {
        const path = join(dir, name)
        return existsSync(path) ? readFileSync(path, "utf8") : undefined
      })
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 90000)
