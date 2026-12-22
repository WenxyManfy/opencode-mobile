import { OpenCode } from "@opencode/sdk"
import { join } from "node:path"
import versions from "../versions.json"

export type Connection = { url: string; model: string; key: string; responses: boolean }

export function connection(input: Connection): Connection {
  const url = new URL(input.url)
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw Error("URL")
  const model = input.model.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,160}$/.test(model) || !input.key.trim()) throw Error("Model")
  return {
    url: url.href.replace(/\/+$/, ""),
    model,
    key: input.key.trim(),
    responses: input.responses === true,
  }
}

export async function openHost(home: string, server?: Connection) {
  const api = "@opencode/ai/providers/openai-compatible"
  // Only the outgoing model request receives a real key. It never appears in the
  // SDK configuration, workspace, process arguments or environment.
  const content = server
    ? {
        model: `mobile/${server.model}`,
        providers: {
          mobile: {
            name: "Mobile",
            package: server.responses ? `${api}/responses` : api,
            settings: { baseURL: server.url, apiKey: "local-placeholder" },
            models: { [server.model]: { name: server.model } },
          },
        },
      }
    : {}
  return OpenCode.create({
    app: { name: "opencode-mobile", version: versions.opencode },
    database: { path: join(home, "sessions.sqlite") },
    config: {
      directory: join(home, "config"),
      project: false,
      claude: false,
      content: JSON.stringify(content),
    },
    instructions: { claude: false },
    models: { fetch: false },
    fs: { filewatcher: false, fff: false },
    fetch: async (input, init) => {
      const req = new Request(input, init)
      if (!server || req.url !== server.url + (server.responses ? "/responses" : "/chat/completions")) {
        throw Error("Only the configured provider is available")
      }
      req.headers.set("authorization", `Bearer ${server.key}`)
      return fetch(req, { redirect: "error" })
    },
  })
}

export type Host = Awaited<ReturnType<typeof openHost>>

export async function transcript(host: Host, sessionID: string) {
  const page = await host.message.list({ sessionID, limit: 80, order: "desc" })
  const items: Array<{ role: string; text: string }> = []
  let remaining = 160_000
  for (const msg of page.data) {
    if (remaining <= 0) break
    if (msg.type !== "user" && msg.type !== "assistant") continue
    const body =
      msg.type === "user"
        ? msg.text
        : msg.content
            .map((p) => {
              if (p.type === "text") return p.text
              if (p.type === "tool") return `→ ${p.name}`
              return ""
            })
            .filter(Boolean)
            .join("\n")
    const text =
      msg.type === "assistant" && msg.error
        ? `${body}\nОшибка запроса. Проверьте модель и подключение.`
        : body
    if (text)
      items.unshift({ role: msg.type, text: text.length > remaining ? text.slice(0, remaining) + "…" : text })
    remaining -= text.length
  }
  return items
}
