// Run the exact Bun binary and JS bundle extracted from a verified APK on a disposable emulator.
// This exercises Android's runtime and shell independently of Activity installation and drawing.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { android } from "./native"
import { sha, work } from "./tools"
import { emulator } from "./emulator"
import { gitHTTPS } from "./git-https"
import pins from "../android/git.json"
import { readEndpoint } from "./service"
import { pauseTimer, runTimer } from "../tests/automation-client"
import { continueHistory, importHistory } from "../tests/long-history-client"
import { initialFiles, undoCheck } from "../tests/undo-client"
import { blockedConfig, instructionCheck, terminalCheck } from "../tests/project-client"
import { watchCheck } from "../tests/watch-client"
import { bmp, imageCheck, imageConfig, type ImageMode } from "../tests/image-client"
import {
  checkCatalog,
  checkRestoredCompaction,
  config,
  connectProvider,
  contextChecks,
  events,
  importCheck,
  model,
  permissionChecks,
  request,
  searchChecks,
  terminal,
  type Endpoint,
} from "../tests/chat-client"
import versions from "../versions.json"

const { command, adb, shell, folder } = await emulator()

async function images(api: Endpoint, directory: string, mode: ImageMode) {
  const name = "Мой снимок.png"
  const remote = `${directory}/${name}`
  const localBmp = join(work, folder, "small.bmp")
  const remoteBmp = `${directory}/small.bmp`
  await Bun.write(localBmp, bmp)
  adb("push", "-Z", localBmp, remoteBmp)
  await imageCheck(
    api,
    directory,
    mode,
    async (bytes) => {
      const source = join(work, folder, "source.png")
      await Bun.write(source, bytes)
      adb("push", "-Z", source, remote)
      return `file://${directory}/${encodeURIComponent(name)}`
    },
    async () => Buffer.from(shell("base64", `'${remote}'`), "base64"),
    `file://${remoteBmp}`,
  )
  assert.deepEqual(Buffer.from(shell("base64", remoteBmp), "base64"), bmp)
}

// Run outside the chat fixture. Only this disposable checkout has an initial commit.
async function checkout(api: Endpoint) {
  const dir = `${home}/projects/Проект с пробелами`
  const quoted = `'${dir}'`
  shell("mkdir", quoted)
  const file = join(work, folder, "fixture-file")
  for (const [name, content] of Object.entries(initialFiles)) {
    await Bun.write(file, content)
    adb("push", "-Z", file, `${dir}/${name}`)
  }
  const git = (...args: string[]) =>
    shell(
      "env",
      `HOME=${home}`,
      `GIT_EXEC_PATH=${home}/bin`,
      "GIT_CONFIG_NOSYSTEM=1",
      `${home}/bin/git`,
      "-C",
      quoted,
      ...args,
    )
  git("init", "--template=", "-b", "main")
  git("add", "--", ".")
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "seed")
  console.log("Git: initial commit ready in separate checkout")
  const id = await undoCheck(api, dir, (name) => {
    assert.match(name, /^[a-z.]+$/)
    if (!shell("ls", "-1", quoted).split(/\r?\n/).includes(name)) return undefined
    // The adb helper trims text. Compare file contents including the final newline.
    return Buffer.from(shell("base64", `${quoted}/${name}`), "base64").toString("utf8")
  })
  assert.equal(git("worktree", "list", "--porcelain").split(/^worktree /m).length, 2)
  return { id, directory: dir }
}

