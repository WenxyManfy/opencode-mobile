// Test-only transport and local providers, shared by the PC and Android service checks.
import assert from "node:assert/strict"
export const model = { providerID: "mobile", id: "test-chat" }
const checkpointProvider = {
  name: "Local compaction test",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: "https://provider.example/v1", apiKey: "local-test-key" },
  models: { "test-chat": { name: "Local checkpoint" } },
}
export const config = JSON.stringify({
  model: "mobile/test-chat",
  providers: {
    xingchi: {
      ...checkpointProvider,
      models: {
        "test-chat": {
          ...checkpointProvider.models["test-chat"],
          capabilities: { input: ["text", "image"], output: ["text"], tools: true },
        },
      },
    },
    "xingchi-2": checkpointProvider,
    "xingchi-3": checkpointProvider,
    mobile: {
      name: "Local test",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://provider.example/v1" },
      models: { "test-chat": { name: "Test chat" } },
    },
  },
})

export type Endpoint = { url: string; password: string; timeout?: number }
export const auth = (api: Endpoint) => ({ authorization: `Basic ${btoa(`opencode:${api.password}`)}` })
export async function request(api: Endpoint, path: string, body?: object | string, method?: string) {
  const bytes = typeof body === "string"
  const verb = method ?? (body === undefined ? "GET" : "POST")
  const route = `${verb} ${path.split("?")[0].replace(/(?:ses|per|pty)_[\w-]+/g, ":id")}`
  const start = Date.now()
  const res = await fetch(`${api.url}/api/${path}`, {
    headers: { ...auth(api), "content-type": bytes ? "application/octet-stream" : "application/json" },
    method: verb,
    body: bytes ? body : JSON.stringify(body),
    // The ARM64 emulator can take longer than the host's socket idle timer. Use
    // one deadline per request so a slow response has a single, known bound.
    timeout: false,
    signal: AbortSignal.timeout(api.timeout ?? 18000),
  }).catch((cause) => {
    throw Error(`${route} failed after ${Date.now() - start} ms`, { cause })
  })
  if (Date.now() - start >= 15000) console.log(`Slow request: ${route} ${Date.now() - start} ms`)
  if (!res.ok) throw Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res
}

export async function events(api: Endpoint) {
  const stop = new AbortController()
  // An SSE connection spans every tool round trip. Bound each wait for an expected
  // event separately, including when the emulator keeps sending unrelated events.
  async function bounded<T>(stage: string, read: () => Promise<T>) {
    const start = Date.now()
    const timer = setTimeout(() => stop.abort(Error(`Event stream timeout: ${stage}`)), api.timeout ?? 30000)
    try {
      return await read()
    } catch (cause) {
      throw Error(`Event stream: ${stage} failed after ${Date.now() - start} ms`, { cause })
    } finally {
      clearTimeout(timer)
    }
  }
  const res = await bounded("connect", () =>
    fetch(`${api.url}/api/event`, { headers: auth(api), timeout: false, signal: stop.signal }),
  )
  if (!res.ok || !res.body) throw Error(`event stream ${res.status}`)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  function next(type: string) {
    return bounded(type, () => readEvent(type))
  }
  async function readEvent(type: string) {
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
      if (event.type === type)
        return event.data as {
          id: string
          delta: string
          file?: string
          event?: string
          sessionID?: string
          revert?: { messageID: string; files?: { file: string }[] }
        }
      if (type === "permission.asked" && event.type === "session.execution.succeeded")
        throw Error("Model finished without asking for permission")
      if (event.type === "session.execution.failed")
        throw Error(`Session execution failed before ${type}: ${event.data.error?.name ?? "unknown"}`)
    }
  }
  try {
    await next("server.connected")
    return { next, close: () => stop.abort() }
  } catch (error) {
    stop.abort()
    throw error
  }
}

export async function permissionChecks(
  api: Endpoint,
  id: string,
  stream: Awaited<ReturnType<typeof events>>,
  inspect: (name: string, content?: string) => void,
) {
  for (const task of ["allow", "deny", "shell"]) {
    const file = task + ".txt"
    await (await request(api, `session/${id}/prompt`, { text: `save-${task}` })).arrayBuffer()
    await stream.next("permission.asked")
    const list = (await (await request(api, `session/${id}/permission`)).json()) as { data: { id: string }[] }
    if (list.data.length !== 1) throw Error(`Unexpected permission count: ${list.data.length}`)
    inspect(file)
    const decision = task === "deny" ? "reject" : "once"
    await request(api, `session/${id}/permission/${list.data[0].id}/reply`, { decision })
    await (await request(api, `experimental/session/${id}/wait`, {})).arrayBuffer()
    inspect(file, task === "deny" ? undefined : task === "shell" ? "agent-check" : "OpenCode")
    await stream.next(task === "deny" ? "session.execution.interrupted" : "session.execution.succeeded")
    if (task === "allow") {
      // This fresh Workspace has no Git. A successful history rewind must not be
      // presented as a file restore: the approved new file still exists on disk.
      const route = `session/${id}`
      const list = (await (await request(api, `${route}/message?order=asc`)).json()).data
      const message = list.findLast((m: { type: string }) => m.type === "user")
      assert.ok(message?.id && message.text === "save-allow")
      const undo = (await (await request(api, `${route}/revert/stage`, { messageID: message.id })).json())
        .data
      assert.equal(undo.messageID, message.id)
      assert.deepEqual(undo.files, [])
      const event = await stream.next("session.revert.staged")
      assert.equal(event.sessionID, id)
      assert.equal(event.revert?.messageID, message.id)
      assert.deepEqual(event.revert?.files, [])
      inspect(file, "OpenCode")
      await (await request(api, `${route}/revert`, undefined, "DELETE")).arrayBuffer()
      assert.equal((await stream.next("session.revert.cleared")).sessionID, id)
      inspect(file, "OpenCode")
      console.log("No Git: rewind reported zero files and the approved write remained on disk")
    }
  }
}

