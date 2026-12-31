import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"
import { launch, loopbackFixtureOrigin } from "../scripts/service"
import { root } from "../scripts/native"
import { scratch } from "../scripts/tools"
import { events, request, type Endpoint } from "./chat-client"
import { projectSession } from "./project-client"

const host = "127.0.0.1"
const header = "synthetic-mcp-header"
const marker = "MCP_FIXTURE_ECHO:"
const tool = "fixture_echo"
const notes = "docs://fixture/help"

// A real Streamable HTTP MCP SDK peer and a synthetic model on one ephemeral
// loopback server. It never needs a provider account, external host or OAuth.
function fixture() {
  const calls: string[] = []
  const sessions = new Map<string, { server: McpServer; transport: WebStandardStreamableHTTPServerTransport }>()
  const opened: McpServer[] = []
  let initializations = 0
  let untrusted = 0
  let missingHeader = 0
  let unavailable = 0
  const completions = (body: { model: string; messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }) => {
    const last = body.messages.at(-1)
    const text = JSON.stringify(last?.content ?? "")
    const offered = body.tools?.some((t) => t.function.name === tool) ?? false
    const wantsCall = last?.role === "user" && text.includes("mcp-fixture-call")
    if (wantsCall && !offered) throw Error("Connected MCP tool missing from model request")
    const content = last?.role === "user" && text.includes("mcp-fixture-catalog")
      ? offered ? "MCP_TOOL_PRESENT" : "MCP_TOOL_ABSENT"
      : "MCP_FIXTURE_DONE"
    const delta = wantsCall
      ? { role: "assistant", tool_calls: [{ index: 0, id: "call-fixture-echo", type: "function",
        function: { name: tool, arguments: JSON.stringify({ text: "hello" }) } }] }
      : { role: "assistant", content }
    const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 10, model: body.model,
      choices: [{ index: 0, delta, finish_reason: wantsCall ? "tool_calls" : "stop" }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    })
  }
  const http = Bun.serve({
    hostname: host,
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname
      if (path === "/untrusted") {
        untrusted++
        return new Response("Project-local config must not connect", { status: 403 })
      }
      if (path === "/unavailable") {
        unavailable++
        return new Response("Unavailable fixture", { status: 503 })
      }
      if (path === "/v1/chat/completions" && req.method === "POST") {
        if (req.headers.get("authorization") !== "Bearer local-mcp-fixture-key")
          return new Response("Wrong fixture key", { status: 401 })
        return completions(await req.json())
      }
      if (path !== "/mcp") return new Response(null, { status: 404 })
      if (req.headers.get("x-ocm-fixture") !== header) {
        missingHeader++
        return new Response("Configured header missing", { status: 403 })
      }
      const id = req.headers.get("mcp-session-id")
      if (id) return sessions.get(id)?.transport.handleRequest(req) ?? new Response(null, { status: 404 })
      if (req.method !== "POST" || (await req.clone().json()).method !== "initialize")
        return new Response(null, { status: 405 })
      initializations++
      const server = new McpServer({ name: "fixture", title: "Mobile MCP fixture", version: "1.0.0" })
      server.server.registerCapabilities({ tools: { listChanged: true } })
      server.server.setRequestHandler("tools/list", async () => ({ tools: [{
        name: "echo", description: "Echo only synthetic test content",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
      }] }))
      server.server.setRequestHandler("tools/call", async (message) => {
        if (message.params.name !== "echo" || typeof message.params.arguments?.text !== "string")
          return { isError: true, content: [{ type: "text", text: "Invalid fixture input" }] }
        const text = message.params.arguments.text
        calls.push(text)
        return { content: [{ type: "text", text: marker + text }] }
      })
      server.registerResource("Fixture notes", notes, {}, async () => ({
        contents: [{ uri: notes, mimeType: "text/plain", text: "Synthetic help" }],
      }))
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (session) => void sessions.set(session, { server, transport }),
        onsessionclosed: (session) => void sessions.delete(session),
      })
      opened.push(server)
      await server.connect(transport)
      return transport.handleRequest(req)
    },
  })
  const origin = `http://${host}:${http.port}`
  return {
    origin, calls,
    initializations: () => initializations,
    untrusted: () => untrusted,
    missingHeader: () => missingHeader,
    unavailable: () => unavailable,
    close: async () => {
      await Promise.all(opened.map((server) => server.close().catch(() => {})))
      await http.stop(true)
    },
  }
}