async function exercise(api: Endpoint & { timeout: number }, directory: string) {
  const unauthorized = await fetch(`${api.url}/api/session`, {
    signal: AbortSignal.timeout(api.timeout),
  })
  assert.equal(unauthorized.status, 401)
  await unauthorized.arrayBuffer()
  const info = (await (await request(api, "info")).json()) as {
    version: string
  }
  assert.equal(info.version, versions.opencode)
  console.log("Authenticated local OpenCode API ready")
  const stream = await events(api)
  let id: string
  try {
    console.log("SSE connected")
    await checkCatalog(api, stream)
    await connectProvider(api, stream)
    console.log("Connected the local fixture through Desktop's provider API")
    const session = (await (
      await request(api, "session", {
        title: "Проверка Android",
        location: { directory },
        model,
        agent: "build",
      })
    ).json()) as { data: { id: string } }
    id = session.data.id
    assert.match(id, /^ses_/)
    const text = "Привет из Android"
    await (await request(api, `session/${id}/prompt`, { text })).arrayBuffer()
    await stream.next("session.text.delta")
    await (await request(api, `experimental/session/${id}/wait`, {})).arrayBuffer()
    const history = await (await request(api, `session/${id}/message?order=asc`)).text()
    assert.ok(history.includes(text) && history.indexOf("Ответ получен") > history.indexOf(text))
    assert.ok(!history.includes("local-test-key"))
    console.log("Local fixture: Russian prompt, streamed response and message history passed")
    await stream.next("session.execution.succeeded")
    await contextChecks(api, id)
    console.log("Session context: usage buckets and raw parts passed")
    await permissionChecks(api, id, stream, (name, expected) => {
      if (expected === undefined) assert.ok(!shell("ls", "-1", directory).split(/\r?\n/).includes(name))
      else assert.equal(shell("cat", `${directory}/${name}`), expected)
    })
    console.log("Agent tools: allowed write, rejected write and approved shell command passed")
  } finally {
    stream.close()
  }
  const endpoint = `experimental/session/${id}/terminal`
  const term = (await (
    await request(api, endpoint, {
      args: [],
      title: "Shell",
      cwd: directory,
      env: {},
      size: { cols: 70, rows: 24 },
    })
  ).json()) as { data: { id: string; command: string } }
  const pty = `experimental/persistent-pty/${term.data.id}`
  try {
    assert.equal(term.data.command, "/system/bin/sh")
    await terminal(
      api,
      pty,
      "git --version\rgit --exec-path\rrg --version\rTEST_VAR=verified\recho $TEST_VAR-pty\r",
    )
    const snapshot = await (await request(api, `${endpoint}/read`)).text()
    assert.ok(snapshot.includes("verified-pty"))
    assert.ok(snapshot.includes("Workspace $ "), "Expected the short Android shell prompt")
    assert.ok(snapshot.includes(`git version ${pins.version}`) && snapshot.includes("ripgrep 16.0.0"))
    assert.ok(snapshot.includes(`${home}/bin`), "Terminal must use the packaged Git helpers")
  } finally {
    await request(api, pty, undefined, "DELETE")
  }
  console.log("PTY: authenticated WebSocket, /system/bin/sh, git, rg, replay and close passed")
  const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  await request(
    api,
    `experimental/fs/write?${location}&path=${encodeURIComponent("src/Тест.txt")}`,
    "Проект на Android",
  )
  assert.ok((await (await request(api, `fs/list?${location}&path=src`)).text()).includes("Тест.txt"))
  await searchChecks(api, id)
  console.log("Android ripgrep: agent glob, grep and read passed")
  await importCheck(api, id, directory)
  console.log("Desktop session export, import and imported session context passed")
  const repo = await checkout(api)
  await terminalCheck(api, repo.id, repo.directory, directory, false)
  for (const marker of ["ALPHA", "BETA", "FALLBACK"]) {
    const rules = `${home}/projects/rules-${marker}`
    const file = join(work, folder, "fixture-file")
    shell("mkdir", rules)
    await Bun.write(file, `OCM-RULE-${marker}`)
    adb("push", "-Z", file, `${rules}/${marker === "FALLBACK" ? "CLAUDE.md" : "AGENTS.md"}`)
    await Bun.write(file, blockedConfig)
    adb("push", "-Z", file, `${rules}/opencode.json`)
    await instructionCheck(api, rules, marker)
  }
  console.log("Project AGENTS.md and CLAUDE.md fallback reached the model; project commands stayed disabled")
  const push = async (target: string, contents: string) => {
    const file = join(work, folder, "fixture-file")
    await Bun.write(file, contents)
    adb("push", "-Z", file, target)
  }
  await watchCheck(
    api,
    directory,
    async (name, value) => {
      assert.equal(name, "Проверка.txt")
      const file = `${directory}/${name}`
      if (value === undefined) shell("rm", file)
      else await push(file, value)
    },
    (value) => push(`${home}/config/opencode.json`, value),
    repo.directory,
  )
  await checkRestoredCompaction(api, directory, "xingchi-2")
  await images(api, directory, "default")
  // Use a non-executable command template. An edit to the referenced file alone must
  // refresh the live catalog, even if other projects receive the event first.
  const changes = await events(api)
  try {
    const ref = `${home}/config/template.txt`
    const route = `config?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
    await push(ref, "OCM-REF-ONE")
    const commands = { fixturelive: { template: "{file:template.txt}" } }
    await push(`${home}/config/opencode.json`, JSON.stringify({ ...JSON.parse(config), commands }))
    for (const expected of ["OCM-REF-ONE", "OCM-REF-TWO"]) {
      if (expected === "OCM-REF-TWO") await push(ref, expected)
      for (let count = 0; ; count++) {
        assert.ok(count < 20, "Missing reference reload")
        await changes.next("config.updated")
        if ((await (await request(api, route)).text()).includes(expected)) break
      }
    }
    console.log("Config: global file substitution refreshed on Android")
  } finally {
    changes.close()
  }
  await importHistory(api, directory)
  return id
}

async function launch<T>(
  home: string,
  dataKey: Uint8Array,
  run: (api: Endpoint & { timeout: number }) => Promise<T>,
) {
  const args = [
    `cd ${home} && exec env HOME=${home} OCM_HOME=${home} TMPDIR=${home}`,
    ...["config", "data", "cache", "state"].map((name) => `XDG_${name.toUpperCase()}_HOME=${home}/${name}`),
    "SHELL=/system/bin/sh OCM_KEY_STDIN=1 OCM_RESUME_SESSIONS=1 OCM_TASK_EVENTS=1",
    `PATH=${home}/bin:/system/bin:/system/xbin GIT_EXEC_PATH=${home}/bin GIT_TEMPLATE_DIR= GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_PAGER=cat`,
    `OPENCODE_RIPGREP_PATH=${home}/librg.so`,
    "./libbun.so --no-env-file --no-install --preload ./provider.fixture.ts ./server.mjs",
  ]
  const proc = Bun.spawn([...command, "shell", "-T", args.join(" ")], {
    stdout: "pipe",
    stdin: "pipe",
    stderr: "pipe",
  })
  // This process runs only the disposable test profile. Report the failure class, never
  // dump Bun's minified source lines, request bodies, credentials or the launcher handshake.
  const failure = (async () => {
    const decoder = new TextDecoder()
    let tail = ""
    for await (const bytes of proc.stderr)
      tail = (tail + decoder.decode(bytes, { stream: true })).slice(-4096)
    const known = [
      "Missing application key",
      "Launcher closed during setup",
      "Unexpected launcher input",
      "An isolated application directory is required",
      "Unexpected transport",
      "Cannot find module",
      "Permission denied",
      "No such file or directory",
      "No space left on device",
      "device offline",
    ]
    return (
      known.find((message) => tail.includes(message)) ??
      tail.match(
        /\b(?:[A-Z][a-zA-Z]*Error|E[A-Z_]{3,}|SIG[A-Z]{3,}|Aborted|Killed|Segmentation fault)\b/,
      )?.[0] ??
      `unclassified stderr: ${tail.length} characters`
    )
  })()
  const timeout = 600000
  // Match the emulator budget of MainActivity: software ARM64 cold imports on x64
  // can exceed the timeout for a single request, especially during compilation.
  const startup = 1200000
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
  }, startup)
  try {
    proc.stdin.write(dataKey)
    await proc.stdin.flush()
    const tasks: string[] = []
    const ready = await readEndpoint(proc.stdout, (line) => tasks.push(line)).catch(async (error) => {
      const exit = await proc.exited
      const reason = await failure
      if (timedOut)
        throw Error(`Android service startup exceeded ${startup / 1000} s`, {
          cause: error,
        })
      throw Error(`Android service startup: exit ${exit} (${reason})`, {
        cause: error,
      })
    })
    clearTimeout(timer)
    const local = adb("forward", "tcp:0", `tcp:${ready.port}`)
    assert.match(local, /^\d+$/)
    try {
      const result = await run({
        url: `http://127.0.0.1:${local}`,
        password: ready.password,
        timeout,
      })
      for (const task of tasks)
        assert.match(task, /^OCM_TASK (running|holding|background|waiting|question|done|failed|stopped|seen) ses_[\w-]{1,128}$/)
      if (result && typeof result === "object" && "timer" in result && "id" in result) {
        for (const signal of ["running", "waiting", "done", "stopped"])
          assert.ok(tasks.includes(`OCM_TASK ${signal} ${result.id}`), signal)
        console.log("Task pipe: execution, permission, result and interruption verified on Android")
      }
      return result
    } finally {
      adb("forward", "--remove", `tcp:${local}`)
    }
  } finally {
    clearTimeout(timer)
    const force = setTimeout(() => proc.kill(), 30000)
    try {
      await proc.stdin.end()
      await proc.exited
    } finally {
      clearTimeout(force)
      if (proc.exitCode === null) proc.kill()
    }
  }
}

