// Exercises the actual v2 plugin host with a local, deterministic model transport.
import { OpenCode } from "@opencode/sdk"
import { join } from "node:path"
import assert from "node:assert/strict"
import compact from "../.opencode/plugins/early-compact"

const home = process.env.OCM_TEST_HOME
if (!home || home !== process.cwd()) throw Error("Isolated test directory required")
const model = { providerID: "xingchi-2", id: "local-test" }
let prompts = 0
let runningTools = false
let reads = 0
const checkpoints: number[] = []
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
      providers: { [model.providerID]: provider },
      model: `${model.providerID}/${model.id}`,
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
    // The second cycle includes the text of the first checkpoint on every request.
    const summarizing = JSON.stringify(body.messages).includes("Return only the structured summary")
    if (summarizing) checkpoints.push(reads)
    const tool = runningTools && !summarizing && reads < 72
    const message = tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call-${++reads}`,
              type: "function",
              function: { name: "read", arguments: JSON.stringify({ path: `part-${reads}.txt` }) },
            },
          ],
        }
      : { role: "assistant", content: summarizing ? summary : "Local test response" }
    const response = { id: `local-${++prompts}`, created: 1, model: model.id }
    if (!body.stream)
      return Response.json({ ...response, choices: [{ index: 0, message, finish_reason: "stop" }] })
    const chunk = {
      ...response,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: message, finish_reason: tool ? "tool_calls" : "stop" }],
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
  })
  assert.equal(session.model, undefined, "exercise the configured default without a session override")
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
    assert.deepEqual(checkpoints, [0])
    console.log("Local SDK compaction completed at step 70")
    // Keep working in the same chat. A single prompt spans the next compaction boundary.
    for (let i = 1; i <= 72; i++) await Bun.write(join(home, `part-${i}.txt`), `local part ${i}`)
    runningTools = true
    await host.sessions.prompt({ ...query, text: "Read the parts in order" })
    await host.experimental.session.wait(query)
    assert.equal(reads, 72)
    assert.equal(checkpoints.length, 2)
    assert.ok(checkpoints[1] === 70 || checkpoints[1] === 71, JSON.stringify(checkpoints))
    const summaries = await host.message.list({ ...query, type: "compaction" })
    assert.equal(summaries.data.length, 2)
    assert.ok(summaries.data.every((m) => m.type === "compaction" && m.status === "completed"))
    const tail = await host.sessions.context(query)
    const reply = tail.findLast((m) => m.type === "assistant")
    assert.ok(
      reply && reply.content.some((p) => p.type === "text" && p.text === "Local test response"),
      JSON.stringify({ checkpoints, types: tail.map((m) => m.type), reply }).slice(0, 750),
    )
    assert.ok(
      tail.some(
        (m) =>
          m.type === "assistant" &&
          m.content.some(
            (p) =>
              p.type === "tool" &&
              p.state.status === "completed" &&
              JSON.stringify(p.state).includes("local part 72"),
          ),
      ),
    )
    console.log(`Second checkpoint after ${checkpoints[1]} tool calls; execution resumed`)
  } finally {
    monitor.abort()
    await listener
  }
} finally {
  await host.close()
}
