// Disposable actual Android Git UI QA. No production APK, app data or existing task probe is mutated.
// Build-only: bun scripts/android-git-qa.ts build <signed-apk> <sha256> <candidate-commit>
// Device:    bun scripts/android-git-qa.ts run <signed-apk> <sha256> <candidate-commit> emulator-5582 5144
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { config } from "../tests/chat-client"
import { checkReleaseContents, signingCertificate } from "./check"
import { android, root, sdk } from "./native"
import { d8, dirs, ensure, platform, sha, signer, tools, work } from "./tools"

const preview = "dev.ocmobile.app.preview"
export const probePackage = "dev.ocmobile.gitcheck"
export const qaMessage = "Git QA confirmed staged only"
const activity = "dev.ocmobile.app.preview.DesktopActivity"
const remote = "tcp:48129"
const steps = ["session", "history", "preview", "before-confirm", "committed", "history-refreshed"] as const
const oid = (x: unknown) => typeof x === "string" && /^[a-f0-9]{40}$/.test(x)
const digest = (x: unknown) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)
type Evidence = Record<string, unknown>
export type Stage = { stage: string; evidence: Evidence }

function command(args: string[], cwd = root, timeout = 120_000) {
  const p = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", timeout, maxBuffer: 8 << 20 })
  if (!p.success) throw Error(basename(args[0]) + " exited " + p.exitCode + "\n" + p.stderr.toString().slice(-1500))
  return p.stdout.toString().trim()
}

export function gitProbeManifest(original: string) {
  function one(before: string, after: string) {
    assert.equal(original.split(before).length, 2, "Probe manifest anchor changed: " + before)
    original = original.replace(before, after)
  }
  assert.ok(!original.includes("<instrumentation") && !original.includes('android:testOnly="true"'))
  one('package="' + preview + '"', 'package="' + probePackage + '"')
  original = original.replaceAll('android:name=".', 'android:name="' + preview + '.')
    .replaceAll('android:authorities="' + preview + '.', 'android:authorities="' + probePackage + '.')
  one('android:label="OpenCode"', 'android:label="Git check"')
  one(' android:icon="@drawable/launcher"', "")
  one('android:usesCleartextTraffic="false"', 'android:usesCleartextTraffic="true"')
  one("<application ", '<instrumentation android:name="' + probePackage + '.GitCommitFlow" android:targetPackage="' + probePackage + '" />\n    <application android:testOnly="true" ')
  assert.ok(original.includes('android:name="' + preview + '.DesktopActivity" android:exported="false"'))
  assert.ok(original.includes('android:name="' + preview + '.MainActivity" android:exported="true"'))
  assert.ok(!original.includes('android:authorities="' + preview + '.'))
  return original
}

type Candidate = { apk: string; sha256: string; commit: string; checkout: string; key: string; manifest: string }
async function candidate(path: string, expected: string, commit: string): Promise<Candidate> {
  assert.ok(isAbsolute(path) && digest(expected) && oid(commit), "Use absolute signed APK, exact SHA256 and source commit")
  const apk = realpathSync(path)
  assert.equal(basename(apk), "OpenCode-" + android.abi + "-preview.apk")
  assert.equal(basename(dirname(apk)), "releases")
  const checkout = dirname(dirname(apk))
  assert.equal(command(["git", "rev-parse", "HEAD"], checkout), commit)
  assert.equal(command(["git", "status", "--porcelain"], checkout), "", "Candidate checkout must be clean")
  const common = realpathSync(command(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], checkout))
  const key = join(dirname(common), ".keys", "preview.jks")
  ensure([apk, apk + ".sha256", key, platform, d8, signer])
  assert.equal(await sha(apk), expected)
  assert.equal((await Bun.file(apk + ".sha256").text()).split(" ")[0], expected)
  const manifest = readFileSync(join(checkout, "android/AndroidManifest.xml"), "utf8")
  const pkg = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"))
  const code = manifest.match(/android:versionCode="(\d+)"/)?.[1]
  assert.ok(code && manifest.includes('android:versionName="' + pkg.version + '-preview"'))
  const aapt = join(tools, "aapt")
  const info = command([aapt, "dump", "badging", apk])
  for (const flag of ["name='" + preview + "'", "versionCode='" + code + "'", "versionName='" + pkg.version + "-preview'", "native-code: '" + android.abi + "'"])
    assert.ok(info.includes(flag), "Candidate APK metadata mismatch: " + flag)
  const entries = command(["jar", "tf", apk]).split(/\r?\n/)
  assert.ok(entries.every(file => !file.startsWith("/") && !file.includes("\\") && !file.split("/").includes("..")), "Unsafe APK entry")
  checkReleaseContents(command([aapt, "dump", "xmltree", apk, "AndroidManifest.xml"]), entries)
  command([join(tools, "zipalign"), "-c", "-P", "16", "4", apk])
  signingCertificate(apk)
  return { apk, sha256: expected, commit, checkout, key, manifest }
}

