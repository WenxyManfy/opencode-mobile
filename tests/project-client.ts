import assert from "node:assert/strict"
import { events, request, terminal, type Endpoint } from "./chat-client"

export async function projectSession(api: Endpoint, directory: string) {
  const session = await request(api, "session", {
    title: "Project fixture",
    location: { directory },
    model: { providerID: "xingchi", id: "test-chat" },
    agent: "build",
  })
  const { id, projectID } = (await session.json()).data as {
    id: string
    projectID: string
  }
  assert.match(id, /^ses_/)
  return { id, projectID }
}

export const blockedConfig = JSON.stringify({
  commands: { fixtureblocked: { template: "OCM-RULE-CONFIG" } },
  instructions: ["hidden.md"],
})

// The test provider reports markers found in the actual model request. Do not send the expected
// value in the user's prompt: that would make a missing instruction look like a successful test.
export async function instructionCheck(api: Endpoint, directory: string, expected: string) {
  const { id } = await projectSession(api, directory)
  const stream = await events(api)
  try {
    await (
      await request(api, `session/${id}/prompt`, {
        text: "inspect-project-rules",
      })
    ).arrayBuffer()
    await stream.next("session.execution.succeeded")
    const history = await (await request(api, `session/${id}/message`)).text()
    assert.equal(history.match(/RULES\[([A-Z,]*)\]/)?.[1], expected)
    const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
    assert.ok(!(await (await request(api, `command?${query}`)).text()).includes("fixtureblocked"))
  } finally {
    stream.close()
  }
}

export async function terminalCheck(
  api: Endpoint,
  id: string,
  directory: string,
  explicit: string,
  windows: boolean,
) {
  const endpoint = `experimental/session/${id}/terminal`
  const input = {
    command: windows ? process.env.COMSPEC : "/system/bin/sh",
    title: "Directory check",
    env: {},
    args: [],
  }
  const term = (await (await request(api, endpoint, input)).json()).data
  const pty = `experimental/persistent-pty/${term.id}`
  try {
    assert.equal(term.cwd, directory)
    await terminal(
      api,
      pty,
      windows
        ? "echo stale-content\rcls\rset TEST_VAR=verified\recho %TEST_VAR%-pty\r"
        : "echo stale-content\rTEST_VAR=verified\rprintf '\\033[2J\\033[H%s-pty\\n' $TEST_VAR\r",
    )
    const rows = (await (await request(api, `${endpoint}/read`)).json()).data
    assert.ok(rows.screen.text.includes("verified-pty"))
    assert.ok(!rows.screen.text.includes("stale-content"))
    const snapshot = (await (await request(api, `${pty}/snapshot`)).json()).data
    assert.ok(!snapshot.text.includes("stale-content") && snapshot.text.includes("verified-pty"))
    const args = windows ? ["/d", "/c", "exit 0"] : ["-c", "exit 0"]
    for (let index = 0; index < 20; index++) {
      const process = (await (await request(api, endpoint, { ...input, cwd: explicit, args })).json()).data
      assert.equal(process.cwd, explicit)
    }
    const list = (await (await request(api, endpoint)).json()).data as {
      id: string
      status: string
    }[]
    assert.ok(list.some((t) => t.id === term.id && t.status === "running"))
    const exited = list.filter((t) => t.status === "exited")
    assert.ok(exited.length && exited.length <= 16)
    // The service scope owns these short commands; the oldest can be evicted as later ones exit.
    // The long-lived shell must still answer even when retained history is full.
    assert.equal((await (await request(api, pty)).json()).data.status, "running")
    const replay = await terminal(
      api,
      pty,
      windows ? "echo %TEST_VAR%-reconnected\r" : "echo $TEST_VAR-reconnected\r",
      "verified-reconnected",
    )
    assert.ok(replay.includes("verified-pty"), "The previous terminal output was not replayed")
    console.log(
      "PTY: session directory, explicit cwd, clear, 20 exits, replay and same-shell reconnect passed",
    )
  } finally {
    await request(api, pty, undefined, "DELETE")
  }
}
