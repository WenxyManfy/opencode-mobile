import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import compact from "../.opencode/plugins/early-compact"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { scratch } from "../scripts/tools"

const model = (providerID: string) => ({ id: "chat", providerID, package: "local" })
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
type Inherited = { agent?: string; defaultAgent?: string; last?: string; fallback: string }

// Run the real subscriber against a finite event source. No live sessions or provider calls.
async function replay(
  steps: (number | string)[],
  previous = 1,
  providerID = "xingchi",
  directory = "project",
  other = 0,
  child = false,
  inherited?: Inherited,
) {
  const requests: { delivery: string; sessionID: string; at: number }[] = []
  const done = Promise.withResolvers<void>()
  let at = 0
  let agent = inherited?.agent ? "chosen" : undefined
  let before: (event: { sessionID: string }) => Promise<void>
  async function* subscribe() {
    try {
      for (const step of steps) {
        if (step === "before") {
          await before({ sessionID: "test" })
        } else if (step === "switch") {
          yield { type: "session.model.selected", data: { sessionID: "test" } }
        } else if (step === "build") {
          agent = "build"
          yield { type: "session.agent.selected", data: { sessionID: "test", agent } }
        } else if (step === "interrupted" || step === "failed") {
          const type = step === "interrupted" ? "compaction.interrupted" : "provider.error"
          yield { type: "session.compaction.failed", data: { sessionID: "test", error: { type } } }
        } else if (typeof step === "string") {
          yield { type: `session.compaction.${step}`, data: { sessionID: "test" } }
        } else {
          for (let i = 0; i < step; i++) {
            at++
            const data = { sessionID: "test", assistantMessageID: `msg_${at}` }
            yield { type: "session.step.started", data: { ...data, model: model(providerID) } }
            yield {
              type: "session.step.ended",
              data: { ...data, finish: "tool-calls" },
            }
            // Let the queued mock calls settle without inventing another model step.
            await tick()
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
    agent: {
      list: async () => ({
        data: [
          { id: "build", model: inherited?.defaultAgent && model(inherited.defaultAgent) },
          { id: "chosen", model: inherited?.agent && model(inherited.agent) },
        ],
      }),
    },
    model: {
      list: async () => ({ data: ["xingchi", "xingchi-2", "other"].map(model) }),
      default: async () => ({ data: inherited && model(inherited.fallback) }),
    },
    session: {
      hook: async (name: string, handler: typeof before) => {
        if (name !== "experimental.step") throw Error(name)
        before = handler
        return { dispose: async () => {} }
      },
      get: async () => ({
        model: inherited ? undefined : model(providerID),
        agent,
        location: { directory },
        parentID: child ? "parent" : undefined,
      }),
      context: async () => [
        { type: "user" },
        ...Array.from({ length: other }, (_, i) => ({
          id: `other_${i}`,
          type: "assistant",
          model: model("other"),
          finish: "stop",
        })),
        ...Array.from({ length: previous }, (_, i) => ({
          id: at > 0 && i === previous - 1 ? `msg_${at}` : `old_${i}`,
          type: "assistant",
          model: model(providerID),
          finish: "stop",
        })),
        ...(steps.includes("interrupted")
          ? ["error", "content-filter"].map((finish) => ({
              type: "assistant",
              id: finish,
              model: model(providerID),
              finish,
              error: { type: finish === "error" ? "aborted" : "provider.content-filter" },
            }))
          : []),
        inherited?.last
          ? { type: "assistant", id: "last", model: model(inherited.last), finish: "stop" }
          : { type: "assistant", id: "streaming", model: model(providerID) },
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

test("implicit sessions use the available agent, then the last model, then the server default", async () => {
  const restored = (selection: Inherited) => replay(["before"], 70, "xingchi", "project", 0, false, selection)
  expect(await restored({ agent: "xingchi-2", last: "other", fallback: "other" })).toHaveLength(1)
  expect(await restored({ defaultAgent: "xingchi", last: "other", fallback: "other" })).toHaveLength(1)
  expect(await restored({ agent: "other", defaultAgent: "xingchi", fallback: "xingchi" })).toHaveLength(0)
  expect(await restored({ agent: "unavailable", last: "other", fallback: "xingchi" })).toHaveLength(0)
  expect(await restored({ last: "xingchi", fallback: "other" })).toHaveLength(1)
  expect(await restored({ last: "unavailable", fallback: "xingchi" })).toHaveLength(1)
  expect(await restored({ last: "unavailable", fallback: "other" })).toHaveLength(0)
  const selection = { agent: "other", defaultAgent: "xingchi", fallback: "other" }
  expect(
    await replay(["before", "build", "before"], 70, "xingchi", "project", 0, false, selection),
  ).toHaveLength(1)
})

test("crash recovery re-arms compaction, excludes failed replies and stops on a provider failure", async () => {
  expect(await replay(["interrupted", "before", 1, "failed", "before", 3], 69)).toEqual([
    { sessionID: "test", delivery: "steer", at: 1 },
  ])
  expect(await replay(["before", "started", "interrupted", "before", "before"], 70)).toHaveLength(2)
})

test("a blocked compaction admission does not hold up a second chat", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  async function* subscribe() {
    for (const sessionID of ["slow", "fast"]) {
      yield { type: "session.step.ended", data: { sessionID, assistantMessageID: "69", finish: "stop" } }
      if (sessionID === "slow") await started.promise
    }
  }
  const stop = await compact.setup({
    location: { directory: "project" },
    event: { subscribe },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      get: async () => ({ location: { directory: "project" }, model: model("xingchi") }),
      context: async () =>
        Array.from({ length: 70 }, (_, i) => ({
          type: "assistant",
          id: String(i),
          model: model("xingchi"),
          finish: "stop",
        })),
      compact: async ({ sessionID }: { sessionID: string }) => {
        requests.push(sessionID)
        if (sessionID === "slow") {
          started.resolve()
          await release.promise
        }
      },
    },
  } as unknown as Plugin.Context)
  try {
    await tick()
    expect(requests).toEqual(["slow", "fast"])
  } finally {
    release.resolve()
    await stop()
  }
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