export async function buildGitProbe(target: Candidate, dir: string) {
  const source = join(root, "tests/android/GitCommitFlow.java")
  ensure([source, target.apk, target.key, platform, d8, signer])
  assert.equal(await sha(target.apk), target.sha256, "Signed preview changed")
  const certificate = signingCertificate(target.apk)
  const apk = resolve(dir, "probe.apk")
  assert.ok(!existsSync(apk))
  const temp = mkdtempSync(join(resolve(dir), "build-"))
  try {
    const call = (...args: string[]) => command(args, temp)
    await Bun.write(join(temp, "AndroidManifest.xml"), gitProbeManifest(target.manifest))
    dirs(join(temp, "classes"), join(temp, "dex"))
    call("javac", "--release", "17", "-encoding", "UTF-8", "-cp", platform, "-d", "classes", source)
    call("jar", "cf", "probe.jar", "-C", "classes", ".")
    call("java", "-Xmx1200m", "-cp", d8, "com.android.tools.r8.D8", "--release",
      "--min-api", String(android.min), "--lib", platform, "--output", "dex", "probe.jar")
    renameSync(join(temp, "dex/classes.dex"), join(temp, "classes2.dex"))
    call("jar", "xf", target.apk, "lib/", "assets/", "classes.dex")
    assert.equal(await sha(target.apk), target.sha256, "Signed preview changed during extraction")
    call(join(tools, "aapt2"), "link", "-o", "base.apk", "-I", platform, "--manifest", "AndroidManifest.xml")
    call("jar", "uf", "base.apk", "lib", "assets", "classes.dex", "classes2.dex")
    call(join(tools, "zipalign"), "-f", "-P", "16", "4", "base.apk", "aligned.apk")
    const signed = join(temp, "probe.apk")
    call("java", "-jar", signer, "sign", "--ks", target.key, "--ks-pass", "pass:android",
      "--v4-signing-enabled", "false", "--out", signed, "--in", "aligned.apk")
    assert.equal(signingCertificate(signed), certificate)
    const aapt = join(tools, "aapt")
    assert.ok(call(aapt, "dump", "badging", signed).includes("package: name='" + probePackage + "'"))
    const xml = call(aapt, "dump", "xmltree", signed, "AndroidManifest.xml")
    assert.ok(xml.includes("E: instrumentation") && xml.includes(probePackage + ".GitCommitFlow"))
    assert.match(xml, /android:testOnly\([^)]+\)=\(type 0x12\)0xffffffff/)
    assert.equal(await sha(target.apk), target.sha256)
    renameSync(signed, apk)
    return apk
  } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }) }
}

