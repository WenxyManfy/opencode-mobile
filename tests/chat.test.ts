import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { desktopEnv, launch } from "../scripts/service"
import { scratch, work } from "../scripts/tools"
import { client } from "../scripts/desktop"
import {
  auth,
  config,
  connectProvider,
  contextChecks,
  events,
  importCheck,
  model,
  permissionChecks,
  request,
  searchChecks,
} from "./chat-client"

test("bundled server: live chat, SSE, permissions, files, restart and Desktop", async () => {
  const home = mkdtempSync(join(scratch, "ocm-chat-"))
  const directory = join(home, "projects/Workspace")
  const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  await Bun.write(join(home, "config/opencode.json"), config)
  try {
    const key = randomBytes(32)
    const api = await launch(home, 0, true, key)
    let id: string
    let imported: string
    try {
      const stream = await events(api)
      try {
        await connectProvider(api, stream)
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
        await stream.next("session.execution.succeeded")
        await contextChecks(api, id)
        await permissionChecks(api, id, stream, (name, expected) => {
          const file = join(directory, name)
          if (expected === undefined) expect(existsSync(file)).toBe(false)
          else {
            const bytes = readFileSync(file)
            // Windows PowerShell redirects output as UTF-16LE; pwsh and sh default to UTF-8.
            const text = new TextDecoder(bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" : "utf-8").decode(
              bytes,
            )
            expect(text.trimEnd()).toBe(expected)
          }
        })
        await request(
          api,
          `experimental/fs/write?${location}&path=${encodeURIComponent("src/Тест.txt")}`,
          "Проект на Android",
        )
        expect(await (await request(api, `fs/list?${location}&path=src`)).text()).toContain("Тест.txt")
        if (Bun.which("rg")) await searchChecks(api, id)
        imported = await importCheck(api, id, directory)
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
    const db = new Database(join(home, "sessions.sqlite"), { readonly: true })
    try {
      const encrypted = db
        .query<{ value: string }, []>("SELECT value FROM credential WHERE integration_id='mobile'")
        .get()
      expect(JSON.parse(encrypted!.value).ocm1).toBeString()
      expect(encrypted!.value).not.toContain("local-test-key")
    } finally {
      db.close()
    }
    const restarted = await launch(home, Number(new URL(api.url).port), true, key)
    try {
      expect((await fetch(restarted.url + "/api/session", { headers: auth(api) })).status).toBe(401)
      const credentials = await (await request(restarted, "credential")).text()
      expect(credentials.includes("local-test-key")).toBe(true)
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
    // The installed app can reopen imported chats long after their provider was removed.
    rmSync(join(home, "config/opencode.json"))
    const offline = await launch(home, 0, true, key)
    try {
      await contextChecks(offline, id)
      await contextChecks(offline, imported)
    } finally {
      await offline.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
