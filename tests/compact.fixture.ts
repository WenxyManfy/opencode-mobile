// Exercises the actual v2 plugin host with a local, deterministic model transport.
import { OpenCode } from "@opencode/sdk"
import { join } from "node:path"
import assert from "node:assert/strict"
import compact from "../.opencode/plugins/early-compact"

const home = process.env.OCM_TEST_HOME
if (!home || home !== process.cwd()) throw Error("Isolated test directory required")
const model = { providerID: "xingchi", id: "local-test" }
let prompts = 0
const provider = {
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: "https://fixture.invalid/v1", apiKey: "local-placeholder" },
  models: { [model.id]: { name: "Local test" } },
}
const host = await OpenCode.create({
  plugins: [compact],
  database: { path: join(home, "test.sqlite") },
  config: {
    directory: home,
    project: false,
    claude: false,
    content: JSON.stringify({
      providers: { xingchi: provider },
      model: "xingchi/local-test",
      compaction: { auto: false, keep: { tokens: 100 } },
    }),
  },
  models: { fetch: false },
  instructions: { claude: false },
  fs: { filewatcher: false, fff: false },
  fetch: async (input, init) => {
    const request = new Request(input, init)
    assert.equal(request.url, "https://fixture.invalid/v1/chat/completions")
    const body = (await request.json()) as { stream: boolean; messages: unknown[] }
    const summary = `## Objective
- Test the plugin locally.
## Requirements
- No network.
## Decisions
- Use a local provider.
## Work State
### Completed
- Replied to the test prompts.
### Active
- (none)
### Blocked
- (none)
## Next Move
1. Check the shortened context.
## Relevant Files
- (none)
## Important Context
- This is an isolated test.`
    const message = {
      role: "assistant",
      content: JSON.stringify(body.messages).includes("## Objective") ? summary : "Local test response",
    }
    const response = { id: `local-${++prompts}`, created: 1, model: model.id }
    if (!body.stream)
      return Response.json({ ...response, choices: [{ index: 0, message, finish_reason: "stop" }] })
    const chunk = {
      ...response,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: message, finish_reason: "stop" }],
    }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    })
  },
})
try {
  const session = await host.sessions.create({
    location: { directory: home },
    title: "Local compaction check",
    model,
  })
  const query = { sessionID: session.id }
  const started = Promise.withResolvers<void>()
  const monitor = new AbortController()
  const listener = (async () => {
    for await (const event of host.events.subscribe({
      types: ["session.compaction.started"],
      signal: monitor.signal,
    })) {
      if (event.type === "session.compaction.started" && event.data.sessionID === session.id)
        started.resolve()
    }
  })().catch(() => {})
  try {
    for (let i = 1; i <= 70; i++) {
      await host.sessions.prompt({ ...query, text: `local ${i}` })
      await host.experimental.session.wait(query)
      if (i === 1 || i === 69) {
        const page = await host.message.list({ ...query, type: "compaction" })
        assert.equal(page.data.length, 0, "premature compaction")
        assert.equal(prompts, i)
      }
    }
    await Promise.race([
      started.promise,
      new Promise((_, reject) => {
        setTimeout(
          () => reject(Error(`No compaction after 70 test prompts (${prompts} local calls)`)),
          5000,
        ).unref()
      }),
    ])
    await host.experimental.session.wait(query)
    const page = await host.message.list({ ...query, type: "compaction" })
    assert.equal(page.data.length, 1)
    const result = page.data[0]
    assert.ok(
      result.type === "compaction" && result.status === "completed",
      JSON.stringify(result).slice(0, 700),
    )
    const context = await host.sessions.context(query)
    assert.ok(context.filter((message) => message.type === "assistant").length < 70)
    console.log("Local SDK compaction completed at step 70")
  } finally {
    monitor.abort()
    await listener
  }
} finally {
  await host.close()
}
