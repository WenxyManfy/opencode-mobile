import { mkdir, lstat } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { connection, openHost, transcript, type Connection } from "./host"
import versions from "../versions.json"

const home = process.env.OCM_HOME
if (!home) throw Error("OCM_HOME missing")
const directory = join(home, "projects", "Workspace")
const location = { directory }
await Promise.all([directory, join(home, "config")].map((dir) => mkdir(dir, { recursive: true })))
process.chdir(directory)
let host = await openHost(home)
let server: Connection | undefined
let running: Promise<void> | undefined
const rules = [
  { action: "*", resource: "*", effect: "deny" },
  ...["read", "glob", "grep"].map((action) => ({ action, resource: "*", effect: "allow" }) as const),
  { action: "edit", resource: "*", effect: "ask" },
] as const
const create = () => host.sessions.create({ location, title: "Новая сессия", permissions: rules })
const list = () => host.sessions.list({ directory, archived: false, limit: 100 })
let current = (await list()).data[0] ?? (await create())

function emit(data: object) {
  process.stdout.write(JSON.stringify(data) + "\n")
}
async function snapshot() {
  const sessions = (await list()).data.map(({ id, title }) => ({ id, title }))
  const messages = await transcript(host, current.id)
  emit({
    type: "state",
    bun: Bun.version,
    version: versions.opencode,
    sessions,
    messages,
    id: current.id,
    title: current.title,
    agent: current.agent ?? "build",
    model: server?.model ?? "",
  })
}

async function chat(text: string, provider: Connection, agent: string) {
  const sessionID = current.id
  const controller = new AbortController()
  const events = host.events.subscribe({
    types: ["session.text.delta", "permission.asked", "session.tool.called"],
    signal: controller.signal,
  })
  const watch = async () => {
    for await (const event of events) {
      if (event.type === "server.connected" || event.data.sessionID !== sessionID) continue
      if (event.type === "session.text.delta") emit({ type: "delta", text: event.data.delta })
      if (event.type === "session.tool.called") emit({ type: "tool", text: "Выполняется инструмент" })
      if (event.type === "permission.asked") {
        const { id, action, resources } = event.data
        if (action === "edit" && agent === "build")
          emit({ type: "permission", id, text: resources.join(", ") })
        else await host.permission.reply({ sessionID, requestID: id, decision: "reject" })
      }
    }
  }
  const observer = watch().catch(() => {
    if (!controller.signal.aborted) emit({ type: "notice", text: "Поток событий прерван" })
  })
  try {
    if (current.title === "Новая сессия")
      await host.sessions.update({ sessionID, title: text.replace(/\s+/g, " ").slice(0, 64) })
    await host.sessions.switchAgent({ sessionID, agent })
    await host.sessions.switchModel({ sessionID, model: { providerID: "mobile", id: provider.model } })
    await host.sessions.prompt({ sessionID, text })
    await host.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(180_000) })
  } catch {
    await host.sessions.interrupt({ sessionID }).catch(() => {})
    throw Error("prompt")
  } finally {
    controller.abort()
    await observer
    current = await host.sessions.get({ sessionID })
    await snapshot()
  }
}

type Request = Connection & {
  op: string
  id: string
  path: string
  text: string
  agent: string
  allow: boolean
}
async function dispatch(req: Request) {
  const sessionID = current.id
  if (req.op === "stop") return host.sessions.interrupt({ sessionID })
  if (req.op === "reply")
    return host.permission.reply({
      sessionID,
      requestID: req.id,
      decision: req.allow === true ? "once" : "reject",
    })
  if (running) throw Error("busy")
  switch (req.op) {
    case "new":
      current = await create()
      break
    case "open": {
      const found = (await list()).data.find((s) => s.id === req.id)
      if (!found) throw Error("session")
      current = found
      break
    }
    case "connect":
    case "disconnect": {
      const next = req.op === "connect" ? connection(req) : undefined
      await host.close()
      server = undefined
      try {
        host = await openHost(home!, next)
        server = next
      } catch {
        host = await openHost(home!)
        throw Error("connect")
      }
      break
    }
    case "prompt": {
      if (!server || !req.text?.trim()) throw Error("prompt")
      running = chat(req.text.trim(), server, req.agent === "plan" ? "plan" : "build")
        .catch(() => emit({ type: "error", text: "Запрос не выполнен. Проверьте настройки модели." }))
        .finally(() => {
          running = undefined
        })
      return
    }
    case "files": {
      const items = (await host.file.list({ location })).data
        .filter((x) => x.type === "file")
        .map((x) => x.path)
        .slice(0, 200)
      return emit({ type: "files", items })
    }
    case "read":
    case "save": {
      const path = req.path?.trim()
      if (!path || !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,119}$/u.test(path)) throw Error("name")
      const file = await lstat(join(directory, path)).catch((err) => {
        if (err.code !== "ENOENT") throw err
      })
      if (file && (!file.isFile() || file.size > 128 * 1024)) throw Error("file")
      if (req.op === "save") {
        const bytes = new TextEncoder().encode(req.text)
        if (bytes.length > 128 * 1024 || (req.id === "new" && file)) throw Error("file")
        await host.experimental.file.write({ location, path, payload: bytes })
      }
      const bytes = await host.file.read({ location, path })
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      if (text.includes("\0")) throw Error("binary")
      return emit({ type: "file", path, text, saved: req.op === "save" })
    }
    default:
      throw Error("unknown")
  }
  await snapshot()
}

await snapshot()
const commands = createInterface({ input: process.stdin, crlfDelay: Infinity })
try {
  for await (const line of commands) {
    let op: string | undefined
    try {
      const request: Request = JSON.parse(line)
      op = request.op
      if (op === "quit") break
      await dispatch(request)
    } catch {
      const text =
        op === "connect"
          ? "Проверьте HTTPS-адрес, модель и ключ."
          : op === "save" || op === "read"
            ? "Проверьте имя и размер файла (UTF-8, до 128 КБ). Имя нового файла должно быть уникальным."
            : "Не удалось выполнить операцию."
      emit({ type: "error", text })
    }
  }
} finally {
  if (running) await host.sessions.interrupt({ sessionID: current.id }).catch(() => {})
  await running
  await host.close()
}
