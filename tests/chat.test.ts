import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { desktopEnv, launch } from "../scripts/service"
import { scratch, work } from "../scripts/tools"
import { client } from "../scripts/desktop"

type Service = Awaited<ReturnType<typeof launch>>
const auth = (api: Service) => ({ authorization: `Basic ${btoa(`opencode:${api.password}`)}` })
async function request(api: Service, path: string, body?: object | string) {
  const bytes = typeof body === "string"
  const res = await fetch(`${api.url}/api/${path}`, {
    headers: { ...auth(api), "content-type": bytes ? "application/octet-stream" : "application/json" },
    method: body === undefined ? "GET" : "POST",
    body: bytes ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(18000),
  })
  if (!res.ok) throw Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res
}
async function events(api: Service) {
  const stop = new AbortController()
  const res = await fetch(`${api.url}/api/event`, {
    headers: auth(api),
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]),
  })
  if (!res.ok || !res.body) throw Error(`event stream ${res.status}`)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  async function next(type: string) {
    while (true) {
      const end = buffered.indexOf("\n\n")
      if (end < 0) {
        const chunk = await reader.read()
        if (chunk.done) throw Error(`Event stream closed before ${type}`)
        buffered += decoder.decode(chunk.value, { stream: true })
        continue
      }
      const frame = buffered.slice(0, end)
      buffered = buffered.slice(end + 2)
      if (!frame.startsWith("data: ")) continue
      const event = JSON.parse(frame.slice(6))
      if (event.type === type) return event.data as { id: string; delta: string }
      if (event.type === "session.execution.failed")
        throw Error(`Session execution failed before ${type}: ${event.data.error?.name ?? "unknown"}`)
    }
  }
  await next("server.connected")
  return { next, close: () => stop.abort() }
}

test("bundled server: live chat, SSE, permissions, files, restart and Desktop", async () => {
  const home = mkdtempSync(join(scratch, "ocm-chat-"))
  const directory = join(home, "projects/Workspace")
  const model = { providerID: "mobile", id: "test-chat" }
  const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  await Bun.write(
    join(home, "config/opencode.json"),
    JSON.stringify({
      model: "mobile/test-chat",
      providers: {
        mobile: {
          name: "Local test",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "https://provider.example/v1", apiKey: "local-test-key" },
          models: { "test-chat": { name: "Test chat" } },
        },
      },
    }),
  )
  try {
    const api = await launch(home, 0, true)
    let id: string
    try {
      const stream = await events(api)
      try {
        const session = (await (
          await request(api, "session", {
            title: "Проверка чата",
            location: { directory },
            model,
            agent: "build",
          })
        ).json()) as { data: { id: string } }
        id = session.data.id
        const prompt = async (text: string) => {
          await (await request(api, `session/${id}/prompt`, { text })).arrayBuffer()
        }
        const idle = async () => {
          await request(api, `experimental/session/${id}/wait`, {})
        }
        await prompt("Привет")
        await stream.next("session.text.delta")
        await idle()
        const log = await (await request(api, `session/${id}/message`)).text()
        expect(log).toContain("Привет")
        expect(log).toContain("Ответ получен")
        expect(log).not.toContain("local-test-key")
        for (const task of ["allow", "deny"]) {
          const file = join(directory, task + ".txt")
          await prompt(`save-${task}`)
          await stream.next("permission.asked")
          const list = (await (await request(api, `session/${id}/permission`)).json()) as {
            data: { id: string }[]
          }
          expect(existsSync(file)).toBe(false)
          await request(api, `session/${id}/permission/${list.data[0].id}/reply`, {
            decision: task === "allow" ? "once" : "reject",
          })
          await idle()
          if (task === "allow") expect(readFileSync(file, "utf8")).toBe("OpenCode")
          else expect(existsSync(file)).toBe(false)
        }
        await request(
          api,
          `experimental/fs/write?${location}&path=${encodeURIComponent("src/Тест.txt")}`,
          "Проект на Android",
        )
        expect(await (await request(api, `fs/list?${location}&path=src`)).text()).toContain("Тест.txt")
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
    const restarted = await launch(home, Number(new URL(api.url).port), true)
    try {
      expect((await fetch(restarted.url + "/api/session", { headers: auth(api) })).status).toBe(401)
      expect(await (await request(restarted, `session/${id}/message`)).text()).toContain("Ответ получен")
      expect(
        await (await request(restarted, `fs/read/src/${encodeURIComponent("Тест.txt")}?${location}`)).text(),
      ).toBe("Проект на Android")
      if (process.env.OCM_RENDER_LIVE === "1") {
        const tree = join(work, "live-chat.json")
        const input = join(home, "send.json")
        const text = "Проверка из Desktop"
        await Bun.write(
          input,
          JSON.stringify([
            { t: 3, type: "tap", key: "composer" },
            { t: 3.25, type: "type", text },
            { t: 4, type: "key", name: "Enter" },
          ]),
        )
        const proc = Bun.spawnSync(
          [
            client,
            "--live",
            "--harness-writes",
            "--realtime",
            "--at",
            "8",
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
            "390x844",
            "--scale",
            "2",
            "--tree",
            tree,
            "--snap",
            join(work, "live-chat.png"),
          ],
          { env: desktopEnv(restarted), stderr: "pipe", timeout: 35000 },
        )
        if (!proc.success) throw Error(proc.stderr.toString().slice(-600))
        const content = readFileSync(tree, "utf8")
        expect(content.includes("narrow-view-session")).toBe(true)
        expect(content.includes("Ответ получен")).toBe(true)
        const after = await (await request(restarted, `session/${id}/message?order=asc`)).text()
        expect(after.includes(text)).toBe(true)
        expect(after.lastIndexOf("Ответ получен")).toBeGreaterThan(after.indexOf(text))
      }
    } finally {
      await restarted.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