// Validate only actual observed, ordered, linked evidence. Missing or divergent stages never certify a pass.
export function acceptStage(observed: Stage[], input: unknown): Stage {
  assert.ok(observed.length < steps.length, "All Git QA stages already observed")
  assert.ok(input !== null && typeof input === "object" && !Array.isArray(input))
  const { stage, evidence } = input as Stage
  assert.equal(stage, steps[observed.length], "Unexpected or repeated Git QA stage")
  assert.ok(evidence !== null && typeof evidence === "object" && !Array.isArray(evidence))
  const before = observed.map(v => v.evidence)
  const fields: Record<string, string[]> = {
    session: ["id", "empty", "parent"],
    history: ["first", "second"],
    preview: ["tree", "index", "old", "staged"],
    "before-confirm": ["parent", "message"],
    committed: ["commit", "tree", "index"],
    "history-refreshed": ["commit", "session"],
  }
  assert.deepEqual(Object.keys(evidence).sort(), fields[stage].sort())
  switch (stage) {
    case "session":
      assert.ok(typeof evidence.id === "string" && /^ses_[A-Za-z0-9_-]{1,128}$/.test(evidence.id))
      assert.equal(evidence.empty, true); assert.ok(oid(evidence.parent)); break
    case "history":
      assert.ok(oid(evidence.first) && evidence.first !== evidence.second)
      assert.equal(evidence.second, before[0].parent); break
    case "preview":
      assert.ok(oid(evidence.tree) && digest(evidence.index) && oid(evidence.old) && oid(evidence.staged) && evidence.old !== evidence.staged); break
    case "before-confirm":
      assert.equal(evidence.parent, before[0].parent); assert.equal(evidence.message, qaMessage); break
    case "committed":
      assert.ok(oid(evidence.commit) && evidence.commit !== before[0].parent && evidence.commit !== before[1].first)
      assert.equal(evidence.tree, before[2].tree); assert.equal(evidence.index, before[2].index); break
    case "history-refreshed":
      assert.equal(evidence.commit, before[4].commit); assert.equal(evidence.session, before[0].id); break
    default: throw Error("Unknown Git QA stage")
  }
  return { stage, evidence }
}

type DeviceFacts = { serial: string; port: string; avd: string; qemu: boolean; api: string; abi: string; boot: string }
export function assertDeviceScope(facts: DeviceFacts) {
  assert.equal(facts.serial, "emulator-5582", "Use the dedicated Ocma34 emulator only")
  assert.equal(facts.port, "5144", "Use the isolated ADB server only")
  assert.equal(facts.avd, "Ocma34")
  assert.equal(facts.qemu, true, "Emulator only")
  assert.equal(facts.api, "34", "Only the dedicated API34 image")
  assert.equal(facts.abi, "arm64-v8a", "Require native ARM64, not translation")
  assert.equal(facts.boot, "1")
}

// A unique base.apk and exact digest prove the disposable installation still belongs
// to this run. Package-name-only matches never authorize force-stop or uninstall.
export function installedBase(packagePath: string) {
  const match = packagePath.match(/^package:(\/data\/app\/[\w.=/+~-]+\/base\.apk)$/)
  assert.ok(match && match[1].slice(1).split("/").every(part => part && part !== "." && part !== ".."),
    "Probe base APK ambiguous; preserve installation")
  return match[1]
}
export function assertInstalledHash(path: string, readback: string, expected: string) {
  const match = readback.match(/^([a-f0-9]{64})[ \t]+([^\r\n]+)$/)
  assert.ok(digest(expected) && match && match[1] === expected && match[2] === path,
    "Probe installation does not match signed artifact; preserve it")
}

function device(serial: string, port: string) {
  assert.equal(serial, "emulator-5582", "Use the dedicated Ocma34 emulator only")
  assert.equal(port, "5144", "Use the isolated ADB server only")
  const base = [process.env.OCM_ADB ?? join(sdk, "platform-tools/adb"), "-P", port, "-s", serial]
  const adb = (...args: string[]) => command([...base, ...args])
  const shell = (...args: string[]) => adb("shell", ...args)
  const scope = () => assertDeviceScope({
    serial, port, avd: adb("emu", "avd", "name").split(/\r?\n/)[0].trim(),
    qemu: ["ro.kernel.qemu", "ro.boot.qemu"].some(name => shell("getprop", name) === "1"),
    api: shell("getprop", "ro.build.version.sdk"), abi: shell("getprop", "ro.product.cpu.abi"),
    boot: shell("getprop", "sys.boot_completed"),
  })
  const owned = (expected: string) => {
    scope()
    const baseApk = installedBase(shell("cmd", "package", "path", probePackage))
    assertInstalledHash(baseApk, shell("sha256sum", baseApk), expected)
  }
  scope()
  assert.equal(shell("pm", "list", "packages", probePackage), "", "Probe already installed, do not overwrite")
  assert.ok(!adb("reverse", "--list").split(/\s+/).includes(remote), "Fixture port already forwarded")
  return { base, adb, shell, scope, owned }
}

