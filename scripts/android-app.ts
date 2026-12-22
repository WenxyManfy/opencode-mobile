// Installs the signed preview and checks the launcher, Bun bootstrap and first Rune frame.
// Use an unlocked, disposable ARM64 emulator. Keeps application data across upgrades.
import assert from "node:assert/strict"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { emulator } from "./emulator"
import { apk, work } from "./tools"

const { command, adb, shell, api, digest, serial } = await emulator("app")
const name = "dev.ocmobile.app.preview"
async function capture(label: string) {
  const screen = Bun.spawnSync([...command, "exec-out", "screencap", "-p"], { timeout: 180000 })
  assert.ok(screen.success && screen.stdout.readUInt32BE(0) === 0x89504e47)
  const target = join(work, `${serial}-${label}.png`)
  await Bun.write(target, screen.stdout)
  const image = await Bun.file(target).image().metadata()
  assert.ok(image.width && image.height, "Invalid screenshot")
  return target
}
assert.equal(shell("getprop", "sys.boot_completed"), "1", "Wait for Android to boot")
if (!Bun.argv.includes("--installed")) {
  const result = adb("install", "--no-incremental", "-r", apk)
  assert.match(result, /Success/)
  console.log("PackageManager: installed the signed APK")
}
const path = shell("cmd", "package", "path", name).match(
  /^package:(\/data\/app\/[\w.=/+~-]+\/base\.apk)$/,
)?.[1]
assert.ok(path, "Missing base APK")
assert.equal(shell("sha256sum", path).split(" ")[0], digest, "Installed APK differs from the build")
if (api >= 33) shell("cmd", "locale", "set-app-locales", name, "--locales", "ru-RU")
shell("cmd", "activity", "force-stop", name)
const marker = crypto.randomUUID()
shell("log", "-p", "i", "-t", "OCMTest", marker)
const splash = Bun.argv.includes("--splash")
const result = shell(
  "cmd",
  "activity",
  "start-activity",
  ...(splash ? ["-W"] : []),
  "-n",
  `${name}/.MainActivity`,
)
assert.match(result, /Starting: Intent/)
if (splash) console.log(`Launch screenshot: ${await capture("launch")}`)
const proc = Bun.spawn(
  [
    ...command,
    "logcat",
    "-v",
    "brief",
    "-s",
    "OCMTest:I",
    "OpenCode:I",
    "libc:F",
    "AndroidRuntime:E",
    "DEBUG:F",
    "ActivityManager:W",
    "Rune:I",
  ],
  { stdout: "pipe", stderr: "inherit" },
)
const timer = setTimeout(() => proc.kill(), 25 * 60 * 1000)
try {
  let pid = ""
  let frame = false
  let started = false
  for await (const line of createInterface({ input: Readable.from(proc.stdout) })) {
    if (line.includes(marker)) started = true
    if (!started) continue
    if (
      line.includes(`Cmdline: ${name}`) ||
      line.includes(`Process: ${name},`) ||
      line.includes(`ANR in ${name}`)
    )
      throw Error("Android reported an application crash or ANR; inspect logcat on the emulator")
    const match = /^[IEWF]\/([\w.]+)\s*\(\s*(\d+)\): (.*)$/.exec(line)
    if (!match) continue
    const [, tag, processID, message] = match
    if (tag === "OpenCode" && /^Startup:|^Local service failed/.test(message)) throw Error(message)
    if (tag === "OpenCode" && message === "Local service ready") {
      pid = processID
      console.log("Authenticated local service ready in the application")
    }
    if (processID !== pid) continue
    if (tag === "Rune" && /out of TLS keys|memory allocation of \d+ bytes failed/.test(message))
      throw Error(`Desktop runtime failed: ${message}`)
    if (tag === "Rune" && message.includes("using the CPU renderer"))
      console.log("GPU unavailable: Rune selected the CPU renderer")
    if (tag === "libc" || message.startsWith("Local service stopped"))
      throw Error(`Application process ${pid} failed; inspect adb logcat -b crash -d`)
    if (tag === "OpenCode" && message === "Desktop first frame presented") {
      frame = true
      break
    }
  }
  assert.ok(frame && pid, "No first frame from the installed client")
  assert.equal(shell("pidof", name), pid)
  assert.ok(shell("dumpsys", "activity", "activities").includes(`${name}/.DesktopActivity`))
  const target = await capture("first")
  assert.equal(shell("pidof", name), pid, "Desktop exited after drawing the first frame")
  console.log(`Desktop first frame presented; inspect ${target}`)
} finally {
  clearTimeout(timer)
  proc.kill()
}