// A fresh location may answer before any provider has registered. Subscribe before
// the first read, then use only model events. Never add an account or send a prompt.
export async function checkCatalog(api: Endpoint, stream: Awaited<ReturnType<typeof events>>) {
  for (let i = 0; i < 12; i++) {
    if (i > 0) await stream.next("model.updated")
    const { data } = (await (await request(api, "model")).json()) as {
      data: { id: string; providerID: string; name: string; variants?: unknown[] }[]
    }
    const available = data.filter((m) => m.id && m.name && m.providerID === "opencode")
    if (available.length && available.some((m) => m.variants?.length)) {
      console.log(`Catalog: ${available.length} OpenCode chat models including effort variants`)
      return
    }
  }
  throw Error("The built-in model catalog did not load")
}

// Exercise the same connect/key route as Desktop. Plugins populate the catalogue asynchronously.
export async function connectProvider(api: Endpoint, stream: Awaited<ReturnType<typeof events>>) {
  const integrations = async () => {
    const list = (await (await request(api, "integration")).json()) as {
      data: { id: string; methods: { type: string }[] }[]
    }
    return list.data.some((i) => i.id === model.providerID && i.methods.some((m) => m.type === "key"))
  }
  while (!(await integrations())) await stream.next("integration.updated")
  await (
    await request(api, `integration/${model.providerID}/connect/key`, { key: "local-test-key" })
  ).arrayBuffer()
}

// The bundled context panel uses these experimental API shapes.
export async function contextChecks(api: Endpoint, id: string) {
  const root = `experimental/session/${id}/context`
  const usage = (await (await request(api, `${root}/usage`)).json()) as { data: { buckets: unknown[] } }
  if (!Array.isArray(usage.data.buckets)) throw Error("Missing session context buckets")
  const raw = (await (await request(api, `${root}/raw?includePrompt=true`)).json()) as {
    data: { parts: unknown[] }
  }
  if (!Array.isArray(raw.data.parts) || !raw.data.parts.length) throw Error("Missing raw context parts")
}

export async function searchChecks(api: Endpoint, id: string) {
  await (await request(api, `session/${id}/prompt`, { text: "save-search" })).arrayBuffer()
  await (await request(api, `experimental/session/${id}/wait`, {})).arrayBuffer()
  const history = (await (await request(api, `session/${id}/message`)).json()) as {
    data: { content?: { type: string; name: string; state: { status: string; content?: unknown } }[] }[]
  }
  const items = history.data.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  for (const [name, expected] of [
    ["glob", "Тест.txt"],
    ["grep", "Проект на Android"],
    ["read", "Проект на Android"],
  ]) {
    const result = items.find((item) => item.type === "tool" && item.name === name)
    if (
      result?.state.status !== "completed" ||
      !JSON.stringify(result.state.content ?? "").includes(expected)
    )
      throw Error(`Unexpected ${name} result: ${JSON.stringify(result?.state)?.slice(0, 270)}`)
  }
}

export async function importCheck(api: Endpoint, id: string, directory: string) {
  const info = (await (await request(api, `session/${id}`)).json()) as { data: object }
  const messages = (await (await request(api, `session/${id}/message?order=asc`)).json()) as {
    data: { id: string }[]
  }
  // An import keeps the exported IDs. Give the copy fresh IDs in this same database.
  const fresh = (old: string) =>
    old.slice(0, 4) +
    crypto
      .randomUUID()
      .replaceAll("-", "")
      .slice(0, old.length - 4)
  const copy = fresh(id)
  const saved = {
    info: { ...info.data, id: copy },
    messages: messages.data.map((m) => ({ ...m, id: fresh(m.id) })),
  }
  const imported = (await (
    await request(api, "experimental/session/import", { ...saved, location: { directory } })
  ).json()) as { data: { id: string } }
  if (imported.data.id !== copy) throw Error("Missing imported session")
  const result = await (await request(api, `session/${imported.data.id}/message`)).text()
  if (!result.includes("Ответ получен")) throw Error("Missing imported history")
  await contextChecks(api, imported.data.id)
  return imported.data.id
}

