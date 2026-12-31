import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { auth, config, connectProvider, events, model, request, type Endpoint } from "./chat-client"

type Message = {
  type: string
  text?: string
  content?: { type: string; name?: string; state?: { status: string } }[]
}

async function data<T>(api: Endpoint, path: string, body?: object) {
  return ((await (await request(api, path, body)).json()) as { data: T }).data
}

async function profile(
  home: string,
  run: (api: Endpoint, directory: string, stream: Awaited<ReturnType<typeof events>>) => Promise<void>,
) {
  await Bun.write(join(home, "config/opencode.json"), config)
  const api = await launch(home, 0, true, randomBytes(32))
  try {
    const stream = await events(api)
    try {
      await connectProvider(api, stream)
      await run(api, join(home, "projects/Workspace"), stream)
    } finally {
      stream.close()
    }
  } finally {
    await api.close()
  }
}

function tools(messages: Message[]) {
  return messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((part) => part.type === "tool")
    .map((part) => [part.name, part.state?.status])
}

test("PC profiles: transfer an attachment and a completed write without replay on import or reimport", async () => {
  const root = mkdtempSync(join(scratch, "ocm-portable-chat-"))
  const source = join(root, "source")
  const archive = join(root, "chat.json")
  try {
    await profile(source, async (api, directory, stream) => {
      const { id } = await data<{ id: string }>(api, "session", {
        title: "Перенос чата",
        location: { directory },
        agent: "build",
        model,
      })
      const route = `session/${id}`
      const attachment = {
        name: "Заметка.txt",
        uri: `data:text/plain;base64,${Buffer.from("Текст вложения: OCM-RULE-PORTABLE").toString("base64")}`,
      }
      const file = join(directory, "allow.txt")
      await (await request(api, `${route}/prompt`, { text: "save-allow", files: [attachment] })).arrayBuffer()
      await stream.next("permission.asked")
      const pending = await data<{ id: string }[]>(api, `${route}/permission`)
      expect(pending).toHaveLength(1)
      expect(existsSync(file)).toBe(false)
      await (
        await request(api, `${route}/permission/${pending[0].id}/reply`, { decision: "once" })
      ).arrayBuffer()
      await (await request(api, `experimental/${route}/wait`, {})).arrayBuffer()
      await stream.next("session.execution.succeeded")
      expect(readFileSync(file, "utf8")).toBe("OpenCode")

      const { info, messages } = await data<{ info: { id: string }; messages: Message[] }>(
        api,
        `experimental/${route}/export`,
      )
      expect(info.id).toBe(id)
      const user = messages.find((m) => m.type === "user")
      expect(user?.text).toBe("save-allow")
      expect(JSON.stringify(user)).toContain(attachment.name)
      expect(tools(messages)).toEqual([["write", "completed"]])
      expect(JSON.stringify(messages.findLast((m) => m.type === "assistant"))).toContain("Ответ получен")
      await Bun.write(archive, JSON.stringify({ info, messages }))
    })
    rmSync(source, { recursive: true, maxRetries: 3 })

    await profile(join(root, "destination"), async (api, directory) => {
      const saved = (await Bun.file(archive).json()) as { info: { id: string }; messages: Message[] }
      const route = `session/${saved.info.id}`
      const history = () => data<Message[]>(api, `${route}/message?order=asc`)
      const checkNoReplay = async () => {
        expect(await data(api, `${route}/permission`)).toEqual([])
        expect(existsSync(join(directory, "allow.txt"))).toBe(false)
        expect(existsSync(source)).toBe(false)
      }
      expect(await data(api, "session")).toEqual([])
      const body = JSON.stringify({ ...saved, location: { directory } })
      for (const repeat of [false, true]) {
        // IDs belong to the imported history. Reimport must not create a duplicate.
        const response = await fetch(`${api.url}/api/experimental/session/import`, {
          method: "POST",
          headers: { ...auth(api), "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(18000),
          redirect: "error",
        })
        if (repeat) {
          expect(response.status).toBe(409)
          await response.arrayBuffer()
        } else {
          if (!response.ok) throw Error(`${repeat ? "Reimport" : "Import"} failed: HTTP ${response.status}`)
          const imported = (await response.json()) as { data: { id: string } }
          expect(imported.data.id).toBe(saved.info.id)
        }
        const sessions = await data<{ id: string }[]>(api, "session")
        expect(sessions.map((s) => s.id)).toEqual([saved.info.id])
        expect(await history()).toEqual(saved.messages)
        await checkNoReplay()
      }

      // Only the attachment contains the marker. Ask the fixture to inspect its actual model input.
      await (await request(api, `${route}/prompt`, { text: "inspect-project-rules" })).arrayBuffer()
      await (await request(api, `experimental/${route}/wait`, {})).arrayBuffer()
      const continued = await history()
      expect(continued.slice(0, saved.messages.length)).toEqual(saved.messages)
      expect(continued.slice(saved.messages.length).map((m) => m.type)).toEqual(["user", "assistant", "idle"])
      expect(JSON.stringify(continued.findLast((m) => m.type === "assistant"))).toContain("RULES[PORTABLE]")
      expect(tools(continued)).toEqual([["write", "completed"]])
      await checkNoReplay()
    })
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
