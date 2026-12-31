// Desktop speaks the same authenticated API and event stream here as on a workstation.
import { ServerProcess } from "@opencode/server/process"
import { Effect } from "effect"
import { Database } from "bun:sqlite"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import versions from "../versions.json"
import { initCredentials } from "./credentials"
import { taskPipeReady } from "./task-events"

const home = process.env.OCM_HOME
if (!home || (await realpath(home)) !== (await realpath(process.cwd())))
  throw Error("An isolated application directory is required")
const workspace = join(home, "projects", "Workspace")
await mkdir(workspace, { recursive: true })
await mkdir(join(home, "config"), { recursive: true })
process.chdir(workspace)

// The parent holds the write end of stdin. The kernel closes it if Android kills the activity's process.
const closed = new Promise<void>((resolve) => {
  const close = () => {
    // If a long-lived event stream is still draining, do not leave the server orphaned.
    setTimeout(() => process.exit(0), 5000).unref()
    resolve()
  }
  process.stdin.once("end", close).once("error", close)
})
await initCredentials()
process.stdin.resume()
// Startup recovery must never resume work that still belongs to another process.
// A separate SQLite file holds the process lock, including while the previous
// child drains its last streams. It never locks the actual session database.
if (process.env.OCM_RESUME_SESSIONS === "1") {
  const owner = new Database(join(home, "service-owner.sqlite"))
  owner.exec("PRAGMA busy_timeout = 15000")
  owner.exec("BEGIN EXCLUSIVE")
  process.once("exit", () => owner.close())
}
const password = crypto.randomUUID() + crypto.randomUUID()
const port = Number(process.env.OCM_PORT || 0)
const start = (listen: number) =>
  ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: listen,
    password,
    app: { name: "opencode-mobile", version: versions.opencode },
    database: { path: join(home, "sessions.sqlite") },
    config: {
      directory: join(home, "config"),
      project: false,
      claude: false,
      content: JSON.stringify({
        permissions: [
          { action: "*", resource: "*", effect: "ask" },
          ...["read", "glob", "grep"].map((action) => ({
            action,
            resource: "*",
            effect: "allow",
          })),
          { action: "external_directory", resource: "*", effect: "ask" },
        ],
      }),
    },
    // Only text discovery uses CLAUDE.md as a fallback. Executable project config stays off.
    instructions: { claude: true },
    models: { fetch: false },
    // Desktop subscribes to opened files. Config roots use non-recursive entry watches
    // in the mobile bundle; no desktop native watcher or full checkout scan is needed.
    fs: { filewatcher: true, fff: false },
  })
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* start(port)
      if (!("port" in server.address)) throw Error("Expected loopback service")
      // This pipe is private to the launcher. Never log or persist its contents.
      process.stdout.write(`OCM_READY ${server.address.port} ${password}\n`)
      taskPipeReady()
      yield* Effect.raceFirst(
        server.shutdown,
        Effect.promise(() => closed),
      )
    }),
  ),
)
