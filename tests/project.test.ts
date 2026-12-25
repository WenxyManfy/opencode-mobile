import { test } from "bun:test"
import { randomBytes } from "node:crypto"
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { checkCatalog, config, events, type Endpoint } from "./chat-client"
import { blockedConfig, instructionCheck, projectSession, terminalCheck } from "./project-client"
import { terminalRows } from "../runtime/desktop-pty"
import { readRule } from "../runtime/instructions"
import { watchCheck } from "./watch-client"
import assert from "node:assert/strict"

async function isolated(run: (api: Endpoint, home: string) => Promise<void>) {
  const home = mkdtempSync(join(scratch, "ocm-project-"))
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const stream = await events(api)
      await checkCatalog(api, stream).finally(() => stream.close())
      await run(api, home)
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

test(
  "project instructions stay local and never enable project configuration",
  () =>
    isolated(async (api, home) => {
      await Bun.write(join(home, "projects/AGENTS.md"), "OCM-RULE-PARENT")
      for (const marker of ["ALPHA", "BETA", "FALLBACK", "LINK", "LARGE", "INVALID"]) {
        const dir = join(home, "projects", `Каталог ${marker}`)
        if (marker === "LINK") {
          mkdirSync(dir)
          linkSync(join(home, "projects/AGENTS.md"), join(dir, "AGENTS.md"))
        } else {
          const rules = join(dir, "AGENTS.md")
          if (marker === "LARGE") await Bun.write(rules, "OCM-RULE-LARGE" + "я".repeat(256 * 1024))
          else if (marker === "INVALID") await Bun.write(rules, Buffer.from("OCM-RULE-INVALID\xff", "latin1"))
          else if (marker !== "FALLBACK") await Bun.write(rules, `OCM-RULE-${marker}`)
          await Bun.write(join(dir, "CLAUDE.md"), "OCM-RULE-FALLBACK")
        }
        await Bun.write(join(dir, "opencode.json"), blockedConfig)
        await Bun.write(join(dir, ".opencode/opencode.json"), blockedConfig)
        await Bun.write(join(dir, "hidden.md"), "OCM-RULE-CONFIG")
        const expected = marker === "LARGE" || marker === "INVALID" ? "FALLBACK" : marker
        await instructionCheck(api, dir, marker === "LINK" ? "" : expected)
      }
    }),
  90000,
)

test(
  "watch an external edit and reload atomically replaced global config in open projects",
  () =>
    isolated(async (api, home) => {
      const directory = join(home, "projects/Workspace")
      const second = join(home, "projects/Второй проект")
      mkdirSync(second)
      await watchCheck(
        api,
        directory,
        async (name, value) => {
          if (value === undefined) rmSync(join(directory, name))
          else await Bun.write(join(directory, name), value)
        },
        async (value) => {
          const file = join(home, "config/opencode.json")
          await Bun.write(file + ".new", value)
          renameSync(file + ".new", file)
        },
        second,
      )
    }),
  60000,
)

test("instruction size limit counts UTF-8 bytes and excludes aliases", async () => {
  const home = mkdtempSync(join(scratch, "ocm-rules-"))
  const path = join(home, "AGENTS.md")
  try {
    const content = "Код\n"
    const size = Buffer.byteLength(content)
    await Bun.write(path, content)
    assert.equal(await readRule(path, size), content)
    assert.equal(await readRule(path, size - 1), undefined)
    assert.equal(await readRule(home, size), undefined)
    await Bun.write(path, Buffer.from([65, 66, 255]))
    assert.equal(await readRule(path, 3), undefined)
    await Bun.write(path, content)
    linkSync(path, join(home, "alias.md"))
    assert.equal(await readRule(path, size), undefined)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plain terminal screen starts at the last full clear or reset", () => {
  assert.deepEqual(terminalRows("old\x1b[2J\x1b[Hnew\r\n\x1b[33mcolour\x1b[0m", 10), ["new", "colour"])
  assert.deepEqual(terminalRows("один\x1bcдва\x1b[2Jтри\x1b[3J", 1), ["три"])
  assert.deepEqual(terminalRows("первый\r\nвторой\r\nтретий", 2), ["второй", "третий"])
})

test(
  "terminal starts in session folder, honors clear and releases finished slots",
  () =>
    isolated(async (api, home) => {
      const dir = join(home, "projects/Папка терминала")
      mkdirSync(dir, { recursive: true })
      const { id } = await projectSession(api, dir)
      await terminalCheck(api, id, dir, home, process.platform === "win32")
    }),
  90000,
)
