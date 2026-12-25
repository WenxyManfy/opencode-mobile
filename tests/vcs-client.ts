import assert from "node:assert/strict"
import { join } from "node:path"
import { checkCatalog, events, request, type Endpoint } from "./chat-client"

// Both the Windows test and the installed Android instrumentation own a fresh profile.
// The service must discover the real executable and refresh its location after init.
export async function vcsCheck(api: Endpoint, home: string, stage: (n: number) => void) {
  const directory = join(home, "projects", "Workspace")
  const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  async function read(path = "", args = "") {
    return ((await (await request(api, `vcs${path}?${query}${args}`)).json()) as { data: unknown }).data
  }
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
        GIT_TEMPLATE_DIR: process.env.GIT_TEMPLATE_DIR,
        HOME: home,
        TMPDIR: home,
        GIT_TERMINAL_PROMPT: "0",
      },
      timeout: api.timeout ?? 15000,
    })
    assert.ok(p.success, `${args[0]}: ${p.stderr.toString().slice(-400)}`)
    return p.stdout.toString().trim()
  }
  const ready = async () => {
    const stream = await events(api)
    try {
      await checkCatalog(api, stream)
    } finally {
      stream.close()
    }
  }
  stage(21)
  assert.match(git("--version"), /^git version /)
  await ready()
  const file = "Тест.txt"
  const path = join(directory, file)
  const original = "Первая строка\n"
  await Bun.write(path, original)
  assert.deepEqual(await read("/diff", "&mode=working&untracked=folders"), [])
  assert.ok(!(await Bun.file(join(directory, ".git", "HEAD")).exists()))
  stage(22)
  // Desktop's native transport sends {} for a POST with no explicit payload.
  const start = performance.now()
  assert.equal((await request(api, `vcs/init?${query}`, {})).status, 204)
  const initMs = Math.round(performance.now() - start)
  assert.ok(await Bun.file(join(directory, ".git", "HEAD")).exists())
  stage(23)
  assert.equal(await Bun.file(path).text(), original)
  git("add", "--", file)
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "start")
  git("branch", "-M", "main")
  git("switch", "-c", "sample")
  stage(24)
  // Initialization invalidates the old location. Git's initial branch comes
  // from a separate asynchronous refresh, independent of the model catalog.
  const stream = await events(api)
  try {
    const current = async () => (await read()) as { provider?: string; branch: { current?: string } }
    const initial = await current()
    if (!initial.provider) await stream.next("vcs.branch.updated")
    const info = await current()
    assert.equal(info.provider, "git")
    assert.equal(info.branch.current, "sample")
  } finally {
    stream.close()
  }
  assert.deepEqual(((await read("/branch")) as string[]).sort(), ["main", "sample"])
  stage(25)
  await Bun.write(path, original + "Пример\n")
  assert.deepEqual(await read("/status"), [{ file, additions: 1, deletions: 0, status: "modified" }])
  const changes = (await read("/diff", "&mode=working")) as { file: string; patch: string }[]
  assert.equal(changes.length, 1)
  assert.equal(changes[0].file, file)
  assert.ok(changes[0].patch.includes("+Пример"))
  stage(26)
  git("restore", "--", file)
  assert.equal(await Bun.file(path).text(), original)
  assert.deepEqual(await read("/status"), [])
  stage(27)
  const mirror = join(home, "mirror.git")
  const clone = join(home, "copy")
  git("init", "--bare", "-b", "main", mirror)
  git("push", mirror, "main")
  git("clone", "--no-local", mirror, clone)
  assert.equal(git("-C", clone, "rev-parse", "HEAD"), git("rev-parse", "HEAD"))
  assert.equal(await Bun.file(join(clone, file)).text(), original)
  stage(28)
  // Desktop can expand a folder in the sidebar. The phone's flat accordion only accepts files.
  const nested = "src/Код.ts"
  await Bun.write(join(directory, nested), "export const example = 45\n")
  type Row = { file: string; additions: number; patch: string }
  const rows = async (mode: string) => (await read("/diff", `&mode=working&${mode}`)) as Row[]
  assert.deepEqual(
    (await rows("untracked=folders&context=0")).map((row) => row.file),
    ["src/"],
  )
  const full = await rows("untracked=files&context=1000000")
  assert.deepEqual(
    full.map((row) => row.file),
    [nested],
  )
  assert.equal(full[0].additions, 1)
  assert.ok(full[0].patch.includes("+export const example = 45"))
  assert.equal(git("ls-files", "--", nested), "")
  return initMs
}
