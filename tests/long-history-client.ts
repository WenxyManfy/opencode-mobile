import assert from "node:assert/strict"
import { model, request, type Endpoint } from "./chat-client"

const sessionID = `ses_${"longhistory".padStart(26, "0")}`
const count = 1024
const limit = 199 // Split some user/assistant pairs across pages, including equal timestamps.
const epoch = 1700000000000
const markers = new Map([
  [0, " OCM-RULE-HEAD"],
  [count / 2, " OCM-RULE-MIDDLE"],
  [count - 1, " OCM-RULE-TAIL"],
])
const messages = Array.from({ length: count }, (_, i) => {
  const id = `msg_${String(i + 1).padStart(26, "0")}`
  const created = epoch + Math.floor(i / 2)
  const text = `Сообщение ${i}${markers.get(i) ?? ""}`
  if (i % 2 === 0) return { id, type: "user", text, time: { created } }
  return {
    id,
    type: "assistant",
    agent: "build",
    model,
    content: [{ type: "text", text }],
    finish: "stop",
    time: { created, completed: created },
  }
})

type Message = {
  id: string
  type: string
  text?: string
  content?: { type: string; text?: string }[]
  finish?: string
  outcome?: string
}

async function pages(api: Endpoint, stage: string, order: "asc" | "desc") {
  const seen = new Set<string>()
  const appended: Message[] = []
  const times: number[] = []
  let query = `order=${order}`
  for (;;) {
    // Even the last non-empty page can have a next cursor. Bound a broken cursor loop.
    assert.ok(times.length <= Math.ceil(count / limit), `${stage}: too many pages`)
    const start = performance.now()
    const res = await request(api, `session/${sessionID}/message?limit=${limit}&${query}`)
    const { data, cursor } = (await res.json()) as { data: Message[]; cursor: { next?: string } }
    const ms = performance.now() - start
    if (!data.length) break
    times.push(ms)
    assert.ok(data.length <= limit, `${stage}: oversized page`)
    if (seen.size + limit <= count) assert.equal(data.length, limit, `${stage}: short page`)
    for (const message of data) {
      assert.ok(!seen.has(message.id), `${stage}: duplicate ${message.id}`)
      const index = order === "asc" ? seen.size : count - 1 - seen.size
      if (seen.size < count) assert.deepEqual(message, messages[index], `${stage}: message ${index}`)
      else appended.push(message)
      seen.add(message.id)
    }
    if (!cursor.next) break
    query = `cursor=${encodeURIComponent(cursor.next)}`
  }
  assert.ok(seen.size >= count, `${stage}: only ${seen.size} of ${count} messages`)
  const total = times.reduce((sum, ms) => sum + ms, 0)
  console.log(
    `Long history ${stage} (${order}): ${seen.size} messages, ${times.length} pages, ` +
      `first ${times[0].toFixed(1)} ms, slowest ${Math.max(...times).toFixed(1)} ms, total ${total.toFixed(1)} ms`,
  )
  return appended
}

export async function importHistory(api: Endpoint, directory: string) {
  const location = { directory }
  const seed = await request(api, "session", { title: "Long history", location, model, agent: "build" })
  const { data } = (await seed.json()) as { data: object }
  const info = { ...data, id: sessionID, time: { created: epoch, updated: epoch + count } }
  const start = performance.now()
  const imported = await request(api, "experimental/session/import", { info, messages, location })
  assert.equal((await imported.json()).data.id, sessionID)
  console.log(`Long history import: ${(performance.now() - start).toFixed(1)} ms`)
  assert.deepEqual(await pages(api, "imported", "asc"), [])
}

export async function continueHistory(api: Endpoint) {
  assert.deepEqual(await pages(api, "reopened", "desc"), [])
  // The local fixture echoes only markers it actually received. Don't repeat them in the prompt.
  const text = "inspect-project-rules"
  const start = performance.now()
  await (await request(api, `session/${sessionID}/prompt`, { text })).arrayBuffer()
  await (await request(api, `experimental/session/${sessionID}/wait`, {})).arrayBuffer()
  console.log(`Long history prompt to idle: ${(performance.now() - start).toFixed(1)} ms`)
  const tail = await pages(api, "continued", "asc")
  const turns = tail.filter((m) => m.type === "user" || m.type === "assistant")
  assert.deepEqual(
    turns.map((m) => m.type),
    ["user", "assistant"],
  )
  assert.equal(turns[0].text, text)
  assert.equal(turns[1].finish, "stop")
  const reply = turns[1].content
    ?.filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("")
  assert.equal(reply, "RULES[HEAD,MIDDLE,TAIL]")
  assert.deepEqual(
    tail.filter((m) => m.type === "idle").map((m) => m.outcome),
    ["succeeded"],
  )
}
