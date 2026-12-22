import { join } from "node:path"
import { mkdtempSync, rmSync } from "node:fs"
import assert from "node:assert/strict"
import { launch } from "./service"
import { scratch } from "./tools"
import versions from "../versions.json"

const home = mkdtempSync(join(scratch, "ocm-desktop-"))
const directory = join(home, "projects", "Workspace")
try {
  const api = await launch(home)
  try {
    const headers = {
      authorization: `Basic ${btoa(`opencode:${api.password}`)}`,
      "x-opencode-directory": directory,
      "content-type": "application/json",
    }
    assert.equal((await fetch(api.url + "/api/session")).status, 401)
    async function request(path: string, body?: object, method = body ? "POST" : "GET") {
      const r = await fetch(api.url + "/api/" + path, {
        headers,
        method,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      })
      if (!r.ok) throw Error(`${path}: ${r.status} ${(await r.text()).slice(0, 240)}`)
      return (r.status === 204 ? {} : await r.json()) as {
        id?: string
        version?: string
        data: { id: string; version?: string; some: (f: (s: { id: string }) => boolean) => boolean }
      }
    }
    const info = await request("info")
    assert.equal(info.version ?? info.data?.version, versions.opencode)
    for (const path of ["project", "session", "session/active", "provider", "config", "model", "agent"])
      await request(path)
    const created = await request("session", { location: { directory }, title: "Проверка Desktop" })
    const id = created.id ?? created.data?.id
    assert.match(id, /^ses_/)
    const sessions = await request("session")
    assert.ok(sessions.data.some((s: { id: string }) => s.id === id))
    console.log(
      "Desktop API: authentication, project, providers, models, settings, agents and session creation passed",
    )
    const endpoint = `experimental/session/${id}/terminal`
    const input = {
      command: process.env.COMSPEC ?? "/bin/sh",
      args: [],
      title: "Terminal",
      cwd: directory,
      env: {},
    }
    const term = await request(endpoint, { ...input, size: { cols: 70, rows: 24 } })
    const pty = `experimental/persistent-pty/${term.data.id}`
    assert.ok((await request(endpoint)).data.some((t) => t.id === term.data.id))
    const response = await fetch(`${api.url}/api/${pty}/connect-token`, {
      method: "POST",
      headers: { ...headers, "x-opencode-ticket": "1" },
      body: "{}",
    })
    assert.ok(response.ok)
    const {
      data: { ticket },
    } = (await response.json()) as { data: { ticket: string } }
    const socket = new WebSocket(
      `${api.url.replace("http:", "ws:")}/api/${pty}/connect?ticket=${encodeURIComponent(ticket)}&cursor=0&attachment_id=preview&input_protocol=1&takeover=true`,
    )
    socket.binaryType = "arraybuffer"
    const done = Promise.withResolvers<void>()
    const timeout = setTimeout(() => done.reject(Error("Terminal timed out")), 10000)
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
        if (JSON.parse(e.data).type === "replay_complete") {
          const cmd =
            process.platform === "win32"
              ? "echo desktop-api>pty.txt\rset TEST_VAR=verified\recho %TEST_VAR%-pty\r"
              : "echo desktop-api >pty.txt\rTEST_VAR=verified\recho $TEST_VAR-pty\r"
          socket.send(Buffer.concat([Buffer.from([1, 0, 70, 0, 24]), Buffer.from(cmd)]))
        }
      } else {
        seen += new TextDecoder().decode(e.data)
        if (seen.includes("verified-pty")) done.resolve()
      }
    }
    try {
      await done.promise
    } finally {
      clearTimeout(timeout)
      socket.close()
    }
    assert.equal((await Bun.file(join(directory, "pty.txt")).text()).trim(), "desktop-api")
    assert.ok(JSON.stringify(await request(pty + "/snapshot")).includes("verified-pty"))
    assert.ok(JSON.stringify(await request(endpoint + "/read")).includes("verified-pty"))
    await request(pty, undefined, "DELETE")
    const local = await request("pty", input)
    await request(`pty/${local.data.id}`, undefined, "DELETE")
    console.log(
      "Desktop terminal: authenticated WebSocket, real PTY, file creation, restore snapshot and close passed",
    )
  } finally {
    await api.close()
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
