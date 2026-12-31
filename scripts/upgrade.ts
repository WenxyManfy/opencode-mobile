// Exercise migration on Windows using the archived Android bundles and a disposable profile.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { service } from "./bundle"
import { signingCertificate } from "./check"
import { launch } from "./service"
import { apk, dirs, run, scratch, sha } from "./tools"
import { pauseTimer, runTimer } from "../tests/automation-client"
import {
  checkCatalog,
  config,
  connectProvider,
  continueLongChat,
  events,
  importLongChat,
  model,
  request,
} from "../tests/chat-client"

const from = Bun.argv[2] ?? "0.2.0"
const archives = new Map([
  ["0.2.0", "7f36dec72e49c209cd6fc099422b41f090acd90181547e7a5f66a759ab0bb39b"],
  ["0.4.1", "a9221771f7348b9dd970cc3002e3ac50dafddc7739b15b346e04b5e49de726dd"],
  ["0.4.2", "38b51f9c7d4f6b48544f14b5264c46164a7b2235e657c9ea277b13005b8f3619"],
  ["0.4.3", "dc8ad84ffc6f610634d014f20981b24b8918f5ec8f2934a8bb2e53fb3db96b73"],
  // Verified local APK14, not a public release.
  ["0.5.0", "caa4248be2ee964017b43c19d6833bfef6f880331c22b3080147892153715376"],
  // Verified local APK15, not a public release.
  ["0.5.1", "67ba10bc264eb5a53c0dd94d683958939fa2e49f450991e9df1fb5cf5df79152"],
  // Verified local APK16, not a public release.
  ["0.5.2", "ed0c83832071e73d33cb17e23691fdb440fec59b97d6bd91aa0a17ad84dcca8a"],
  // Verified local APK17, not a public release.
  ["0.5.3", "3f259aedb6ad322a6d60e2a9882a5ec8c86ecc409d9c321705ab32d7924b5459"],
  // Verified local APK18, not a public release.
  ["0.5.4", "51515612aec21d05b5c2c476d781efdaeec41f185f52546bc80b8d68f924fde4"],
  // Verified local APK19, not a public release.
  ["0.5.5", "51d8f5082fa1f0f22cbe492b4691d4aba7f838a5b083163050b0ea23a3b561cb"],
  // Verified exact APK20, also published as the 0.5.6 preview.
  ["0.5.6", "68db2149fe00e3efc304e00c56e8faf115f602ab5429353f88eeb6375fcfe106"],
])
const digest = archives.get(from)
assert.ok(digest, `Expected ${Array.from(archives.keys()).join(", ")}`)
const previous = join(dirname(apk), from, basename(apk))
assert.equal(await sha(previous), digest)
assert.notEqual(await sha(apk), digest, "Use a different target APK")
assert.equal(signingCertificate(previous), signingCertificate(apk), "Certificate changed")
const home = mkdtempSync(join(scratch, "ocm-upgrade-"))
const directory = join(home, "projects/Workspace")
const script = join(home, "runtime.mjs")

async function legacyHistory() {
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
    return { id, from: "0.2.0" as const }
  } finally {
    clearTimeout(timer)
    if (proc.exitCode === null) proc.kill()
    await proc.exited
  }
}

async function recentHistory(key: Uint8Array) {
  const old = join(home, "previous")
  await Bun.write(join(home, "config/opencode.json"), config)
  const bundle = join(old, "assets/server.mjs")
  dirs(old)
  run(["jar", "xf", previous, "assets/server.mjs"], old)
  const serviceDigests = new Map([
    ["0.4.1", "13a8f0ed4f8f78ceaa37f3c79823b5ae92c2e635ffd80085b883f2beea815574"],
    ["0.4.2", "857fd7cba84ad87a6c0820af7791114fcaa774ff190ba8de81f8d31cf903feb4"],
    ["0.4.3", "f8e7315638fc885cc6f111a1eca79e73d1a63dc89759faee51f7954fc400c006"],
    ["0.5.0", "b1d6255e9ce41cbef93e8a39cfbf7bfcb16a5240f7a5410d703f12955c7cc835"],
    ["0.5.1", "b1d6255e9ce41cbef93e8a39cfbf7bfcb16a5240f7a5410d703f12955c7cc835"],
    ["0.5.2", "b1d6255e9ce41cbef93e8a39cfbf7bfcb16a5240f7a5410d703f12955c7cc835"],
    ["0.5.3", "b1d6255e9ce41cbef93e8a39cfbf7bfcb16a5240f7a5410d703f12955c7cc835"],
    ["0.5.4", "b1d6255e9ce41cbef93e8a39cfbf7bfcb16a5240f7a5410d703f12955c7cc835"],
    ["0.5.5", "6062fc463449a0770755a33470ce7dddffd755ee75e0ff6ee6fdca16632e5f85"],
    ["0.5.6", "7edf7e17216615316db2a7a99bffdee1dbde5a7b48fa95364519e64a84fc861a"],
  ])
  assert.equal(await sha(bundle), serviceDigests.get(from))
  const api = await launch(home, 0, true, key, bundle)
  try {
    const stream = await events(api)
    try {
      await checkCatalog(api, stream)
      await connectProvider(api, stream)
      const session = await request(api, "session", {
        title: "Из старой версии",
        location: { directory },
        model,
        agent: "build",
      })
      const id = (await session.json()).data.id as string
      assert.match(id, /^ses_/)
      await (await request(api, `session/${id}/prompt`, { text: "До обновления" })).arrayBuffer()
      await stream.next("session.execution.succeeded")
      await Bun.write(join(directory, "example.txt"), "Документ")
      const chat = await importLongChat(api, directory, "xingchi-2")
      const timer = await pauseTimer(api, directory)
      return { id, chat, timer, from: "recent" as const }
    } finally {
      stream.close()
    }
  } finally {
    await api.close()
  }
}

try {
  run(["jar", "xf", apk, "assets/server.mjs"], home)
  assert.equal(await sha(join(home, "assets/server.mjs")), await sha(service), "Rebuild the APK first")
  const key = randomBytes(32)
  const saved = from === "0.2.0" ? await legacyHistory() : await recentHistory(key)
  const { id } = saved
  const api = await launch(home, 0, true, key, join(home, "assets/server.mjs"))
  try {
    const read = async (path: string) => (await request(api, path)).text()
    const sessions = await read("session")
    assert.ok(sessions.includes(id) && sessions.includes("Из старой версии"))
    assert.ok((await read(`session/${id}/message`)).includes("Ответ получен"))
    assert.equal(
      await read(`fs/read/example.txt?location%5Bdirectory%5D=${encodeURIComponent(directory)}`),
      "Документ",
    )
    if (saved.from === "recent") {
      // Continue through the stored connection, with no second connect/key request.
      const stream = await events(api)
      try {
        await checkCatalog(api, stream)
        await (await request(api, `session/${id}/prompt`, { text: "После обновления" })).arrayBuffer()
        await stream.next("session.execution.succeeded")
        const log = await read(`session/${id}/message?order=asc`)
        assert.ok(log.includes("До обновления") && log.includes("После обновления"))
        assert.equal(log.split("Ответ получен").length, 3)
        assert.ok(!log.includes("local-test-key"))
      } finally {
        stream.close()
      }
      await continueLongChat(api, saved.chat)
      await runTimer(api, saved.timer)
    }
    console.log(
      `Windows migration from ${from}: signing certificate, session ID, title, transcript and UTF-8 file verified`,
    )
  } finally {
    await api.close()
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 4 })
}
