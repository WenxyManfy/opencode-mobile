// Run the pinned Desktop against an isolated local model. Use its actual MCP connection
// and built-in plugin callbacks instead of providing a fake Workspace.Relative host.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { checkCatalog, config, events, request } from "../tests/chat-client"
import { projectSession } from "../tests/project-client"
import { client } from "./desktop"
import { desktopEnv, launch } from "./service"
import { scratch, work } from "./tools"

const home = mkdtempSync(join(scratch, "ocm-rune-"))
const directory = join(home, "projects/Workspace")
const tree = join(work, "live-tools.json")
const snap = join(work, "live-tools.png")
const path = "src/Код.ts"
try {
  await Bun.write(join(home, "config/opencode.json"), config)
  await Bun.write(join(directory, path), "export const example = 45\n")
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    })
    assert.ok(result.success, `Could not run ${args[0]} in the temporary project`)
  }
  git("init", "--template=", "-b", "main")
  // Stock Windows Desktop groups untracked directories. Exercise an actual edit to a tracked file
  // and require both changed lines in the rendered diff, in addition to the tool results.
  git("add", "--", path)
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "seed")
  await Bun.write(join(directory, path), "export const example = 46\n")
  const api = await launch(home, 0, true, randomBytes(32))
  try {
    const stream = await events(api)
    try {
      await checkCatalog(api, stream)
      const { id } = await projectSession(api, directory)
      const input = join(home, "send.json")
      await Bun.write(
        input,
        JSON.stringify([
          { t: 3, type: "tap", key: "composer" },
          { t: 3.25, type: "type", text: "save-rune" },
          { t: 4, type: "key", name: "Enter" },
        ]),
      )
      rmSync(tree, { force: true })
      rmSync(snap, { force: true })
      const proc = Bun.spawn(
        [
          client,
          "--live",
          "--client-mcp",
          "--harness-writes",
          "--realtime",
          "--at",
          "12",
          "--fps",
          "15",
          "--script",
          input,
          "--directory",
          directory,
          "--session",
          id,
          "--language",
          "ru",
          "--theme",
          "dark",
          "--size",
          "1180x760",
          "--scale",
          "1",
          "--tree",
          tree,
          "--snap",
          snap,
        ],
        { env: desktopEnv(api), stderr: "ignore", timeout: 55000 },
      )
      try {
        for (const [action, expected] of [
          ["rune_open_file", { path, startLine: 1 }],
          ["rune_open_diff", { path, mode: "uncommitted", view: "unified" }],
        ] as const) {
          await stream.next("permission.asked")
          const permissions = (await (await request(api, `session/${id}/permission`)).json()).data
          assert.equal(permissions.length, 1)
          assert.equal(permissions[0].action, action)
          assert.deepEqual(permissions[0].metadata.input, expected)
          await request(api, `session/${id}/permission/${permissions[0].id}/reply`, { decision: "once" })
        }
        await stream.next("session.execution.succeeded")
        assert.equal(await proc.exited, 0)
      } finally {
        if (proc.exitCode === null) proc.kill()
        await proc.exited
      }
      const rendered = await Bun.file(tree).text()
      assert.ok(rendered.includes("side-tab-file-__src_Код.ts") && rendered.includes("Ответ получен"))
      assert.ok(rendered.includes("rt:src/Код.ts") && rendered.includes("side-tab-review-changes"))
      assert.ok(
        rendered.includes("export const example = 45") && rendered.includes("export const example = 46"),
      )
      const messages = (await (await request(api, `session/${id}/message?order=asc`)).json()).data
      const tool = messages
        .flatMap((m: { content?: unknown[] }) => m.content ?? [])
        .find((c: { type: string; name: string }) => c.type === "tool" && c.name === "execute")
      assert.equal(tool?.state.status, "completed")
      assert.deepEqual(JSON.parse(tool.state.content[0].text), {
        file: { path, lines: [1, 1] },
        diff: { path, mode: "uncommitted", view: "unified" },
      })
      console.log(`Desktop: open_file and open_diff through the live chat and Rune client MCP: ${snap}`)
    } finally {
      stream.close()
    }
  } finally {
    await api.close()
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 4 })
}
