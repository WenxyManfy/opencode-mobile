// Installs the signed preview and checks the launcher, Bun bootstrap and first Rune frame.
// Use an unlocked, disposable ARM64 emulator. Keeps application data across upgrades.
import assert from "node:assert/strict"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { emulator } from "./emulator"
import { apk, sha } from "./tools"

const { command, adb, shell, api, verifyInstalled, capture } = await emulator("app")
const name = "dev.ocmobile.app.preview"
const restore = Bun.argv.includes("--restore")
const splash = Bun.argv.includes("--splash")
const warm = Bun.argv.includes("--warm")
const slow = Bun.argv.includes("--slow-motion")
assert.ok(!slow || splash, "Use --slow-motion with --splash")
assert.ok(!warm || !(restore || splash), "Use --warm by itself")
assert.ok(!restore || !splash, "The foreground restoration test cannot capture a cold launch splash")
assert.equal(shell("getprop", "sys.boot_completed"), "1", "Wait for Android to boot")
if (!warm && !restore && !Bun.argv.includes("--installed")) {
  const result = adb("install", "--no-incremental", "-r", apk)
  assert.match(result, /Success/)
  console.log("PackageManager: installed the signed APK")
}
verifyInstalled()
// Match a real launcher tap, so Android can bring back the saved task after reclaiming the process.
function launch() {
  const result = shell(
    "cmd",
    "activity",
    "start-activity",
    ...(splash || warm ? ["-W"] : []),
    "-a",
    "android.intent.action.MAIN",
    "-c",
    "android.intent.category.LAUNCHER",
    "-f",
    "0x10200000",
    "-n",
    `${name}/.MainActivity`,
  )
  assert.match(result, /Starting: Intent/)
}
const previous = restore || warm ? shell("pidof", name) : ""
if (warm) {
  assert.match(previous, /^\d+$/)
  const marker = crypto.randomUUID()
  const foreground = () =>
    /ResumedActivity.*dev\.ocmobile\.app\.preview\/\.DesktopActivity/.test(
      shell("dumpsys", "activity", "activities"),
    )
  assert.ok(foreground())
  const before = await capture("before-warm")
  const initial = await sha(before.target)
  shell("log", "-p", "i", "-t", "OCMTest", marker)
  shell("cmd", "input", "keyevent", "KEYCODE_HOME")
  assert.ok(!foreground())
  launch()
  assert.ok(foreground())
  // ActivityManager can resume DesktopActivity before SurfaceView presents its buffer.
  // Keep the first matching frame or a settled capture for screens with changing content.
  let after = await capture("warm")
  for (let i = 0; i < 3 && (await sha(after.target)) !== initial; i++) after = await capture("warm")
  assert.equal(after.width, before.width)
  assert.equal(after.height, before.height)
  assert.ok(Bun.file(after.target).size > Bun.file(before.target).size / 4, "Empty warm return frame")
  const log = adb("logcat", "-d", "-v", "brief", "-s", "OCMTest:I", "OpenCode:I")
  assert.ok(log.includes(marker))
  assert.doesNotMatch(log.split(marker).at(-1)!, /Cold launch wordmark|Local service ready|Startup:/)
  assert.equal(shell("pidof", name), previous)
  console.log(
    `Warm return to Desktop with the same process and no new splash: ${before.target}, ${after.target}`,
  )
  process.exit(0)
}
if (restore) {
  assert.match(previous, /^\d+$/)
  const active = shell("dumpsys", "activity", "activities")
  assert.ok(
    active.split("\n").some((s) => /ResumedActivity.*dev\.ocmobile\.app\.preview\/\.DesktopActivity/.test(s)),
    "Bring the installed Desktop preview to the foreground first",
  )
  console.log(`Before process reclamation: ${(await capture("before-restore")).target}`)
} else {
  if (api >= 33) shell("cmd", "locale", "set-app-locales", name, "--locales", "ru-RU")
  shell("cmd", "activity", "force-stop", name)
}
const marker = crypto.randomUUID()
shell("log", "-p", "i", "-t", "OCMTest", marker)
if (restore) shell("cmd", "input", "keyevent", "KEYCODE_HOME")
else if (slow) {
  const scale = shell("settings", "get", "global", "animator_duration_scale")
  try {
    shell("settings", "put", "global", "animator_duration_scale", "10")
    launch()
    // The emulator's clock can run much slower than the host. Space the captures on the
    // device timeline so we sample the outline, fill and settled mark, even with a fast adb.
    const uptime = () => Number(shell("cat", "/proc/uptime").split(" ")[0])
    const start = uptime()
    const frames = new Set<string>()
    for (const [i, seconds] of [1.2, 4.5, 8.8, 13.4].entries()) {
      const delay = start + seconds - uptime()
      if (delay > 0) shell("sleep", delay.toFixed(2))
      const { target } = await capture(`launch-${i}`)
      frames.add(await sha(target))
      console.log(`Launch screenshot (+${(uptime() - start).toFixed(1)} s): ${target}`)
    }
    assert.ok(frames.size >= 2, "All slow-motion launch frames were identical")
  } finally {
    if (scale === "null") shell("settings", "delete", "global", "animator_duration_scale")
    else shell("settings", "put", "global", "animator_duration_scale", scale)
  }
} else {
  launch()
  if (splash) console.log(`Launch screenshot: ${(await capture("launch")).target}`)
}
const proc = Bun.spawn(
  [
    ...command,
    "logcat",
    "-b",
    "main,system,events,crash",
    "-v",
    "brief",
    "-s",
    "OCMTest:I",
    "OpenCode:I",
    "libc:F",
    "AndroidRuntime:E",
    "DEBUG:F",
    "ActivityManager:W",
    "wm_on_stop_called:I",
    "am_kill:I",
    "am_proc_died:I",
    "wm_restart_activity:I",
    "Rune:I",
  ],
  { stdout: "pipe", stderr: "inherit" },
)
const timer = setTimeout(() => proc.kill(), 25 * 60 * 1000)
try {
  let pid = ""
  let frame = false
  let started = false
  let stopped = ""
  let relaunched = false
  let resumed = false
  const wordmarks: string[] = []
  const assets: { pid: string; message: string }[] = []
  for await (const line of createInterface({
    input: Readable.from(proc.stdout),
  })) {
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
    if (tag === "OpenCode" && message === "Cold launch wordmark") wordmarks.push(processID)
    if (tag === "OpenCode" && ["Installed service asset", "Verified cached service"].includes(message))
      assets.push({ pid: processID, message })
    if (
      restore &&
      processID === previous &&
      tag === "wm_on_stop_called" &&
      message.includes(`${name}.DesktopActivity`)
    ) {
      stopped = message.match(/^\[(\d+),/)?.[1] ?? ""
      assert.ok(stopped)
      // Keep the task and its saved instance. Only kill the background preview on this emulator.
      shell("cmd", "activity", "kill", "--user", "current", name)
      continue
    }
    // API 34 can emit only am_kill for a process reclaimed by ActivityManager. If a device
    // reports both events, send the launcher intent once. The PID and task token are checked below.
    if (
      restore &&
      stopped &&
      !relaunched &&
      (tag === "am_kill" || tag === "am_proc_died") &&
      message.includes(`,${previous},${name},`)
    ) {
      relaunched = true
      console.log("Background process reclaimed; resuming the task from the launcher")
      launch()
      continue
    }
    if (
      restore &&
      stopped &&
      tag === "wm_restart_activity" &&
      message.includes(`,${stopped},`) &&
      message.includes(`${name}/.DesktopActivity`)
    ) {
      resumed = true
    }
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
  if (restore) {
    assert.ok(stopped, "Android did not stop the background DesktopActivity")
    assert.ok(relaunched, "ActivityManager did not reclaim the background application")
  }
  assert.ok(frame && pid, "No first frame from the installed client")
  assert.deepEqual(wordmarks, [pid], "Expected exactly one cold launch wordmark before the first frame")
  assert.deepEqual(
    assets.map((event) => event.pid),
    [pid],
    "Expected one service asset decision",
  )
  console.log(assets[0].message)
  if (restore) {
    assert.notEqual(pid, previous)
    assert.ok(resumed, "Android launched a new task instead of restoring DesktopActivity")
    console.log("Saved DesktopActivity restarted with a new service and process")
  }
  assert.equal(shell("pidof", name), pid)
  assert.ok(shell("dumpsys", "activity", "activities").includes(`${name}/.DesktopActivity`))
  const { target } = await capture(restore ? "restored" : "first")
  assert.equal(shell("pidof", name), pid, "Desktop exited after drawing the first frame")
  console.log(`Desktop first frame presented; inspect ${target}`)
} finally {
  clearTimeout(timer)
  proc.kill()
}
