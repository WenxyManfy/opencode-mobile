import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { SessionMessage } from "@opencode/core/session/message"
import { service } from "../scripts/bundle"
import { readEndpoint } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { config, events, request } from "./chat-client"

const prompt = "resume-guard-probe"
const callID = "call-resume-guard-probe"
const missingAgent = "resume-guard-probe-missing"
const parentPrompt = "Start the resume guard child"
const nestedPrompt = "Start a nested guard probe"
const middlePrompt = "Wait for the nested test to finish"
const childPrompt = "Write the child crash marker"
const queued = "Queued until I check the child action"
const late = "Late child tool report"
const confirm = "Checked the action; continue without writing"
const model = { providerID: "xingchi", id: "test-chat" }

if (process.env.OCM_RESUME_GUARD_PROBE_PRELOAD === "1") {
  // Only the bundle subprocess preloads this branch. Never send a real request.
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      assert.equal(req.url, "https://provider.example/v1/chat/completions", "Blocked unexpected transport")
      const body = (await req.json()) as {
        model: string
        stream: boolean
        messages: { role: string; content: unknown }[]
        tools?: { function: { name: string } }[]
      }
      assert.equal(body.model, model.id)
      assert.equal(body.stream, true)
      const last = body.messages.at(-1)
      const text = last?.role === "user" ? JSON.stringify(last.content) : ""
      if (text.includes(middlePrompt) && existsSync(join(process.env.OCM_HOME!, "projects/Workspace/child-hold"))) {
        // Keep the middle session on a text step until the parent is handed off.
        return new Promise<Response>(() => {})
      }
      const offered = (name: string) => body.tools?.some((tool) => tool.function.name === name)
      const command = process.platform === "win32"
        ? `Add-Content -Path child-actions.txt -Value x -NoNewline -Encoding ascii
for ($i=0; $i -lt 400 -and (Test-Path child-hold); $i++) { Start-Sleep -Milliseconds 25 }`
        : `printf x >> child-actions.txt
i=0; while [ -f child-hold ] && [ "$i" -lt 400 ]; do sleep 0.025; i=$((i + 1)); done`
      const tool = text.includes(prompt) ? {
        name: "execute", input: { code: `const agentType = typeof agent;
          try { await agent("Probe only", { agent: ${JSON.stringify(missingAgent)} }); }
          catch (error) { return { agentType, error: error.message }; }
          return { agentType };` },
      } : text.includes(parentPrompt) || text.includes(nestedPrompt) ? {
        name: "execute", input: {
          code: `try { return await agent(${JSON.stringify(text.includes(nestedPrompt) ? middlePrompt : childPrompt)}, { agent: "general" }); }
            catch (error) { return { childError: error.message }; }`,
          background: true,
        },
      } : text.includes(childPrompt) ? offered("shell") ? {
        name: "shell", input: { command, description: "Write the disposable child marker" },
      } : {
        name: "execute", input: { code: `return await tools.shell({ command: ${JSON.stringify(command)}, description: "Write the disposable child marker" });` },
      } : undefined
      if (tool) assert.ok(offered(tool.name), `${tool.name} not offered`)
      const id = text.includes(childPrompt) ? "call-child-crash-marker" : callID
      const delta = tool
        ? {
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: {
                  name: tool.name,
                  arguments: JSON.stringify(tool.input),
                },
              },
            ],
          }
        : { content: text.includes(confirm) ? "Child work checked" : "Probe complete" }
      const chunk = {
        id: callID,
        object: "chat.completion.chunk",
        created: 10,
        model: body.model,
        choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: tool ? "tool_calls" : "stop" }],
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      })
    },
    { preconnect: () => {} },
  )
} else {
  const { test } = await import("bun:test")
  async function fixture(home: string, key: Uint8Array) {
    const script = join(home, "server.mjs")
    copyFileSync(service, script)
    const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--preload", import.meta.path, script], {
      cwd: home,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        COMSPEC: process.env.COMSPEC,
        TEMP: home,
        TMP: home,
        USERPROFILE: home,
        HOME: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_DATA_HOME: join(home, "data"),
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        OCM_HOME: home,
        OCM_KEY_STDIN: "1",
        OCM_RESUME_SESSIONS: "1",
        OCM_RESUME_GUARD_PROBE_PRELOAD: "1",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    })
    const startup = setTimeout(() => proc.kill(), 30_000)
    try {
      proc.stdin.write(key)
      await proc.stdin.flush()
      const { port, password } = await readEndpoint(proc.stdout)
      return {
        url: `http://127.0.0.1:${port}`, password, timeout: 15_000,
        terminate: async () => { proc.kill(); await proc.exited },
        close: async () => {
          const stop = setTimeout(() => proc.kill(), 6000)
          try {
            if (proc.exitCode === null) await proc.stdin.end()
            await proc.exited
          } finally {
            if (proc.exitCode === null) { proc.kill(); await proc.exited }
            clearTimeout(stop)
          }
        },
      }
    } catch (err) {
      proc.kill()
      await proc.exited
      throw err
    } finally {
      clearTimeout(startup)
    }
  }
  type API = Awaited<ReturnType<typeof fixture>>
  type Message = (typeof SessionMessage.Info)["Encoded"]
  async function data<T>(api: API, route: string, body?: object) {
    return ((await (await request(api, route, body)).json()) as { data: T }).data
  }
  async function configured(home: string, joinChildren = false) {
    await Bun.write(join(home, "config", "opencode.json"), JSON.stringify({
      ...JSON.parse(config),
      experimental: { codemode_agents: true, full_codemode: true, subagent_join: joinChildren },
    }))
  }
  async function catalog(api: API, directory: string) {
    const stream = await events(api)
    try {
      const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      while (true) {
        const plugins = await data<{ id?: string; state: { status: string; error?: string } }[]>(api, `plugin?${query}`)
        const agentPlugin = plugins.find((plugin) => plugin.id === "opencode.tool.codemode-agents")
        if (agentPlugin?.state.status === "failed") throw Error(agentPlugin.state.error)
        if (agentPlugin?.state.status === "active") break
        await stream.next("plugin.updated")
      }
      while (!(await data<(typeof model)[]>(api, `model?${query}`)).some((m) => m.providerID === model.providerID && m.id === model.id)) {
        await stream.next("model.updated")
      }
    } finally {
      stream.close()
    }
  }
  test("bundled service: execute reaches agent() without starting a child", async () => {
    const home = mkdtempSync(join(scratch, "ocm-resume-guard-"))
    const directory = join(home, "projects", "Workspace")
    try {
      await configured(home)
      const api = await fixture(home, randomBytes(32))
      try {
        await catalog(api, directory)
        const { id } = await data<{ id: string }>(api, "session", {
          title: "Resume guard probe",
          location: { directory },
          agent: "build",
          model,
          // Fail closed even if the probe's deliberately nonexistent agent ever becomes a real role.
          permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
        })
        const route = `session/${id}`
        await (await request(api, `${route}/prompt`, { text: prompt })).arrayBuffer()
        await (await request(api, `experimental/${route}/wait`, {})).arrayBuffer()
        const messages = await data<Message[]>(api, `${route}/message?order=asc`)
        const assistant = messages.filter((m) => m.type === "assistant")
        const result = assistant.flatMap((m) => m.content).find((p) => p.type === "tool" && p.id === callID)
        assert.ok(result?.type === "tool" && result.state.status === "completed", JSON.stringify(result?.type === "tool" ? result.state : assistant).slice(0, 600))
        const output = result.state.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        assert.match(output, /"agentType":"function"/)
        assert.match(output, /Unknown agent: resume-guard-probe-missing/)
        assert.deepEqual(await data<unknown[]>(api, `session?parentID=${id}`), [])
      } finally {
        await api.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 75_000)

  test.each(["crash", "handoff", "descendant"])("bundled service: %s keeps an interrupted agent child and its inbox parked", async (mode) => {
    const home = mkdtempSync(join(scratch, "ocm-child-crash-"))
    const directory = join(home, "projects", "Workspace")
    const hold = join(directory, "child-hold")
    const marker = join(directory, "child-actions.txt")
    const key = randomBytes(32)
    const until = async <T>(fn: () => Promise<T | undefined>, label: string) => {
      const end = Date.now() + 15_000
      for (;;) {
        const value = await fn()
        if (value !== undefined) return value
        assert.ok(Date.now() < end, label)
        await Bun.sleep(25)
      }
    }
    try {
      await configured(home, mode === "descendant")
      await Bun.write(hold, "wait")
      const api = await fixture(home, key)
      let route: string
      let childRoute: string
      try {
        await catalog(api, directory)
        const { id } = await data<{ id: string }>(api, "session", {
          title: "Resume child check",
          location: { directory },
          agent: "build",
          model,
          permissions: [
            { action: "execute", resource: "*", effect: "allow" },
            { action: "subagent", resource: "general", effect: "allow" },
          ],
        })
        route = `session/${id}`
        await (await request(api, `${route}/prompt`, { text: mode === "descendant" ? nestedPrompt : parentPrompt })).arrayBuffer()
        const child = await until(async () => (await data<{ id: string }[]>(api, `session?parentID=${id}`))[0], "Code Mode child did not start")
        childRoute = `session/${child.id}`
        if (mode === "descendant") {
          const nested = await data<{ id: string }>(api, "session", {
            parentID: child.id, title: "Nested action", agent: "general", model,
            permissions: [{ action: "execute", resource: "*", effect: "allow" }],
          })
          childRoute = `session/${nested.id}`
          await (await request(api, `${childRoute}/prompt`, { text: childPrompt })).arrayBuffer()
        }
        const permission = await until(async () => (await data<{ id: string; action: string }[]>(api, `${childRoute}/permission`))[0], "Child did not ask for shell permission")
        assert.equal(permission.action, "shell")
        await (await request(api, `${childRoute}/permission/${permission.id}/reply`, { decision: "once" })).arrayBuffer()
        await until(async () => existsSync(marker) && Bun.file(marker).size > 0 ? true : undefined, "Child did not write the marker")
        assert.equal(readFileSync(marker, "utf8"), "x")
        const live = await data<Message[]>(api, `${childRoute}/message?order=asc`)
        assert.ok(live.some((m) => m.type === "assistant" && m.content.some((p) => p.type === "tool" && p.state.status === "running")), "Child action already settled")
        await (await request(api, `${childRoute}/prompt`, { text: queued, delivery: "queue", resume: false })).arrayBuffer()
        await (await request(api, `${childRoute}/synthetic`, { text: late, resume: false })).arrayBuffer()
        // Only a planned handoff saves the parent script's wait. A hard crash
        // reports it as cancelled; neither path may drain the unchecked child.
        if (mode !== "crash") await (await request(api, "experimental/persistent-pty/handoff", {})).arrayBuffer()
      } finally {
        await api.terminate()
        rmSync(hold, { force: true })
      }
      const next = await fixture(home, key)
      try {
        // The parent's original execute was backgrounded. Wait for its recovered result to
        // deliver before inspecting the child, so the guard cannot pass before it is exercised.
        const result = await until(async () => {
          const messages = await data<Message[]>(next, `${route}/message?order=asc`)
          return messages.find((m) => m.type === "synthetic" && m.metadata?.source === "codemode")
        }, "Resumed Code Mode result did not reach the parent")
        const history = await data<Message[]>(next, `${childRoute}/message?order=asc`)
        assert.deepEqual(history.filter((m) => m.type === "idle").map((m) => m.outcome), ["interrupted"])
        const inbox = await (await request(next, `${childRoute}/inbox`)).text()
        assert.ok(inbox.includes(queued) && inbox.includes(late))
        assert.ok(result.type === "synthetic")
        if (mode !== "crash") assert.match(result.text, /Результат действия неизвестен/)
        else assert.equal(result.metadata?.state, "cancelled")
        assert.equal(readFileSync(marker, "utf8"), "x")
        await (await request(next, `${childRoute}/prompt`, { text: confirm })).arrayBuffer()
        await (await request(next, `experimental/${childRoute}/wait`, {})).arrayBuffer()
        const after = JSON.stringify(await data<Message[]>(next, `${childRoute}/message?order=asc`))
        assert.match(after, /Child work checked/)
        assert.equal(after.split(queued).length, 2)
        assert.equal(after.split(late).length, 2)
        assert.equal(readFileSync(marker, "utf8"), "x")
      } finally {
        await next.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 })
    }
  }, 90_000)
}
