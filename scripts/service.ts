import { join } from "node:path"
import { copyFileSync, mkdirSync } from "node:fs"
import { service } from "./bundle"

// The same startup handshake is used by the Windows preview and the ARM64 emulator smoke run.
export async function readEndpoint(stdout: ReadableStream<Uint8Array>, onTask?: (line: string) => void) {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let lines = ""
  while (true) {
    const result = await reader.read()
    if (result.done) throw Error("OpenCode exited before binding to loopback")
    lines += decoder.decode(result.value, { stream: true })
    const ready = /^OCM_READY (\d+) ([a-f\d-]{72})\r?\n/m.exec(lines)
    if (!ready) {
      lines = lines.slice(-1024)
      continue
    }
    reader.releaseLock()
    if (onTask) {
      let pending = ""
      const write = (chunk: string) => {
        const parts = (pending + chunk).split(/\r?\n/)
        pending = parts.pop()!.slice(-512)
        for (const line of parts) if (line.startsWith("OCM_TASK ")) onTask(line)
      }
      write(lines.slice(ready.index + ready[0].length))
      void stdout
        .pipeTo(new WritableStream({ write: (chunk) => write(decoder.decode(chunk, { stream: true })) }))
        .catch(() => {})
    } else void stdout.pipeTo(new WritableStream()).catch(() => {})
    return { port: ready[1], password: ready[2] }
  }
}

// Test-only validated origin, never an executable path or an arbitrary server URL.
export function loopbackFixtureOrigin(origin: string) {
  if (typeof origin !== "string") throw Error("Invalid synthetic loopback fixture origin")
  const url = new URL(origin)
  if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
      !url.port || Number(url.port) < 1024) throw Error("Invalid synthetic loopback fixture origin")
  return url.origin
}

// Keep the preview out of the workstation's profile. Read the endpoint from a private pipe.
export async function launch(
  home: string,
  port = 0,
  fixture: boolean | { mode: "loopback"; origin: string } = false,
  dataKey?: Uint8Array,
  bundle = service,
  onTask?: (line: string) => void,
) {
  const loopback = typeof fixture === "object" ? (
    fixture?.mode === "loopback" ? loopbackFixtureOrigin(fixture.origin) : undefined
  ) : undefined
  if (typeof fixture !== "boolean" && !loopback) throw Error("Invalid service test fixture")
  mkdirSync(home, { recursive: true })
  const script = join(home, "server.mjs")
  copyFileSync(bundle, script)
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.PATH,
    COMSPEC: process.env.COMSPEC,
    TEMP: home,
    TMP: home,
    USERPROFILE: home,
    HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    OCM_HOME: home,
    OCM_KEY_STDIN: dataKey ? "1" : undefined,
    OCM_RESUME_SESSIONS: dataKey ? "1" : undefined,
    OCM_TASK_EVENTS: onTask ? "1" : undefined,
    OCM_PORT: String(port),
    OCM_TEST_LOOPBACK_ORIGIN: loopback,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
  }
  const preload = loopback ? ["--preload", join(import.meta.dir, "../tests/mcp-loopback.fixture.ts")]
    : fixture ? ["--preload", join(import.meta.dir, "../tests/provider.fixture.ts")] : []
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", ...preload, script], {
    cwd: home,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const timer = setTimeout(() => proc.kill(), 30000)
  try {
    if (dataKey) {
      proc.stdin.write(dataKey)
      await proc.stdin.flush()
    }
    const ready = await readEndpoint(proc.stdout, onTask)
    return {
      url: `http://127.0.0.1:${ready.port}`,
      password: ready.password,
      env,
      terminate: async () => {
        proc.kill()
        await proc.exited
      },
      close: async () => {
        const force = setTimeout(() => proc.kill(), 6000)
        await proc.stdin.end()
        await proc.exited
        clearTimeout(force)
      },
    }
  } catch (err) {
    proc.kill()
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export function desktopEnv(api: Awaited<ReturnType<typeof launch>>) {
  return {
    ...api.env,
    RUNE_DIRS_ROOT: join(api.env.OCM_HOME, "desktop"),
    OPENCODE_SERVER_URL: api.url,
    OPENCODE_SERVER_PASSWORD: api.password,
  }
}
