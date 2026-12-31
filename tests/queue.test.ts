import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { SessionMessage } from "@opencode/core/session/message"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { config, events, request } from "./chat-client"
import { projectSession } from "./project-client"

test("bundled service: a queued edit is delivered once and write approval is not reused", async () => {
  const home = mkdtempSync(join(scratch, "ocm-queue-"))
  const directory = join(home, "projects/Workspace")
  const file = join(directory, "allow.txt")
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const stream = await events(api)
      try {
        const { id, projectID } = await projectSession(api, directory)
        const route = `session/${id}`
        const saved = `permission/saved?projectID=${encodeURIComponent(projectID)}`
        const data = async (path: string, body?: object) =>
          (await (await request(api, path, body)).json()).data
        const inbox = async () => {
          const items: { id: string; delivery: string; payload: { text: string } }[] = await data(
            `${route}/inbox`,
          )
          return items.map(({ id, delivery, payload }) => ({ id, delivery, text: payload.text }))
        }
        const enqueue = async (text: string) => {
          const item = await data(`${route}/prompt`, { text, delivery: "queue" })
          return { id: item.id as string, delivery: "queue", text }
        }
        const history = async () => {
          const messages: (typeof SessionMessage.Info)["Encoded"][] = await data(`${route}/message?order=asc`)
          return { messages, users: messages.filter((m) => m.type === "user") }
        }
        const askWrite = async () => {
          await data(`${route}/prompt`, { text: "save-allow" })
          const asked = await stream.next("permission.asked")
          const pending = await data(`${route}/permission`)
          expect(pending).toHaveLength(1)
          expect(pending[0]).toMatchObject({
            id: asked.id,
            sessionID: id,
            action: "edit",
            resources: ["allow.txt"],
          })
          expect(existsSync(file)).toBe(false)
          return asked.id
        }

        const first = await askWrite()
        const removed = await enqueue("Discard this prompt")
        const draft = await enqueue("Original prompt")
        expect(await inbox()).toEqual([removed, draft])

        // Desktop edits text by admitting the replacement before cancelling the original.
        const edited = await enqueue("Edited prompt")
        await request(api, `${route}/inbox/${draft.id}`, undefined, "DELETE")
        expect(await inbox()).toEqual([removed, edited])
        await request(api, `${route}/inbox/${removed.id}`, undefined, "DELETE")
        const item = `${route}/inbox/${edited.id}`
        await request(api, item, { delivery: "steer" }, "PATCH")
        expect(await inbox()).toEqual([{ ...edited, delivery: "steer" }])
        await request(api, item, { delivery: "queue" }, "PATCH")
        expect(await inbox()).toEqual([edited])
        expect((await history()).users.map((m) => m.text)).toEqual(["save-allow"])
        expect(existsSync(file)).toBe(false)

        await request(api, `${route}/permission/${first}/reply`, { decision: "once" })
        await stream.next("session.execution.succeeded")
        await (await request(api, `experimental/${route}/wait`, {})).arrayBuffer()
        expect(readFileSync(file, "utf8")).toBe("OpenCode")
        expect(await inbox()).toEqual([])
        expect(await data(`${route}/permission`)).toEqual([])
        expect(await data(saved)).toEqual([])
        const { messages, users } = await history()
        expect(users.map((m) => m.text)).toEqual(["save-allow", edited.text])
        expect(users[1].id).toBe(edited.id)
        const replies = messages.slice(messages.indexOf(users[1]) + 1).filter((m) => m.type === "assistant")
        expect(replies).toHaveLength(1)
        const text = replies[0].content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
        expect(text).toBe("Ответ получен")

        // Restore the same precondition so a repeated write would be visible on disk.
        rmSync(file)
        const second = await askWrite()
        expect(second).not.toBe(first)
        await request(api, `${route}/permission/${second}/reply`, { decision: "reject" })
        await stream.next("session.execution.interrupted")
        await (await request(api, `experimental/${route}/wait`, {})).arrayBuffer()
        expect(existsSync(file)).toBe(false)
        expect(await data(`${route}/permission`)).toEqual([])
        expect(await data(saved)).toEqual([])
        expect((await history()).users.map((m) => m.text)).toEqual(["save-allow", edited.text, "save-allow"])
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
