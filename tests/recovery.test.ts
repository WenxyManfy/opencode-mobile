import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { SessionMessage } from "@opencode/core/session/message"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { checkRestoredCompaction, config, events, request, type Endpoint } from "./chat-client"
import { pauseTimer, runTimer } from "./automation-client"
import { projectSession } from "./project-client"

test("bundled service: a paused timer survives a restart and fires once when rescheduled", async () => {
  const home = mkdtempSync(join(scratch, "ocm-timer-"))
  const key = randomBytes(32)
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, key)
    const timer = await pauseTimer(api, join(home, "projects/Workspace")).finally(() => api.close())
    const next = await launch(home, 0, true, key)
    await runTimer(next, timer).finally(() => next.close())
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 90000)

test("bundled service: a restored session compacts before step 100", async () => {
  const home = mkdtempSync(join(scratch, "ocm-boundary-"))
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      for (const id of ["xingchi", "xingchi-2", "xingchi-3"]) {
        await checkRestoredCompaction(api, join(home, "projects/Workspace"), id)
      }
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 60000)

test("bundled service: a killed in-flight reply continues once on restart", async () => {
  const home = mkdtempSync(join(scratch, "ocm-recovery-"))
  const key = randomBytes(32)
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, key)
    let id: string
    try {
      const stream = await events(api)
      try {
        const session = (await (
          await request(api, "session", {
            title: "Restore unfinished work",
            location: { directory: join(home, "projects/Workspace") },
            model: { providerID: "xingchi", id: "test-chat" },
          })
        ).json()) as { data: { id: string } }
        id = session.data.id
        await (await request(api, `session/${id}/prompt`, { text: "interrupt-fixture" })).arrayBuffer()
        const chunk = await stream.next("session.text.delta")
        expect(JSON.stringify(chunk)).toContain("Partial fixture output")
      } finally {
        stream.close()
      }
    } finally {
      await api.terminate()
    }
    for (let i = 0; i < 2; i++) {
      const next = await launch(home, 0, true, key)
      try {
        const history = async () => (await request(next, `session/${id}/message?order=asc`)).text()
        const stream = await events(next)
        try {
          if (i === 0 && !(await history()).includes("Ответ получен"))
            await stream.next("session.execution.succeeded")
          await (await request(next, `experimental/session/${id}/wait`, {})).arrayBuffer()
          const messages = await history()
          expect(messages.match(/Continuing after restart/g)).toHaveLength(1)
          expect(messages.match(/Ответ получен/g)).toHaveLength(1)
        } finally {
          stream.close()
        }
      } finally {
        await next.close()
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 90000)

test("bundled service: exhausted restart recovery emits a single root failure without a new execution", async () => {
  const home = mkdtempSync(join(scratch, "ocm-exhausted-recovery-"))
  const key = randomBytes(32)
  const directory = join(home, "projects/Workspace")
  let id: string
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const first = await launch(home, 0, true, key)
    try {
      const session = await projectSession(first, directory)
      id = session.id
      const stream = await events(first)
      try {
        await (await request(first, `session/${id}/prompt`, { text: "interrupt-fixture-repeat" })).arrayBuffer()
        expect(JSON.stringify(await stream.next("session.text.delta"))).toContain("Partial fixture output")
      } finally {
        stream.close()
      }
    } finally {
      await first.terminate()
    }
    const running = Promise.withResolvers<void>()
    const second = await launch(home, 0, true, key, undefined, (line) => {
      if (line === `OCM_TASK running ${id}`) running.resolve()
    })
    try {
      // The service can resume before the HTTP handshake, but the task pipe retains
      // the running state. The resume-attempt counter is durable before execution.
      expect(await Promise.race([running.promise.then(() => true), Bun.sleep(5000).then(() => false)])).toBe(true)
      await Bun.sleep(150)
    } finally {
      await second.terminate()
    }
    for (let boot = 0; boot < 2; boot++) {
      const notices: string[] = []
      const failure = Promise.withResolvers<void>()
      const failed = `OCM_TASK failed ${id}`
      const next = await launch(home, 0, true, key, undefined, (line) => {
        notices.push(line)
        if (line === failed) failure.resolve()
      })
      try {
        await Promise.race([failure.promise, Bun.sleep(boot === 0 ? 2000 : 300)])
        const history = await transcript(next, `session/${id}`)
        expect(history.idle.map((m) => m.outcome)).toEqual(["failed"])
        expect(JSON.stringify(history.messages)).toContain("will not be resumed automatically")
        expect(JSON.stringify(history.messages).match(/Continuing after restart/g)).toHaveLength(1)
        expect(notices.filter((line) => line === failed)).toEqual(boot === 0 ? [failed] : [])
        expect(notices).not.toContain(`OCM_TASK running ${id}`)
      } finally {
        await next.close()
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 90000)

async function transcript(api: Endpoint, route: string) {
  const { data } = await (await request(api, `${route}/message?order=asc`)).json()
  const messages = data as (typeof SessionMessage.Info)["Encoded"][]
  const replies = messages.filter((m) => m.type === "assistant")
  const tools = replies.flatMap((m) => m.content).filter((part) => part.type === "tool")
  return { messages, replies, tools, idle: messages.filter((m) => m.type === "idle") }
}

test("bundled service: a crash after a shell side effect waits for a new prompt across two boots", async () => {
  const home = mkdtempSync(join(scratch, "ocm-recovery-tool-"))
  const directory = join(home, "projects/Workspace")
  const marker = join(directory, "actions.txt")
  const hold = join(directory, "hold")
  const key = randomBytes(32)
  let passed = false
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    await Bun.write(hold, "wait")
    const api = await launch(home, 0, true, key)
    let route: string
    let queued: string
    try {
      const stream = await events(api)
      try {
        route = `session/${(await projectSession(api, directory)).id}`
        await (await request(api, `${route}/prompt`, { text: "save-crash" })).arrayBuffer()
        await stream.next("permission.asked")
        const permissions = (await (await request(api, `${route}/permission`)).json()).data
        expect(permissions).toHaveLength(1)
        expect(JSON.stringify(permissions[0])).toContain("actions.txt")
        // Leave a real wake pending as well as the in-flight execution claim.
        const pending = await request(api, `${route}/prompt`, { text: "queued", delivery: "queue" })
        queued = (await pending.json()).data.id
        await (
          await request(api, `${route}/permission/${permissions[0].id}/reply`, { decision: "once" })
        ).arrayBuffer()
        for (let i = 0; i < 500 && (!existsSync(marker) || !Bun.file(marker).size); i++) await Bun.sleep(20)
        expect(readFileSync(marker, "utf8")).toBe("x")
        const live = await transcript(api, route)
        expect(existsSync(join(directory, "finished"))).toBe(false)
        expect(live.tools[0].state.status).toBe("running")
      } finally {
        stream.close()
      }
    } finally {
      await api.terminate()
      // terminate() joins only the service. Removing a gate (rather than creating a
      // release file) cannot race recursive cleanup and strand a surviving shell.
      rmSync(hold, { force: true })
      const finished = join(directory, "finished")
      if (existsSync(marker)) {
        // The OS may have killed the child with its parent, in which case no ack arrives.
        for (let i = 0; i < 50 && !existsSync(finished); i++) await Bun.sleep(20)
      }
    }
    for (let i = 0; i < 2; i++) {
      const notices: string[] = []
      const failure = Promise.withResolvers<void>()
      const failed = `OCM_TASK failed ${route.slice("session/".length)}`
      const next = await launch(home, 0, true, key, undefined, (line) => {
        notices.push(line)
        if (line === failed) failure.resolve()
      })
      try {
        // Cold-start recovery must surface the unknown side effect as an error exactly
        // once, not as a normal stop. A second boot must not repeat the notification.
        await Promise.race([failure.promise, Bun.sleep(i === 0 ? 2000 : 300)])
        expect(notices.filter((line) => line === failed)).toEqual(i === 0 ? [failed] : [])
        if (i === 0) {
          await (await request(next, `${route}/synthetic`, { text: "late job report" })).arrayBuffer()
          // A timer can coalesce a second tick with a pending job without going through
          // the inbox admission handler again. Neither tick is a user's confirmation.
          const timer = await request(next, "experimental/automation", {
            sessionID: route.slice("session/".length),
            name: "Recovery timer",
            trigger: { type: "at", at: "in 24 hours" },
            action: { type: "prompt", prompt: "delayed task notice" },
          })
          const run = `experimental/automation/${(await timer.json()).data.id}/run`
          for (const outcome of ["fired", "skipped"]) {
            const report = (await (await request(next, run, {})).json()).data
            expect(report.lastOutcome).toBe(outcome)
            expect(report.runCount).toBe(1)
          }
        }
        await (await request(next, `experimental/${route}/wait`, {})).arrayBuffer()
        const before = await transcript(next, route)
        expect(before.replies).toHaveLength(1)
        expect(before.tools).toHaveLength(1)
        expect(before.tools[0].state.status).toBe("error")
        expect(JSON.stringify(before.tools[0].state)).toContain("Результат действия неизвестен")
        expect(before.idle.map((m) => m.outcome)).toEqual(["interrupted"])
        expect(JSON.stringify(before.messages)).not.toContain("Continuing after restart")
        expect((await (await request(next, `${route}/permission`)).json()).data).toHaveLength(0)
        const inbox = await (await request(next, `${route}/inbox`)).text()
        expect(inbox).toContain(queued)
        expect(inbox).toContain("late job report")
        expect(inbox.match(/delayed task notice/g)).toHaveLength(1)
        expect(readFileSync(marker, "utf8")).toBe("x")
        if (i === 0) continue
        await (
          await request(next, `${route}/prompt`, { text: "Проверено, не повторяй действие" })
        ).arrayBuffer()
        await (await request(next, `experimental/${route}/wait`, {})).arrayBuffer()
        const after = await transcript(next, route)
        expect(after.idle.map((m) => m.outcome)).toEqual(["interrupted", "succeeded"])
        expect(JSON.stringify(after.messages)).toContain("Ответ получен")
        expect(after.tools).toHaveLength(1)
        expect(after.messages.filter((message) => message.id === queued)).toHaveLength(1)
        expect(await (await request(next, `${route}/inbox`)).text()).not.toContain(queued)
        expect(readFileSync(marker, "utf8")).toBe("x")
      } finally {
        await next.close()
      }
    }
    passed = true
  } finally {
    // Windows may still hold the shell's working directory after the script exits.
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(home, { recursive: true, force: true })
        break
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code
        if (attempt < 30 && (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY")) {
          await Bun.sleep(100)
          continue
        }
        if (passed) throw cause
        console.warn("Recovery fixture cleanup also failed:", cause)
        break
      }
    }
  }
}, 90000)

test("bundled service: a user stop and an admit-only prompt stay idle after restart", async () => {
  const home = mkdtempSync(join(scratch, "ocm-recovery-stop-"))
  const key = randomBytes(32)
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, key)
    let route: string
    try {
      const stream = await events(api)
      try {
        route = `session/${(await projectSession(api, join(home, "projects/Workspace"))).id}`
        await (await request(api, `${route}/prompt`, { text: "interrupt-fixture" })).arrayBuffer()
        await stream.next("session.text.delta")
        expect((await (await request(api, `${route}/interrupt`, {})).json()).interrupted).toBe(true)
        await stream.next("session.execution.interrupted")
        await (await request(api, `${route}/prompt`, { text: "parked", resume: false })).arrayBuffer()
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
    const next = await launch(home, 0, true, key)
    try {
      await (await request(next, `experimental/${route}/wait`, {})).arrayBuffer()
      const { idle, messages } = await transcript(next, route)
      expect(idle.map((m) => m.outcome)).toEqual(["interrupted"])
      expect(JSON.stringify(messages)).not.toContain("Continuing after restart")
      expect(await (await request(next, `${route}/inbox`)).text()).toContain("parked")
    } finally {
      await next.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 90000)
