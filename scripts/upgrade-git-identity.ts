// Offline 13 -> 14 Git-identity migration rehearsal, separate from the ordinary
// archive migration gate. Usage:
// bun scripts/upgrade-git-identity.ts <checkout-path>
// The current 2.7.0 host bundle must already have been built in this checkout.
// No Git fetch/clone, external model calls, real accounts, or actual app profile.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import versions from "../versions.json"
import { service } from "./bundle"
import { root } from "./native"
import { launch } from "./service"
import { run, scratch, sha } from "./tools"
import { checkCatalog, config, connectProvider, events, model, request, type Endpoint } from "../tests/chat-client"

const previousAPK = "dc8ad84ffc6f610634d014f20981b24b8918f5ec8f2934a8bb2e53fb3db96b73"
const previousServer = "f8e7315638fc885cc6f111a1eca79e73d1a63dc89759faee51f7954fc400c006"
assert.equal(versions.opencode, "2.7.0")
assert.equal(versions.commit, "0bca64a044e2313bc4120aabb9b7eef995dcee1c")
assert.ok(Bun.argv[2], "Specify the verified local 0.4.3 code13 APK")
const previous = realpathSync(resolve(Bun.argv[2]!))
assert.equal(await sha(previous), previousAPK, "Wrong 0.4.3 candidate APK")
const candidateServer = await sha(service)
assert.notEqual(candidateServer, previousServer, "Rebuild the 2.7.0 server bundle first")

function inside(parent: string, child: string) {
  const sub = relative(parent, child)
  return sub === "" || (sub !== ".." && !sub.startsWith(".." + sep) && !isAbsolute(sub))
}

// The caller-provided scratch root must already exist; validate before any write.
const scratchRoot = realpathSync(scratch)
assert.ok(!inside(realpathSync(root), scratchRoot), "Use scratch outside the current Git checkout")
assert.ok(!inside(realpathSync(resolve(dirname(previous), "..")), scratchRoot), "Use scratch outside the prior APK checkout")
const home = mkdtempSync(join(scratchRoot, "ocm-upgrade-git-identity-"))
assert.equal(dirname(realpathSync(home)), scratchRoot)
const mixed = join(home, "projects", "MixedCase")
const twin = join(home, "projects", "LowercaseTwin")
const utf8 = "OpenCode mobile migration — Привет\n"
const prompt = "Git identity history marker"
const action = "fixture-deploy"
const duplicate = "fixture/shared"
const unique = "fixture/mixed-only"
const key = randomBytes(32)

type Session = { id: string; projectID: string; title: string; location: { directory: string } }
type Saved = { id: string; projectID: string; action: string; resource: string }
type Timer = { id: string; projectID: string; sessionID: string; status: string; runCount: number }
type Message = { id: string; type: string; text?: string }

async function data<T>(api: Endpoint, path: string, body?: object, method?: string): Promise<T> {
  const response = await request(api, path, body, method)
  return (await response.json()).data as T
}

async function version(api: Endpoint, expected: string) {
  const response = await (await request(api, "info")).json()
  assert.equal(response.version ?? response.data?.version, expected, "Unexpected running server pin")
}