async function history(api: Endpoint, id: string) {
  const response = await request(api, `session/${id}/message?order=desc&limit=200`)
  const { data } = (await response.json()) as { data: { id: string; type: string; status?: string }[] }
  return data.reverse()
}

// Keep import and continuation separate so a different APK can reopen the same database.
export async function importLongChat(api: Endpoint, directory: string, providerID: string) {
  const location = { directory }
  const model = { providerID, id: "test-chat" }
  const session = (await (
    await request(api, "session", { title: "Local boundary test", location, model })
  ).json()) as { data: { id: string } }
  const id = session.data.id
  await (await request(api, `session/${id}/prompt`, { text: "Seed" })).arrayBuffer()
  await (await request(api, `experimental/session/${id}/wait`, {})).arrayBuffer()
  const info = ((await (await request(api, `session/${id}`)).json()) as { data: object }).data
  const seed = await history(api, id)
  const pair = seed.filter((m) => m.type === "user" || m.type === "assistant")
  assert.deepEqual(
    pair.map((x) => x.type),
    ["user", "assistant"],
  )
  const fresh = (value: string) =>
    value.slice(0, 4) +
    crypto
      .randomUUID()
      .replaceAll("-", "")
      .slice(0, value.length - 4)
  const copy = fresh(id)
  const messages = Array.from({ length: 99 }, () => pair.map((m) => ({ ...m, id: fresh(m.id) }))).flat()
  await (
    await request(api, "experimental/session/import", { info: { ...info, id: copy }, messages, location })
  ).arrayBuffer()
  return { copy, providerID }
}

// The summary must precede the new user message, which must still receive its own reply.
export async function continueLongChat(api: Endpoint, chat: Awaited<ReturnType<typeof importLongChat>>) {
  const { copy, providerID } = chat
  const before = await history(api, copy)
  assert.equal(before.filter((m) => m.type === "assistant").length, 99)
  assert.ok(!before.some((m) => m.type === "compaction"))
  const text = "Continue after 99 steps"
  await (await request(api, `session/${copy}/prompt`, { text })).arrayBuffer()
  await (await request(api, `experimental/session/${copy}/wait`, {})).arrayBuffer()
  const result = await history(api, copy)
  assert.equal(result.filter((m) => m.type === "compaction").length, 1)
  const index = result.findIndex((m) => m.type === "compaction" && m.status === "completed")
  assert.ok(index >= 0 && JSON.stringify(result[index]).includes("Local checkpoint complete"))
  const next = result.slice(index + 1).filter((m) => ["assistant", "user"].includes(m.type))
  assert.deepEqual(
    next.map((m) => m.type),
    ["user", "assistant"],
  )
  assert.ok(JSON.stringify(next[0]).includes(text) && JSON.stringify(next[1]).includes("Ответ получен"))
  console.log(
    `Restored 99-step chat (${providerID}): one completed compaction before the next prompt and reply`,
  )
}

export async function checkRestoredCompaction(api: Endpoint, directory: string, providerID = "xingchi") {
  await continueLongChat(api, await importLongChat(api, directory, providerID))
}

export async function terminal(api: Endpoint, pty: string, commands: string, expected = "verified-pty") {
  const response = await fetch(`${api.url}/api/${pty}/connect-token`, {
    method: "POST",
    headers: { ...auth(api), "content-type": "application/json", "x-opencode-ticket": "1" },
    body: "{}",
    signal: AbortSignal.timeout(api.timeout ?? 10000),
  })
  if (!response.ok) throw Error(`Terminal ticket: ${response.status}`)
  const {
    data: { ticket },
  } = (await response.json()) as { data: { ticket: string } }
  const socket = new WebSocket(
    `${api.url.replace("http:", "ws:")}/api/${pty}/connect?ticket=${encodeURIComponent(ticket)}&cursor=0&attachment_id=preview&input_protocol=1&takeover=true`,
  )
  socket.binaryType = "arraybuffer"
  const done = Promise.withResolvers<void>()
  const timeout = setTimeout(() => done.reject(Error("Terminal timed out")), api.timeout ?? 10000)
  let seen = ""
  socket.onerror = (e) =>
    done.reject(
      Error(
        `WebSocket error: ${e instanceof ErrorEvent ? e.message.replaceAll(ticket, "[redacted]") : e.type}`,
      ),
    )
  socket.onclose = (e) => done.reject(Error(`Socket closed ${e.code}`))
  socket.onmessage = (e) => {
    if (typeof e.data === "string") {
      if (JSON.parse(e.data).type === "replay_complete")
        socket.send(Buffer.concat([Buffer.from([1, 0, 70, 0, 24]), Buffer.from(commands)]))
    } else {
      seen += new TextDecoder().decode(e.data)
      if (seen.includes(expected)) done.resolve()
    }
  }
  try {
    await done.promise
    return seen
  } finally {
    clearTimeout(timeout)
    socket.close()
  }
}
