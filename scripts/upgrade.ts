// Windows migration exercise using the 0.2.0 runtime embedded in our archived ARM64 APK.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { service } from "./bundle"
import { signingCertificate } from "./check"
import { launch } from "./service"
import { apk, run, scratch, sha } from "./tools"
import { request } from "../tests/chat-client"

const previous = join(dirname(apk), "0.2.0", basename(apk))
assert.equal(await sha(previous), "7f36dec72e49c209cd6fc099422b41f090acd90181547e7a5f66a759ab0bb39b")
assert.equal(signingCertificate(previous), signingCertificate(apk), "Certificate changed")
const home = mkdtempSync(join(scratch, "ocm-upgrade-"))
const directory = join(home, "projects/Workspace")
const script = join(home, "runtime.mjs")

async function createHistory() {
  const lib = "lib/arm64-v8a/libopencode_mobile.so"
  run(["jar", "xf", previous, lib], home)
  const bytes = readFileSync(join(home, lib))
  const start = bytes.indexOf("// @bun\nvar __create=Object.create;")
  assert.ok(start >= 0, "Missing embedded 0.2.0 runtime")
  await Bun.write(script, bytes.subarray(start, start + 13627562))
  assert.equal(await sha(script), "bdbd5730f7d74f2c61a18df69187f914424b72fc77325f4c65fef29e973672a9")
  const fixture = join(import.meta.dir, "../tests/provider.fixture.ts")
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--preload", fixture, script], {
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
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const timer = setTimeout(() => proc.kill(), 45000)
  const lines = createInterface({ input: Readable.from(proc.stdout) })[Symbol.asyncIterator]()
  async function state() {
    for (;;) {
      const line = await lines.next()
      if (line.done) throw Error("0.2.0 runtime stopped unexpectedly")
      const event = JSON.parse(line.value)
      if (event.type === "error") throw Error("0.2.0 runtime rejected the test request")
      if (event.type === "state") return event as { id: string; messages: { text: string }[] }
    }
  }
  async function send(data: object) {
    proc.stdin.write(JSON.stringify(data) + "\n")
    await proc.stdin.flush()
  }
  try {
    const { id } = await state()
    await send({
      op: "connect",
      url: "https://provider.example/v1",
      key: "local-test-key",
      model: "test-chat",
    })
    await state()
    await send({ op: "prompt", text: "Из старой версии", agent: "build" })
    assert.equal((await state()).messages[1].text, "Ответ получен")
    await Bun.write(join(directory, "example.txt"), "Документ")
    await send({ op: "quit" })
    await proc.stdin.end()
    assert.equal(await proc.exited, 0)
    return id
  } finally {
    clearTimeout(timer)
    if (proc.exitCode === null) proc.kill()
    await proc.exited
  }
}

try {
  run(["jar", "xf", apk, "assets/server.mjs"], home)
  assert.equal(await sha(join(home, "assets/server.mjs")), await sha(service), "Rebuild the APK first")
  const id = await createHistory()
  const api = await launch(home, 0, true, randomBytes(32))
  try {
    const read = async (path: string) => (await request(api, path)).text()
    const sessions = await read("session")
    assert.ok(sessions.includes(id) && sessions.includes("Из старой версии"))
    assert.ok((await read(`session/${id}/message`)).includes("Ответ получен"))
    assert.equal(
      await read(`fs/read/example.txt?location%5Bdirectory%5D=${encodeURIComponent(directory)}`),
      "Документ",
    )
    console.log(
      "Windows migration: signing certificate, session ID, title, transcript and UTF-8 file verified",
    )
  } finally {
    await api.close()
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 4 })
}
