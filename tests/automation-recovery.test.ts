import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { config, request } from "./chat-client"

async function until<T>(probe: () => Promise<T | undefined>, label: string, timeout = 12_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const result = await probe()
    if (result !== undefined) return result
    assert.ok(Date.now() < deadline, label)
    await Bun.sleep(30)
  }
}

test.each(["code", "shell", "rescheduled"])("bundled service: %s timer survives interruption without repeating its slot", async (kind) => {
  const home = mkdtempSync(join(scratch, "ocm-automation-crash-"))
  const directory = join(home, "projects", "Workspace")
  const path = join(directory, "timer-actions.txt")
  const hold = join(directory, "timer-hold")
  const key = randomBytes(32)
  const route = "experimental/automation"
  const command = process.platform === "win32"
    ? `Add-Content -Path timer-actions.txt -Value x -NoNewline -Encoding ascii
for ($i=0; $i -lt 480 -and (Test-Path timer-hold); $i++) { Start-Sleep -Milliseconds 25 }`
    : `printf x >> timer-actions.txt
i=0; while [ -f timer-hold ] && [ "$i" -lt 480 ]; do sleep 0.025; i=$((i + 1)); done`
  try {
    await Bun.write(hold, "wait")
    await Bun.write(join(home, "config/opencode.json"), JSON.stringify({
      ...JSON.parse(config), automations: true, experimental: { full_codemode: true },
    }))
    const api = await launch(home, 0, true, key)
    const dbPath = join(home, "sessions.sqlite")
    let id: string
    let newDue: number | undefined
    try {
      const sessionID = (await (await request(api, "session", {
        title: "Local timer crash fixture",
        location: { directory },
        agent: "build",
        model: { providerID: "xingchi", id: "test-chat" },
        // The HTTP creation route runs unattended. Only this disposable session
        // approves the tools used to write its own local crash marker.
        permissions: ["execute", "shell"].map((action) => ({ action, resource: "*", effect: "allow" })),
      })).json()).data.id as string
      if (kind === "shell") {
        // Shell settles immediately after spawn. Interrupt that single write in
        // the disposable database so the crash window is deterministic.
        const db = new Database(dbPath)
        try {
          db.exec(`CREATE TRIGGER stop_settlement BEFORE UPDATE OF run_count ON automation
            WHEN NEW.run_count > OLD.run_count BEGIN SELECT RAISE(ABORT, 'interrupted settlement'); END`)
        } finally {
          db.close()
        }
      }
      const created = await request(api, route, {
        sessionID,
        name: "Crash marker timer",
        trigger: { type: "at", at: "in 5 seconds" },
        action: kind === "shell" ? { type: "shell", command } : {
          type: "code", code: `await tools.shell({ command: ${JSON.stringify(command)}, description: "Write a disposable timer marker" });`,
        },
      })
      id = (await created.json()).data.id
      assert.match(id, /^aut_/)
      await until(async () => existsSync(path) && Bun.file(path).size > 0 ? true : undefined, "Timer action did not write before restart")
      assert.equal(readFileSync(path, "utf8"), "x")
      const { data: before } = await (await request(api, `${route}/${id}`)).json()
      assert.equal(before.status, "active")
      assert.equal(before.runCount, 0)
      if (kind !== "shell") assert.ok(before.running)
      if (kind === "rescheduled") {
        await (await request(api, `${route}/${id}/pause`, {})).arrayBuffer()
        const edited = await request(api, `${route}/${id}`, { trigger: { type: "every", every: "1 hour" } }, "PATCH")
        newDue = (await edited.json()).data.nextDueAt
        assert.ok(newDue)
      }
    } finally {
      await api.terminate()
      rmSync(hold, { force: true })
    }
    // The crashed fixture's leader is gone. Expire only its lease so the test doesn't
    // wait a minute for the normal timeout; keep the timer, run count and due time intact.
    const database = new Database(dbPath)
    try {
      assert.equal(database.query("DELETE FROM kv WHERE key = 'automation:leader'").run().changes, 1)
      if (kind === "shell") {
        database.exec("DROP TRIGGER stop_settlement")
        // A failed transaction may have set a retry delay. Only expire that
        // backoff; the due time and count still identify the original slot.
        database.exec("UPDATE automation SET retry_at = NULL")
      }
    } finally {
      database.close()
    }
    for (let i = 0; i < 2; i++) {
      const next = await launch(home, 0, true, key)
      try {
        const state = await until(async () => {
          const { data } = await (await request(next, `${route}/${id}`)).json()
          return !data.running && data.status === (newDue ? "paused" : "done") ? data : undefined
        }, "The interrupted scheduled slot did not settle")
        assert.equal(readFileSync(path, "utf8"), "x", "The same scheduled slot wrote twice")
        assert.equal(state.runCount, 1)
        assert.equal(state.nextDueAt, newDue)
        assert.equal(state.lastOutcome, "skipped")
        assert.match(state.lastOutput, /Результат.*неизвестен/)
      } finally {
        await next.close()
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 })
  }
}, 70_000)