async function capture(dev: ReturnType<typeof device>, dir: string, stage: string) {
  const foreground = () => dev.shell("dumpsys", "activity", "activities").split("\n")
    .some(s => s.includes("ResumedActivity") && s.includes(probePackage + "/" + activity))
  assert.ok(foreground(), "Probe Desktop not foreground")
  const screen = Bun.spawnSync([...dev.base, "exec-out", "screencap", "-p"], { timeout: 180_000, maxBuffer: 16 << 20 })
  assert.ok(screen.success && screen.stdout.length >= 8 && screen.stdout.readUInt32BE(0) === 0x89504e47, "Invalid probe screenshot")
  assert.ok(foreground(), "Probe lost foreground during capture; do not save image")
  const file = join(dir, stage + ".png")
  assert.ok(!existsSync(file))
  await Bun.write(file, screen.stdout)
  const meta = await Bun.file(file).image().metadata()
  assert.ok(meta.width && meta.height && meta.format === "png")
  return { file: basename(file), sha256: await sha(file), width: meta.width, height: meta.height }
}

async function runDevice(target: Candidate, dir: string, apk: string, serial: string, port: string) {
  const dev = device(serial, port)
  const probeHash = await sha(apk)
  const normalPath = dev.shell("pm", "path", preview)
  const nonce = randomBytes(16).toString("hex")
  const observed: Stage[] = []
  const frames: { file: string; sha256: string; width: number; height: number }[] = []
  let configs = 0, generation = 0, stageFailure = false, installedOwned = false, reverseAttempted = false
  const mock = JSON.parse(config).providers.xingchi
  mock.settings.baseURL = "http://127.0.0.1:48129/v1"
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/fixture/config" && req.method === "GET" && req.headers.get("X-OCM-Git-QA") === nonce) {
        configs++
        return Response.json({ model: "xingchi/test-chat", providers: { xingchi: mock } })
      }
      if (path === "/fixture/stage" && req.method === "POST" && req.headers.get("X-OCM-Git-QA") === nonce) {
        try {
          const raw = await req.text()
          assert.ok(raw.length < 4096)
          const next = acceptStage(observed, JSON.parse(raw))
          frames.push(await capture(dev, dir, next.stage))
          observed.push(next)
          return new Response("ok")
        } catch (error) {
          stageFailure = true
          console.log("Git QA evidence capture failed:", error instanceof Error ? error.message.slice(0, 300) : "invalid stage")
          return new Response("invalid QA evidence", { status: 409 })
        }
      }
      if (path === "/v1/models" && req.method === "GET" && req.headers.get("authorization") === "Bearer local-test-key")
        return Response.json({ object: "list", data: [{ id: "test-chat", object: "model" }] })
      if (path.startsWith("/v1/")) generation++
      return new Response("No provider generation in Git UI QA", { status: 404 })
    },
  })
  try {
    assert.match(dev.adb("install", "--no-incremental", "-t", apk), /Success/)
    dev.owned(probeHash)
    installedOwned = true
    dev.shell("cmd", "locale", "set-app-locales", probePackage, "--locales", "en-US")
    dev.shell("pm", "grant", probePackage, "android.permission.POST_NOTIFICATIONS")
    reverseAttempted = true
    dev.adb("reverse", "--no-rebind", remote, "tcp:" + provider.port)
    const proc = Bun.spawn([...dev.base, "shell", "am", "instrument", "-w",
      "-e", "fixture", "http://127.0.0.1:48129", "-e", "nonce", nonce, probePackage + "/.GitCommitFlow"],
      { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => proc.kill(), 25 * 60_000)
    try {
      const readLog = async (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader()
        const decoder = new TextDecoder()
        let text = "", bytes = 0, truncated = false
        try {
          while (true) {
            const item = await reader.read()
            if (item.done) break
            if (bytes + item.value.length > (2 << 20)) {
              truncated = true
              proc.kill()
              break
            }
            bytes += item.value.length
            text += decoder.decode(item.value, { stream: true })
          }
          text += decoder.decode()
          return { text, truncated }
        } finally { reader.releaseLock() }
      }
      const [out, err] = await Promise.all([readLog(proc.stdout), readLog(proc.stderr)])
      await Bun.write(join(dir, "instrumentation.log"), out.text + "\n" + err.text +
        (out.truncated || err.truncated ? "\nQA output exceeded the 2 MiB per-stream limit; run is not verified.\n" : ""))
      const exit = await proc.exited
      const stdout = out.text
      console.log(stdout.slice(-4000))
      assert.ok(!out.truncated && !err.truncated, "Instrumentation output exceeded limit")
      assert.equal(exit, 0)
      for (const marker of ["session=empty-exact-project", "history=two-matched", "preview=staged-only",
        "confirmation=accessibility-click", "commit=exact-tree", "index=unchanged", "working=unchanged",
        "historyRefresh=matched", "INSTRUMENTATION_CODE: -1"]) assert.ok(stdout.includes(marker), marker)
      assert.deepEqual(observed.map(s => s.stage), [...steps])
      assert.equal(generation, 0, "Empty QA session must not generate a provider request")
      assert.equal(configs, 1)
      assert.equal(stageFailure, false)
      // Write the success record only after the finally block verifies probe/reverse cleanup.
    } catch (error) {
      // Only capture the foreground test package, never the existing preview.
      try { await capture(dev, dir, "failure") } catch { /* the probe no longer owns foreground */ }
      throw error
    } finally {
      clearTimeout(timer)
      if (proc.exitCode === null) { proc.kill(); await proc.exited }
    }
  } finally {
    try {
      if (reverseAttempted) {
        dev.scope()
        const rows = dev.adb("reverse", "--list").split(/\r?\n/).map(line => line.trim().split(/\s+/))
        const ours = rows.filter(row => row.includes(remote))
        if (ours.length) {
          assert.equal(ours.length, 1)
          assert.ok(ours[0].includes("tcp:" + provider.port), "Do not remove a changed reverse mapping")
          dev.adb("reverse", "--remove", remote)
        }
        assert.ok(!dev.adb("reverse", "--list").split(/\s+/).includes(remote), "Fixture reverse still exists")
      }
    } finally {
      try {
        dev.scope()
        if (installedOwned) {
          dev.owned(probeHash)
          dev.shell("am", "force-stop", probePackage)
          dev.owned(probeHash)
          assert.match(dev.adb("uninstall", probePackage), /Success/)
        }
        assert.equal(dev.shell("pm", "list", "packages", probePackage), "",
          "Probe installation unverified or cleanup incomplete; preserve it")
        assert.equal(dev.shell("pm", "path", preview), normalPath, "Normal preview installation changed")
      } finally { await provider.stop(true) }
    }
  }
  await Bun.write(join(dir, "verified.json"), JSON.stringify({
    candidate: target.sha256, candidateCommit: target.commit, probe: probeHash,
    serial, adbPort: port, observed, frames, generation, configs, cleanup: true,
  }, null, 2))
}

if (import.meta.main) {
  const [mode, apk, expected, commit, serial, port, ...extra] = Bun.argv.slice(2)
  assert.ok((mode === "build" && !serial && !port || mode === "run" && serial === "emulator-5582" && port === "5144") &&
    extra.length === 0, "Specify build|run, absolute signed APK, SHA256, source commit, and for run: emulator-5582 5144")
  const target = await candidate(apk, expected, commit)
  dirs(work)
  const dir = mkdtempSync(join(work, "git-ui-qa-"))
  const probe = await buildGitProbe(target, dir)
  console.log("Disposable Git UI probe:", dir, "candidate", target.sha256, "probe", await sha(probe))
  if (mode === "run") await runDevice(target, dir, probe, serial, port)
}
