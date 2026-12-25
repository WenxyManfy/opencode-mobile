import assert from "node:assert/strict"
import { checkCatalog, events, request, type Endpoint } from "./chat-client"

const route = "experimental/automation"
const prompt = "Проверка задания по расписанию"

// Only called on a disposable service with the local test transport preloaded.
export async function pauseTimer(api: Endpoint, directory: string) {
  const session = await request(api, "session", {
    title: "Automation fixture",
    location: { directory },
    model: { providerID: "xingchi", id: "test-chat" },
  })
  const sessionID = (await session.json()).data.id as string
  assert.match(sessionID, /^ses_/)
  const created = await request(api, route, {
    sessionID,
    name: "Test reminder",
    trigger: { type: "at", at: "in 24 hours" },
    action: { type: "prompt", prompt },
  })
  const id = (await created.json()).data.id as string
  assert.match(id, /^aut_/)
  const path = `${route}/${id}`
  assert.equal((await (await request(api, `${path}/pause`, {})).json()).data.status, "paused")
  return { path, sessionID }
}

export async function runTimer(api: Endpoint, timer: Awaited<ReturnType<typeof pauseTimer>>) {
  const { path, sessionID } = timer
  const info = async () => (await (await request(api, path)).json()).data
  const before = await info()
  assert.equal(before.status, "paused")
  assert.equal(before.runCount, 0)
  assert.equal(before.sessionID, sessionID)
  const stream = await events(api)
  try {
    await checkCatalog(api, stream)
    assert.equal((await (await request(api, `${path}/resume`, {})).json()).data.status, "active")
    // Schedule by the service clock. Android's virtual time may differ from the test host.
    await (await request(api, path, { trigger: { type: "at", at: "in 2 seconds" } }, "PATCH")).arrayBuffer()
    await stream.next("session.execution.succeeded")
    const after = await info()
    assert.equal(after.runCount, 1)
    assert.equal(after.status, "done")
    assert.ok(after.lastOutcome === "fired" || after.lastOutcome === "late")
    const history = await (await request(api, `session/${sessionID}/message?order=asc`)).text()
    assert.equal(history.split(prompt).length, 2)
    assert.equal(history.split("Ответ получен").length, 2)
  } finally {
    stream.close()
  }
  assert.equal((await request(api, path, undefined, "DELETE")).status, 204)
  console.log(
    "Automation: paused across a restart, one scheduled prompt delivered and answered, then removed",
  )
}