test.each(["done", "failure", "manual"])("bundled service: timer %s keeps its recorded outcome across a restart", async (kind) => {
  const home = mkdtempSync(join(scratch, "ocm-timer-finish-"))
  const directory = join(home, "projects", "Workspace")
  const key = randomBytes(32)
  const route = "experimental/automation"
  const marker = join(directory, "started")
  const hold = join(directory, "hold")
  const command = process.platform === "win32"
    ? `Set-Content -Path started -Value x
for ($i=0; $i -lt 480 -and (Test-Path hold); $i++) { Start-Sleep -Milliseconds 25 }`
    : `printf x > started
i=0; while [ -f hold ] && [ "$i" -lt 480 ]; do sleep 0.025; i=$((i + 1)); done`
  try {
    await Bun.write(join(home, "config/opencode.json"), JSON.stringify({
      ...JSON.parse(config), automations: true, experimental: { full_codemode: true },
    }))
    if (kind !== "manual") await Bun.write(hold, "wait")
    const api = await launch(home, 0, true, key)
    let path: string
    let due: number
    try {
      const { data: session } = await (await request(api, "session", {
        title: "Timer finish fixture", location: { directory }, agent: "build",
        model: { providerID: "xingchi", id: "test-chat" },
        permissions: ["execute", "shell"].map((action) => ({ action, resource: "*", effect: "allow" })),
      })).json()
      const result = kind === "failure" ? 'throw Error("fixture failure")' :
        `return { state: { ok: true }, done: ${kind === "done"} }`
      const { data: record } = await (await request(api, route, {
        sessionID: session.id, name: "Completion fixture",
        trigger: kind === "done" ? { type: "every", every: "15 seconds" } :
          { type: "at", at: kind === "manual" ? "in 1 hour" : "in 3 seconds" },
        action: { type: "code", code: `await tools.shell({ command: ${JSON.stringify(command)}, description: "Mark timer step" }); ${result}` },
      })).json()
      path = `${route}/${record.id}`
      due = record.nextDueAt
      if (kind === "manual") {
        await (await request(api, `${path}/run`, {})).arrayBuffer()
      } else {
        await until(async () => existsSync(marker) ? true : undefined, "Timer failed to start", 24_000)
        const pause = (await (await request(api, `${path}/pause`, {})).json()).data
        assert.ok(pause.running && pause.status === "paused")
        if (kind === "done") {
          const resumed = (await (await request(api, `${path}/resume`, {})).json()).data
          assert.ok(resumed.nextDueAt > due)
        }
        rmSync(hold, { force: true })
        await until(async () => (await (await request(api, path)).json()).data.running ? undefined : true, "Timer did not settle")
        if (kind === "failure") await assert.rejects(request(api, `${path}/run`, {}), /400 .*Resume the automation/)
      }
    } finally {
      rmSync(hold, { force: true })
      await api.close()
    }
    for (let i = 0; i < 2; i++) {
      const next = await launch(home, 0, true, key)
      try {
        const state = (await (await request(next, path)).json()).data
        assert.equal(state.status, kind === "done" ? "done" : kind === "manual" ? "active" : "paused")
        assert.equal(state.nextDueAt, kind === "done" ? undefined : due)
        assert.equal(state.runCount, kind === "failure" ? 0 : 1)
        if (kind !== "failure") {
          assert.equal(state.lastOutcome, "fired")
          assert.deepEqual(state.state, { ok: true })
        }
      } finally {
        await next.close()
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 })
  }
}, 65_000)
