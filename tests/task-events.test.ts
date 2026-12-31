import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { SessionID } from "@opencode/schema/session-id"
import { Effect } from "effect"
import { reportHoldState, taskState } from "../runtime/task-events"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { config, events, request } from "./chat-client"

test("task state keeps parallel sessions and simultaneous decisions separate", () => {
  const log: string[] = []
  const update = taskState((signal, id) => log.push(`${signal} ${id}`))
  update("ses_A", "running")
  update("ses_B", "running")
  update("ses_A", "waiting", "one")
  update("ses_A", "waiting", "two")
  update("ses_A", "seen")
  update("ses_A", "answered", "one")
  update("ses_B", "failed")
  update("ses_A", "answered", "two")
  update("ses_A", "answered", "two")
  update("ses_A", "done")
  update("ses_A", "done")
  update("ses_A\nOCM_TASK running ses_X", "running")
  expect(log).toEqual([
    "running ses_A",
    "running ses_B",
    "waiting ses_A",
    "failed ses_B",
    "running ses_A",
    "done ses_A",
  ])
})

test("standalone forms end without a phantom agent and simultaneous decisions keep their kinds", () => {
  const log: string[] = []
  const next = taskState((signal) => log.push(signal))
  next("ses_A", "question", "form")
  next("ses_A", "answered", "form")
  next("ses_A", "running")
  next("ses_A", "waiting", "permission")
  next("ses_A", "question", "form2")
  next("ses_A", "answered", "form2")
  next("ses_A", "answered", "permission")
  next("ses_A", "done")
  expect(log).toEqual(["question", "stopped", "running", "waiting", "question", "waiting", "running", "done"])
})

test("a cold failure has a notice even without a running task, once per execution", () => {
  const log: string[] = []
  const update = taskState((signal, id) => log.push(`${signal} ${id}`))
  update("ses_A", "failed")
  update("ses_A", "failed")
  update("ses_A", "running")
  update("ses_A", "failed")
  update("ses_B", "stopped")
  expect(log).toEqual(["failed ses_A", "running ses_A", "failed ses_A", "stopped ses_B"])
})

test("a held report yields to a new execution and ignores late completions", () => {
  const log: string[] = []
  const update = taskState((signal) => log.push(signal))
  update("ses_A", "running")
  update("ses_A", "holding")
  update("ses_A", "running")
  update("ses_A", "reported")
  update("ses_A", "holding")
  update("ses_A", "reported")
  update("ses_A", "reported")
  expect(log).toEqual(["running", "holding", "running", "holding", "stopped"])
})

test("a report waits passively unless its subtree has actual non-persistent background work", async () => {
  const parent = SessionID.make("ses_parent")
  const child = SessionID.make("ses_child")
  const grandchild = SessionID.make("ses_grandchild")
  const unrelated = SessionID.make("ses_unrelated")
  const store = { get: (id: SessionID) => Effect.succeed(
    id === child ? { parentID: parent } : id === grandchild ? { parentID: child } : undefined,
  ) }
  const held = { kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "general", description: "fixture" } as const
  const shell = { kind: "shell", sessionID: grandchild, shellID: "shell_fixture", command: "fixture" } as const
  const state = (jobs: Parameters<typeof reportHoldState>[1]) => Effect.runPromise(reportHoldState(child, jobs, store))
  expect(await state([])).toBe("stopped")
  expect(await state([held])).toBe("holding")
  expect(await state([held, { ...shell, sessionID: unrelated }])).toBe("holding")
  expect(await state([held, { ...shell, persistent: true }])).toBe("holding")
  expect(await state([held, shell])).toBe("background")
  expect(await state([held])).toBe("holding")
  const log: string[] = []
  const update = taskState((signal) => log.push(signal))
  for (const signal of ["running", "holding", "background", "holding", "reported"] as const) update(child, signal)
  expect(log).toEqual(["running", "holding", "background", "holding", "stopped"])
})