// Never create fixture profiles inside a checkout, even through a directory
// alias or when a caller overrides OCM_TEST_TMP. Only clean up our own child.
function isolatedHome() {
  const base = realpathSync(scratch)
  const checkout = realpathSync(root)
  const inside = relative(checkout, base)
  if (inside === "" || (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(".." + sep)))
    throw Error("MCP fixture scratch is inside the source checkout")
  for (let ancestor = base; ; ancestor = dirname(ancestor)) {
    if (existsSync(join(ancestor, ".git"))) throw Error("MCP fixture scratch is inside a Git checkout")
    if (dirname(ancestor) === ancestor) break
  }
  const created = mkdtempSync(join(base, "ocm-mcp-mobile-"))
  const home = realpathSync(created)
  if (dirname(home) !== base || !lstatSync(created).isDirectory())
    throw Error("Unexpected MCP fixture profile path")
  return {
    home,
    cleanup: () => {
      if (!existsSync(created)) return
      if (!lstatSync(created).isDirectory() || realpathSync(created) !== home || dirname(home) !== base)
        throw Error("MCP fixture profile changed; refusing cleanup")
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

test("test preload only accepts a literal origin on an ephemeral IPv4 loopback port", () => {
  expect(loopbackFixtureOrigin("http://127.0.0.1:23456")).toBe("http://127.0.0.1:23456")
  for (const invalid of ["https://127.0.0.1:23456", "http://localhost:23456", "http://0.0.0.0:23456",
    "http://127.0.0.1", "http://127.0.0.1:80", "http://user@127.0.0.1:23456",
    "http://127.0.0.1:23456/path", "http://127.0.0.1:23456?query", "http://127.0.0.1:23456/"])
    expect(() => loopbackFixtureOrigin(invalid)).toThrow()
})

type Server = { name: string; title?: string; status: { status: string; error?: string } }

test("mobile bundled MCP: explicit connection, ordinary tools and permission, disconnect/reconnect, remote config and project isolation", async () => {
  const { home, cleanup } = isolatedHome()
  const key = randomBytes(32)
  let closePeer: (() => Promise<void>) | undefined
  try {
    const peer = fixture()
    closePeer = peer.close
    const preload = { mode: "loopback", origin: peer.origin } as const
    const remote = {
      type: "remote", url: peer.origin + "/mcp", headers: { "x-ocm-fixture": header },
      oauth: false, protocol: "legacy", pool: false, codemode: false,
      timeout: { startup: 5000, catalog: 5000, execution: 5000 },
    }
    await Bun.write(join(home, "config/opencode.json"), JSON.stringify({
      model: "xingchi/test-chat",
      providers: { xingchi: {
        name: "Synthetic model", package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: peer.origin + "/v1", apiKey: "local-mcp-fixture-key" },
        models: { "test-chat": { name: "Synthetic chat", capabilities: { input: ["text"], output: ["text"], tools: true } } },
      } },
      mcp: { servers: { fixture: { ...remote, disabled: true } } },
    }))
    const directory = join(home, "projects", "MCP fixture")
    await Bun.write(join(directory, "opencode.json"), JSON.stringify({
      mcp: { servers: { untrusted: { ...remote, url: peer.origin + "/untrusted" } } },
    }))
    const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
    const servers = async (api: Endpoint): Promise<Server[]> =>
      (await (await request(api, `mcp?${query}`)).json()).data
    const untilStatus = async (api: Endpoint, name: string, expected: string) => {
      const deadline = Date.now() + 10000
      let last: Server | undefined
      do {
        last = (await servers(api)).find((server) => server.name === name)
        if (last?.status.status === expected) return last
        await Bun.sleep(100)
      } while (Date.now() < deadline)
      throw Error(`Fixture server ${name} expected ${expected}, last status ${last?.status.status ?? "missing"}`)
    }
    const route = (name: string, action?: string) =>
      `experimental/mcp/${name}${action ? "/" + action : ""}?${query}`
    const catalog = async (api: Endpoint) =>
      (await (await request(api, `mcp/resource?${query}`)).json()).data.resources as { server: string; uri: string }[]
    const api = await launch(home, 0, preload, key)
    try {
      await untilStatus(api, "fixture", "disabled")
      expect((await servers(api)).map((s) => s.name)).toEqual(["fixture"])
      expect(peer.initializations()).toBe(0)
      expect(peer.untrusted()).toBe(0)
      const unauthorized = await fetch(`${api.url}/api/mcp?${query}`, { signal: AbortSignal.timeout(5000), redirect: "error" })
      expect(unauthorized.status).toBe(401)
      await unauthorized.arrayBuffer()

      expect((await request(api, route("fixture", "connect"), {}, "POST")).status).toBe(204)
      const connected = await untilStatus(api, "fixture", "connected")
      expect(connected.title).toBe("Mobile MCP fixture")
      expect(peer.initializations()).toBeGreaterThan(0)
      expect(await catalog(api)).toContainEqual(expect.objectContaining({ server: "fixture", uri: notes }))

      for (const decision of ["reject", "once"]) {
        const { id } = await projectSession(api, directory)
        const stream = await events(api)
        try {
          await (await request(api, `session/${id}/prompt`, { text: "mcp-fixture-call" })).arrayBuffer()
          await stream.next("permission.asked")
          const pending = (await (await request(api, `session/${id}/permission`)).json()).data
          expect(pending).toHaveLength(1)
          expect(pending[0].action).toBe(tool)
          expect(peer.calls).toEqual([])
          await request(api, `session/${id}/permission/${pending[0].id}/reply`, { decision })
          await stream.next(decision === "reject" ? "session.execution.interrupted" : "session.execution.succeeded")
          expect(peer.calls).toEqual(decision === "reject" ? [] : ["hello"])
          if (decision === "once") {
            const history = await (await request(api, `session/${id}/message?order=asc`)).text()
            expect(history).toContain(marker + "hello")
          }
        } finally { stream.close() }
      }

      const initialized = peer.initializations()
      expect((await request(api, route("fixture", "disconnect"), {}, "POST")).status).toBe(204)
      await untilStatus(api, "fixture", "disabled")
      expect(await catalog(api)).toEqual([])
      const { id } = await projectSession(api, directory)
      const stream = await events(api)
      try {
        await (await request(api, `session/${id}/prompt`, { text: "mcp-fixture-catalog" })).arrayBuffer()
        await stream.next("session.execution.succeeded")
        expect(await (await request(api, `session/${id}/message?order=asc`)).text()).toContain("MCP_TOOL_ABSENT")
      } finally { stream.close() }

      await request(api, route("fixture", "connect"), {}, "POST")
      await untilStatus(api, "fixture", "connected")
      expect(peer.initializations()).toBeGreaterThan(initialized)
      expect((await request(api, route("runtime"), { config: remote }, "PUT")).status).toBe(204)
      await untilStatus(api, "runtime", "connected")
      expect((await request(api, route("runtime"), undefined, "DELETE")).status).toBe(204)
      expect((await servers(api)).some((s) => s.name === "runtime")).toBe(false)
      await request(api, route("unavailable"), { config: { ...remote, url: peer.origin + "/unavailable" } }, "PUT")
      expect((await untilStatus(api, "unavailable", "failed")).status.error).toBeTruthy()
      expect(peer.unavailable()).toBeGreaterThan(0)
      await request(api, route("unavailable"), undefined, "DELETE")
      expect(peer.untrusted()).toBe(0)
      expect(peer.missingHeader()).toBe(0)
    } finally { await api.close() }

    // Runtime connection overrides are not silently persisted into trusted or project config.
    const initialized = peer.initializations()
    const restarted = await launch(home, 0, preload, key)
    try {
      await untilStatus(restarted, "fixture", "disabled")
      expect((await servers(restarted)).map((s) => s.name)).toEqual(["fixture"])
      expect(peer.initializations()).toBe(initialized)
      expect(peer.untrusted()).toBe(0)
    } finally { await restarted.close() }
  } finally {
    try { await closePeer?.() } finally {
      key.fill(0)
      cleanup()
    }
  }
}, 90000)
