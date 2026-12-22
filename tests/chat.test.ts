import { test, expect } from "bun:test"
import { mkdtempSync, rmSync, copyFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { scratch } from "../scripts/tools"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { entry } from "../scripts/bundle"

test("full SDK prompt round trip using a local provider fixture", async () => {
  const home = mkdtempSync(join(scratch, "ocmobile-"))
  const script = join(home, "runtime.mjs")
  copyFileSync(entry, script)
  const p = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      "--preload",
      join(import.meta.dir, "provider.fixture.ts"),
      script,
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        OCM_HOME: home,
        XDG_STATE_HOME: home,
        XDG_DATA_HOME: home,
        XDG_CACHE_HOME: home,
        XDG_CONFIG_HOME: home,
        LOCALAPPDATA: home,
        APPDATA: home,
        TEMP: home,
        TMP: home,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
      },
    },
  )
  const timer = setTimeout(() => p.kill(), 28000)
  try {
    const lines = createInterface({ input: Readable.from(p.stdout) })[Symbol.asyncIterator]()
    const next = async () => {
      const line = (await lines.next()).value
      if (!line) throw Error("Unexpected EOF")
      expect(line).not.toContain("local-test-key")
      const event = JSON.parse(line)
      expect(event.type).not.toBe("error")
      return event
    }
    function send(request: object) {
      p.stdin.write(JSON.stringify(request) + "\n")
      p.stdin.flush()
    }
    const boot = await next()
    expect(boot.type).toBe("state")
    send({ op: "connect", url: "https://provider.example/v1", key: "local-test-key", model: "test-chat" })
    expect((await next()).model).toBe("test-chat")
    send({ op: "prompt", text: "Привет", agent: "build" })
    let event = await next()
    let text = ""
    while (event.type !== "state") {
      if (event.type === "delta") text += event.text
      event = await next()
    }
    expect(event.messages).toEqual([
      { role: "user", text: "Привет" },
      { role: "assistant", text: "Ответ получен" },
    ])
    expect(text).toBe("Ответ получен")
    for (const task of ["allow", "deny"]) {
      const file = join(home, "projects/Workspace", `${task}.txt`)
      send({ op: "prompt", text: `save-${task}`, agent: "build" })
      let asked = false
      for (;;) {
        const ev = await next()
        if (ev.type === "permission") {
          expect(existsSync(file)).toBe(false)
          expect(ev.text).toContain(`${task}.txt`)
          asked = true
          send({ op: "reply", id: ev.id, allow: task === "allow" })
        }
        if (ev.type === "state") break
      }
      expect(asked).toBe(true)
      if (task === "allow") expect(readFileSync(file, "utf8")).toBe("OpenCode")
      else expect(existsSync(file)).toBe(false)
    }
    send({ op: "disconnect" })
    expect((await next()).model).toBe("")
    send({ op: "quit" })
    await p.stdin.end()
    expect(await p.exited).toBe(0)
  } finally {
    clearTimeout(timer)
    if (p.exitCode === null) p.kill()
    await p.exited
    rmSync(home, { recursive: true, force: true })
  }
}, 35000)
