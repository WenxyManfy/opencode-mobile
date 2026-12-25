import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { checkRestoredCompaction, config, events, request } from "./chat-client"
import { pauseTimer, runTimer } from "./automation-client"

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
      await checkRestoredCompaction(api, join(home, "projects/Workspace"))
      await checkRestoredCompaction(api, join(home, "projects/Workspace"), "xingchi-2")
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