async function repo(directory: string, origin: string) {
  mkdirSync(directory, { recursive: true })
  await Bun.write(join(directory, "fixture.txt"), utf8)
  const git = (...args: string[]) => {
    const child = Bun.spawnSync([
      "git", "-c", "user.name=Migration Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args,
    ], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        COMSPEC: process.env.COMSPEC,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TEMP: home,
        TMP: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    assert.ok(child.success, "Local synthetic Git command failed: " + args[0])
    return child.stdout.toString().trim()
  }
  git("init", "--quiet", "--template=", "-b", "main")
  git("add", "--", "fixture.txt")
  git("commit", "--quiet", "-m", "Migration fixture")
  git("remote", "add", "origin", origin) // config only; never contact the URL
  assert.equal(git("remote", "get-url", "origin"), origin)
  return { head: git("rev-parse", "HEAD"), readHead: () => git("rev-parse", "HEAD") }
}

async function create(api: Endpoint, directory: string, title: string) {
  const session = await data<Session>(api, "session", {
    title,
    location: { directory },
    model,
    agent: "build",
    permissions: [{ action, resource: "*", effect: "ask" }],
  })
  assert.match(session.id, /^ses_/)
  assert.ok(session.projectID)
  return session
}

const route = (id: string) => "session/" + id
const timerRoute = (id: string) => "experimental/automation/" + id

async function save(api: Endpoint, session: Session, resource: string) {
  const asked = await data<{ id: string; effect: string }>(api, route(session.id) + "/permission", {
    action,
    resources: [resource],
    save: [resource],
  })
  assert.equal(asked.effect, "ask")
  assert.equal(
    (await request(api, route(session.id) + "/permission/" + asked.id + "/reply", { decision: "always" })).status,
    204,
  )
  const saved = (await rules(api, session.projectID)).find((r) => r.resource === resource)
  assert.ok(saved, "Fixture saved permission missing")
  assert.equal(saved.projectID, session.projectID)
  return saved
}

async function rules(api: Endpoint, projectID: string) {
  const saved = await data<Saved[]>(api, "permission/saved?projectID=" + encodeURIComponent(projectID))
  return saved.filter((rule) => rule.action === action)
}

async function pausedTimer(api: Endpoint, id: string) {
  const created = await data<Timer>(api, "experimental/automation", {
    sessionID: id,
    name: "Git identity timer",
    trigger: { type: "at", at: "in 24 hours" },
    action: { type: "prompt", prompt: "Git identity timer fixture" },
  })
  const timer = await data<Timer>(api, timerRoute(created.id) + "/pause", {})
  assert.equal(timer.sessionID, id)
  assert.equal(timer.status, "paused")
  assert.equal(timer.runCount, 0)
  return timer
}

try {
  const old = join(home, "previous")
  mkdirSync(old)
  run(["jar", "xf", previous, "assets/server.mjs"], old)
  const oldBundle = join(old, "assets/server.mjs")
  assert.equal(await sha(oldBundle), previousServer, "Wrong embedded 0.4.3 server bundle")
  await Bun.write(join(home, "config/opencode.json"), config)

  // 2.6.7 preserves the path case; 2.7.0 canonicalizes this host's repository name.
  const mixedCommit = await repo(mixed, "https://github.com/Ocm-Fixture/MixedCase.git")
  const twinCommit = await repo(twin, "https://github.com/ocm-fixture/mixedcase.git")

  const oldApi = await launch(home, 0, true, key, oldBundle)
  const seed = await (async () => {
    try {
      await version(oldApi, "2.6.7")
      const stream = await events(oldApi)
      try {
        await checkCatalog(oldApi, stream)
        await connectProvider(oldApi, stream)
        const a = await create(oldApi, mixed, "Mixed case fixture")
        const b = await create(oldApi, twin, "Lowercase fixture")
        assert.notEqual(a.projectID, b.projectID, "Fixture does not exercise a legacy Git identity")
        await request(oldApi, route(a.id) + "/prompt", { text: prompt })
        assert.equal((await stream.next("session.execution.succeeded")).sessionID, a.id)
        const history = await data<Message[]>(oldApi, route(a.id) + "/message?order=asc")
        const originalMessage = history.find((m) => m.type === "user" && m.text === prompt)
        assert.ok(originalMessage?.id, "Old fixture message missing")
        const messages = history.map((m) => ({ id: m.id, type: m.type }))
        assert.ok(messages.some((m) => m.type === "assistant"), "Old fixture assistant reply missing")

        const oldDuplicate = await save(oldApi, a, duplicate)
        const kept = await save(oldApi, b, duplicate)
        const moved = await save(oldApi, a, unique)
        assert.notEqual(oldDuplicate.id, kept.id)
        assert.deepEqual((await rules(oldApi, a.projectID)).map((r) => r.resource).sort(), [unique, duplicate].sort())
        assert.deepEqual((await rules(oldApi, b.projectID)).map((r) => r.resource), [duplicate])
        const timer = await pausedTimer(oldApi, a.id)
        assert.equal(timer.projectID, a.projectID)
        return { a, b, originalMessage, messages, oldDuplicate, kept, moved, timer }
      } finally {
        stream.close()
      }
    } finally {
      await oldApi.close()
    }
  })()

  const ensureSession = async (api: Endpoint) => {
    const a = await data<Session>(api, route(seed.a.id))
    const b = await data<Session>(api, route(seed.b.id))
    assert.equal(a.id, seed.a.id)
    assert.equal(a.title, seed.a.title)
    assert.equal(a.location.directory, seed.a.location.directory)
    assert.equal(a.projectID, seed.b.projectID)
    assert.equal(b.id, seed.b.id)
    assert.equal(b.title, seed.b.title)
    assert.equal(b.location.directory, seed.b.location.directory)
    assert.equal(b.projectID, seed.b.projectID)
    const messages = await data<Message[]>(api, route(a.id) + "/message?order=asc")
    assert.ok(messages.some((m) => m.id === seed.originalMessage.id && m.text === prompt))
    for (const prior of seed.messages)
      assert.ok(messages.some((m) => m.id === prior.id && m.type === prior.type), "Prior transcript message missing")
    assert.equal(
      await (await request(api, "fs/read/fixture.txt?location%5Bdirectory%5D=" + encodeURIComponent(mixed))).text(),
      utf8,
    )
    assert.equal(await Bun.file(join(mixed, "fixture.txt")).text(), utf8)
    assert.equal(await Bun.file(join(twin, "fixture.txt")).text(), utf8)
    const timer = await data<Timer>(api, timerRoute(seed.timer.id))
    assert.equal(timer.id, seed.timer.id)
    assert.equal(timer.sessionID, a.id)
    assert.equal(timer.projectID, seed.b.projectID)
    assert.equal(timer.status, "paused")
    assert.equal(timer.runCount, 0)
  }

  const next = await launch(home, 0, true, key, service)
  try {
    await version(next, "2.7.0")
    // Resolving the legacy working directory in the real service performs adoption.
    const normalized = await create(next, mixed, "Migration resolution fixture")
    assert.equal(normalized.projectID, seed.b.projectID)
    assert.notEqual(normalized.projectID, seed.a.projectID)
    await ensureSession(next)

    const migrated = await rules(next, normalized.projectID)
    assert.deepEqual(migrated.map((r) => r.resource).sort(), [duplicate, unique].sort())
    assert.equal(migrated.find((r) => r.resource === duplicate)?.id, seed.kept.id, "Duplicate target rule not preserved")
    assert.equal(migrated.find((r) => r.resource === unique)?.id, seed.moved.id, "Unique legacy rule not moved")
    assert.ok(!migrated.some((r) => r.id === seed.oldDuplicate.id), "Stale legacy duplicate still present")
    assert.deepEqual(await rules(next, seed.a.projectID), [])
    assert.equal((await request(next, "permission/saved/" + seed.kept.id, undefined, "DELETE")).status, 204)
  } finally {
    await next.close()
  }

  // A second cold launch must not resurrect a rule that was explicitly revoked
  // after adoption. Re-resolve the original mixed-case Git directory.
  const restarted = await launch(home, 0, true, key, service)
  try {
    await version(restarted, "2.7.0")
    const normalized = await create(restarted, mixed, "Migration retry fixture")
    assert.equal(normalized.projectID, seed.b.projectID)
    await ensureSession(restarted)
    const saved = await rules(restarted, normalized.projectID)
    assert.deepEqual(saved.map((r) => r.resource), [unique])
    assert.equal(saved[0]?.id, seed.moved.id)
    assert.deepEqual(await rules(restarted, seed.a.projectID), [])
  } finally {
    await restarted.close()
  }

  // Neither repo's actual Git commit or file contents should have been rewritten.
  // .git/opencode may legitimately change as the server caches project identity.
  assert.equal(mixedCommit.readHead(), mixedCommit.head)
  assert.equal(twinCommit.readHead(), twinCommit.head)
  assert.equal(await sha(service), candidateServer, "Target bundle changed during the rehearsal")
  console.log("Git identity migration 13 -> 14 PASS: normalized project, existing session, history, file, paused timer, duplicate/unique rules, revoke persistence")
  console.log("Previous APK " + previousAPK + "; previous server " + previousServer + "; target server " + candidateServer)
} finally {
  key.fill(0)
  // Remove only the created synthetic profile; never traverse a caller's repo.
  const actual = realpathSync(home)
  assert.equal(dirname(actual), scratchRoot)
  assert.ok(basename(actual).startsWith("ocm-upgrade-git-identity-"))
  rmSync(actual, { recursive: true, force: true, maxRetries: 4 })
}
