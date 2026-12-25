import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import compact from "../.opencode/plugins/early-compact"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { scratch } from "../scripts/tools"

// Run the real subscriber against a finite event source. No live sessions or provider calls.
async function replay(
  steps: (number | string)[],
  previous = 1,
  providerID = "xingchi",
  directory = "project",
  other = 0,
  child = false,
) {
  const requests: { delivery: string; sessionID: string; at: number }[] = []
  const done = Promise.withResolvers<void>()
  let at = 0
  let before: (event: { sessionID: string }) => Promise<void>
  async function* subscribe() {
    try {
      for (const step of steps) {
        if (step === "before") {
          await before({ sessionID: "test" })
        } else if (step === "switch") {
          yield { type: "session.model.selected", data: { sessionID: "test" } }
        } else if (typeof step === "string") {
          yield { type: `session.compaction.${step}`, data: { sessionID: "test" } }
        } else {
          for (let i = 0; i < step; i++) {
            at++
            yield {
              type: "session.step.ended",
              data: { sessionID: "test", assistantMessageID: `msg_${at}`, finish: "tool-calls" },
            }
          }
        }
      }
    } finally {
      done.resolve()
    }
  }
  const stop = await compact.setup({
    location: { directory: "project" },
    event: { subscribe },
    session: {
      hook: async (name: string, handler: typeof before) => {
        if (name !== "experimental.step") throw Error(name)
        before = handler
        return { dispose: async () => {} }
      },
      get: async () => ({
        model: { providerID },
        location: { directory },
        parentID: child ? "parent" : undefined,
      }),
      context: async () => [
        { type: "user" },
        ...Array.from({ length: other }, () => ({
          type: "assistant",
          model: { providerID: "other" },
          finish: "stop",
        })),
        ...Array.from({ length: previous }, () => ({
          type: "assistant",
          model: { providerID },
          finish: "stop",
        })),
        { type: "assistant", model: { providerID } }, // a later step may already be streaming
      ],
      compact: async (input: { delivery: string; sessionID: string }) => requests.push({ ...input, at }),
    },
  } as unknown as Plugin.Context)
  await done.promise
  await stop()
  return requests
}

test("early compaction counts assistant steps, resumes a loaded chat and waits for completion", async () => {
  expect(await replay([69])).toHaveLength(0)
  expect(await replay([70, 4, "started", 2, "ended", 70])).toEqual([
    { sessionID: "test", delivery: "steer", at: 70 },
    { sessionID: "test", delivery: "steer", at: 146 },
  ])
  expect(await replay([4], 68)).toEqual([{ sessionID: "test", delivery: "steer", at: 3 }])
  expect(await replay([4], 68, "xingchi", "project", 50)).toEqual([
    { sessionID: "test", delivery: "steer", at: 3 },
  ])
  expect(await replay([70, "failed", 100])).toHaveLength(1)
  expect(await replay([1, "switch", 3], 70)).toHaveLength(1)
  expect(await replay([90], 1, "other")).toHaveLength(0)
  expect(await replay([90], 1, "xingchi-backup")).toHaveLength(0)
  expect(await replay([70], 1, "xingchi-2")).toEqual([{ sessionID: "test", delivery: "steer", at: 70 }])
  expect(await replay([70], 1, "xingchi-3")).toEqual([{ sessionID: "test", delivery: "steer", at: 70 }])
  expect(await replay([90], 1, "xingchi", "elsewhere")).toHaveLength(0)
})

test("a restored Xingchi chat compacts before sending, including at 99 completed responses", async () => {
  for (const count of [70, 98, 99, 100]) {
    expect(await replay(["before", "before", 4], count, "xingchi", "project", 32)).toEqual([
      { sessionID: "test", delivery: "steer", at: 0 },
    ])
  }
  expect(await replay(["before", 1], 69, "xingchi", "project", 33)).toEqual([
    { sessionID: "test", delivery: "steer", at: 1 },
  ])
  expect(await replay(["before", 3], 99, "other")).toHaveLength(0)
  expect(await replay(["before", 3], 99, "xingchi-2")).toEqual([
    { sessionID: "test", delivery: "steer", at: 0 },
  ])
  expect(await replay(["before", 3], 99, "xingchi", "project", 0, true)).toHaveLength(0)
})

test("the real SDK compacts twice and continues a long tool sequence", () => {
  const home = mkdtempSync(join(scratch, "ocm-compact-"))
  try {
    const p = Bun.spawnSync(
      [process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "compact.fixture.ts")],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          OCM_TEST_HOME: home,
          HOME: home,
          USERPROFILE: home,
          TMP: home,
          TEMP: home,
          LOCALAPPDATA: home,
          APPDATA: home,
          XDG_STATE_HOME: home,
          XDG_DATA_HOME: home,
          XDG_CONFIG_HOME: home,
          XDG_CACHE_HOME: home,
        },
        timeout: 60000,
      },
    )
    if (!p.success) throw Error(p.stderr.toString().slice(-1600) || "SDK test timed out")
    expect(p.stdout.toString()).toContain("compaction completed at step 70")
    expect(p.stdout.toString()).toContain("tool calls; execution resumed")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 65000)