test("bundled service: a child report blocked by an admit-only inbox can later settle", async () => {
  const home = mkdtempSync(join(scratch, "ocm-held-inbox-"))
  const log: string[] = []
  try {
    await Bun.write(join(home, "config/opencode.json"), JSON.stringify({
      ...JSON.parse(config), experimental: { subagent_join: true },
    }))
    const api = await launch(home, 0, true, randomBytes(32), undefined, (line) => log.push(line))
    try {
      const stream = await events(api)
      try {
        const options = { location: { directory: join(home, "projects/Workspace") }, model: { providerID: "xingchi", id: "test-chat" } }
        const create = async (parentID?: string) =>
          (await (await request(api, "session", { ...options, parentID })).json()).data.id as string
        const parent = await create()
        const child = await create(parent)
        const grandchild = await create(child)
        const queued = (await (
          await request(api, `session/${grandchild}/prompt`, { text: "Admitted only", delivery: "queue", resume: false })
        ).json()).data
        await request(api, `session/${child}/prompt`, { text: "Complete child response" })
        expect((await stream.next("session.execution.succeeded")).sessionID).toBe(child)
        for (let i = 0; i < 50 && !log.includes(`OCM_TASK holding ${child}`); i++) await Bun.sleep(20)
        expect(log).toContain(`OCM_TASK holding ${child}`)
        expect(log).not.toContain(`OCM_TASK running ${grandchild}`)
        expect(await (await request(api, `session/${grandchild}/inbox`)).text()).toContain(queued.id)
        // The fixture user removes their own queued item; passive holding never
        // does. The original report then completes and wakes the parent.
        await request(api, `session/${grandchild}/inbox/${queued.id}`, undefined, "DELETE")
        expect((await stream.next("session.execution.succeeded")).sessionID).toBe(parent)
        for (let i = 0; i < 50 && !log.includes(`OCM_TASK done ${parent}`); i++) await Bun.sleep(20)
        expect(log).toContain(`OCM_TASK stopped ${child}`)
        expect(log).toContain(`OCM_TASK done ${parent}`)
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

test("bundled service: only the finished root of a restored session tree posts a result", async () => {
  const home = mkdtempSync(join(scratch, "ocm-tree-notices-"))
  const key = randomBytes(32)
  const log: string[] = []
  const finished = Promise.withResolvers<void>()
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const options = { location: { directory: join(home, "projects/Workspace") }, model: { providerID: "xingchi", id: "test-chat" } }
    const seed = await launch(home, 0, true, key)
    const { root, child } = await (async () => {
      try {
        const root = (await (await request(seed, "session", options)).json()).data.id
        const child = (await (await request(seed, "session", { ...options, parentID: root })).json()).data.id
        return { root, child }
      } finally {
        await seed.close()
      }
    })()
    const api = await launch(home, 0, true, key, undefined, (line) => {
      log.push(line.slice(9))
      if (line === `OCM_TASK done ${root}` && log.filter((s) => s === `running ${root}`).length === 2) finished.resolve()
    })
    try {
      const stream = await events(api)
      try {
        const prompt = async (id: string, text: string) => (await request(api, `session/${id}/prompt`, { text })).arrayBuffer()
        const settled = async (id: string) => expect((await stream.next("session.execution.succeeded")).sessionID).toBe(id)
        await prompt(child, "save-allow")
        const permission = await stream.next("permission.asked")
        expect(permission.sessionID).toBe(child)
        await prompt(root, "Still waiting on the child")
        await settled(root)
        await request(api, `session/${child}/permission/${permission.id}/reply`, { decision: "once" })
        await settled(child)
        // Delivery of the child's report wakes the parent without another user prompt.
        await settled(root)
        await Promise.race([finished.promise, Bun.sleep(2000)])
        expect(log).toEqual([
          `running ${child}`, `waiting ${child}`, `running ${root}`, `stopped ${root}`,
          `running ${child}`, `stopped ${child}`, `running ${root}`, `done ${root}`,
        ])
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

test("bundled service: a stale viewed receipt cannot cancel a newer task result", async () => {
  const home = mkdtempSync(join(scratch, "ocm-stale-viewed-"))
  const log: string[] = []
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, randomBytes(32), undefined, (line) => log.push(line))
    try {
      const stream = await events(api)
      try {
        const { data } = await (
          await request(api, "session", {
            location: { directory: join(home, "projects/Workspace") },
            model: { providerID: "xingchi", id: "test-chat" },
            title: "Receipt regression",
          })
        ).json()
        const route = `session/${data.id}`
        const idle = async () => (await (await request(api, route)).json()).data.time.idle as number
        await request(api, `${route}/prompt`, { text: "First task" })
        await stream.next("session.execution.succeeded")
        const prior = await idle()
        await request(api, `${route}/prompt`, { text: "Second task" })
        await stream.next("session.execution.succeeded")
        const latest = await idle()
        expect(Number.isFinite(prior)).toBe(true)
        expect(latest).toBeGreaterThan(prior)
        await request(api, `${route}/view`, { idle: prior })
        await stream.next("session.viewed")
        await Bun.sleep(200)
        expect(log.filter((line) => line === `OCM_TASK done ${data.id}`)).toHaveLength(2)
        expect(log).not.toContain(`OCM_TASK seen ${data.id}`)
        await request(api, `${route}/view`, { idle: latest })
        await stream.next("session.viewed")
        for (let i = 0; i < 50 && !log.includes(`OCM_TASK seen ${data.id}`); i++) await Bun.sleep(20)
        expect(log.filter((line) => line === `OCM_TASK seen ${data.id}`)).toHaveLength(1)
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

test("bundled service: an independent automation child cannot swallow its parent's result", async () => {
  const home = mkdtempSync(join(scratch, "ocm-automation-notices-"))
  const log: string[] = []
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, randomBytes(32), undefined, (line) => log.push(line))
    try {
      const stream = await events(api)
      try {
        const { data } = await (
          await request(api, "session", {
            location: { directory: join(home, "projects/Workspace") },
            model: { providerID: "xingchi", id: "test-chat" },
            title: "Independent timer fixture",
            agent: "build",
            permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
          })
        ).json()
        const route = `session/${data.id}`
        const automation = (await (
          await request(api, "experimental/automation", {
            sessionID: data.id,
            name: "Independent local test",
            trigger: { type: "at", at: "in 24 hours" },
            action: {
              type: "prompt",
              prompt: "interrupt-fixture-repeat",
              to: { subagent: "general", model: "xingchi/test-chat" },
            },
          })
        ).json()).data
        await request(api, `experimental/automation/${automation.id}/run`, {})
        const event = await stream.next("session.execution.started")
        expect(event.sessionID).toStartWith("ses_aut_")
        await request(api, `${route}/prompt`, { text: "Independent parent question" })
        expect((await stream.next("session.execution.succeeded")).sessionID).toBe(data.id)
        for (let i = 0; i < 50 && !log.includes(`OCM_TASK done ${data.id}`); i++) await Bun.sleep(20)
        expect(log).toContain(`OCM_TASK running ${event.sessionID}`)
        expect(log).toContain(`OCM_TASK done ${data.id}`)
        expect(log).not.toContain(`OCM_TASK stopped ${data.id}`)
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

test("bundled service: only status and session ID reach the Android launcher pipe", async () => {
  const home = mkdtempSync(join(scratch, "ocm-tasks-"))
  const log: string[] = []
  const done = Promise.withResolvers<void>()
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, randomBytes(32), undefined, (line) => {
      log.push(line)
      if (line.startsWith("OCM_TASK done ")) done.resolve()
    })
    try {
      const stream = await events(api)
      try {
        const { data } = await (
          await request(api, "session", {
            location: { directory: join(home, "projects/Workspace") },
            model: { providerID: "xingchi", id: "test-chat" },
            title: "Private project",
          })
        ).json()
        const route = `session/${data.id}`
        await request(api, `${route}/prompt`, { text: "save-allow" })
        const permission = await stream.next("permission.asked")
        await request(api, `${route}/permission/${permission.id}/reply`, { decision: "once" })
        await stream.next("session.execution.succeeded")
        await Promise.race([done.promise, Bun.sleep(2000)])
        expect(log).toEqual(["running", "waiting", "running", "done"].map((s) => `OCM_TASK ${s} ${data.id}`))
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
