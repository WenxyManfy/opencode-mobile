// Run inside a disposable emulator profile. The parent supplies a fresh test installation key
// on a dedicated pipe. There is no connection to the user's database, service or provider.
import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { Database } from "bun:sqlite"
import { readEndpoint } from "../../scripts/service"
import { config, connectProvider, events, request } from "../chat-client"
import { vcsCheck } from "../vcs-client"

// Report the phase by exit code only. The test must never print a credential or a handshake.
let stage = 11
process.on("uncaughtException", () => process.exit(stage))
process.on("unhandledRejection", () => process.exit(stage))
const write = Bun.argv[2] === "create"
assert.ok(write || Bun.argv[2] === "restore")
assert.ok(
  process.env.OCM_HOME?.endsWith("/profile") && realpathSync(process.env.OCM_HOME) === realpathSync("."),
)
if (write) {
  const fixture = JSON.parse(config)
  fixture.providers.mobile.settings.baseURL = "http://127.0.0.1:1/v1"
  await Bun.write("config/opencode.json", JSON.stringify(fixture))
}

stage = 12
const key = await Bun.stdin.bytes()
assert.equal(key.length, 32)
stage = 13
const server = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "../server.mjs"], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "ignore",
})
const timeout = 600000
const stop = setTimeout(() => server.kill(), timeout)
try {
  server.stdin.write(key)
  await server.stdin.flush()
  key.fill(0)
  stage = 14
  const { port, password } = await readEndpoint(server.stdout)
  const api = { url: `http://127.0.0.1:${port}`, password, timeout }
  if (write) {
    stage = 15
    const stream = await events(api)
    try {
      await connectProvider(api, stream)
    } finally {
      stream.close()
    }
    const initMs = await vcsCheck(api, process.env.OCM_HOME!, (n) => {
      stage = n
    })
    await Bun.write("../git-init-ms", String(initMs))
  }
  stage = 16
  assert.ok((await (await request(api, "credential")).text()).includes("local-test-key"))
  stage = 17
} finally {
  key.fill(0)
  await server.stdin.end()
  await server.exited
  clearTimeout(stop)
}
assert.equal(server.exitCode, 0)
stage = 18
const db = new Database("sessions.sqlite", { readonly: true })
try {
  const row = db
    .query<{ value: string }, []>("SELECT value FROM credential WHERE integration_id='mobile'")
    .get()
  assert.ok(row && !row.value.includes("local-test-key"))
  assert.equal(typeof JSON.parse(row.value).ocm1, "string")
} finally {
  db.close()
}