const home = shell("mktemp", "-d", "/data/local/tmp/ocm.XXXXXXXXXX")
assert.match(home, /^\/data\/local\/tmp\/ocm\.[a-zA-Z0-9]+$/)
try {
  const dir = join(work, folder)
  const file = join(dir, "opencode.json")
  await Bun.write(file, config)
  shell("mkdir", `${home}/config`)
  adb("push", "-Z", file, `${home}/config/`)
  const bundle = join(dir, "assets/server.mjs")
  const rg = join(dir, "lib", android.abi, "librg.so")
  adb(
    "push",
    "-Z",
    join(dir, "lib", android.abi, "libbun.so"),
    rg,
    bundle,
    "tests/provider.fixture.ts",
    `${home}/`,
  )
  shell("chmod", "700", `${home}/libbun.so`, `${home}/librg.so`)
  const hashes = shell("sha256sum", `${home}/libbun.so`, `${home}/server.mjs`, `${home}/librg.so`).split(
    /\r?\n/,
  )
  assert.deepEqual(
    hashes.map((line) => line.split(" ")[0]),
    [android.bunSha256, await sha(bundle), await sha(rg)],
  )
  assert.match(shell(`${home}/librg.so`, "--version"), /^ripgrep 16\.0\.0\b/)
  shell("mkdir", `${home}/bin`)
  for (const lib of ["libgit.so", "libgit_remote_http.so"]) {
    const source = join(dir, "lib", android.abi, lib)
    adb("push", "-Z", source, `${home}/${lib}`)
    shell("chmod", "700", `${home}/${lib}`)
    assert.equal(shell("sha256sum", `${home}/${lib}`).split(" ")[0], await sha(source))
  }
  for (const [name, lib] of Object.entries({
    git: "libgit.so",
    "git-remote-http": "libgit_remote_http.so",
    "git-remote-https": "libgit_remote_http.so",
    rg: "librg.so",
    bun: "libbun.so",
  }))
    shell("ln", "-s", `${home}/${lib}`, `${home}/bin/${name}`)
  const imagesOnly = Bun.argv.includes("--images")
  if (!imagesOnly) await gitHTTPS(command, home)
  // Windows adb shell -T can truncate stdin at Ctrl-Z. Only the disposable test
  // profile crosses this pipe; the real Android launcher writes 32 raw bytes.
  const key = Buffer.from(randomBytes(24).toString("base64"), "ascii")
  assert.equal(key.length, 32)
  const directory = `${home}/projects/Workspace`
  if (imagesOnly) {
    // Reopen with each config so the watcher cannot apply a setting mid-prompt.
    for (const mode of ["default", "custom", "disabled"] as const) {
      await Bun.write(file, imageConfig(mode))
      adb("push", "-Z", file, `${home}/config/`)
      await launch(home, key, async (api) => {
        const stream = await events(api)
        await checkCatalog(api, stream).finally(() => stream.close())
        await images(api, directory, mode)
      })
    }
  } else {
    const { id, timer } = await launch(home, key, async (api) => ({
      id: await exercise(api, directory),
      timer: await pauseTimer(api, directory),
    }))
    await launch(home, key, async (api) => {
      const credentials = await (await request(api, "credential")).text()
      assert.ok(credentials.includes("local-test-key"))
      assert.ok((await (await request(api, `session/${id}/message`)).text()).includes("Ответ получен"))
      const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      assert.equal(
        await (await request(api, `fs/read/src/${encodeURIComponent("Тест.txt")}?${location}`)).text(),
        "Проект на Android",
      )
      console.log("Restart: encrypted provider entry, SQLite chat and UTF-8 file restored")
      await runTimer(api, timer)
      await continueHistory(api)
    })
  }
} finally {
  shell("rm", "-rf", home)
}
