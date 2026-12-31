// Separate software-rendered WebView component QA, not a production APK build.
// Build-only never signs or touches ADB. Run is explicitly restricted to the
// dedicated Ocma34 QA guest; the package has zero permissions and is self-instrumented.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { android, root, sdk } from "./native"
import { compiler, d8, dirs, ensure, platform, sha, signer, tools, work } from "./tools"
import { signingCertificate } from "./check"

const pkg = "dev.ocmobile.webpreviewcheck"
const activityClass = "dev.ocmobile.app.preview.WebPreviewActivity"
const runner = pkg + ".PreviewCheck"
const hostClass = pkg + ".PreviewHostActivity"
const activity = join(root, "android/kotlin/WebPreviewActivity.kt")
const fixture = join(root, "tests/android/webpreview")
const manifest = join(fixture, "AndroidManifest.xml")
const testSource = join(fixture, "PreviewCheck.kt")
const serial = "emulator-5582"
const port = "5144"
const required = ["settings", "render", "navigation", "paste", "blocked", "close", "back"]
const colourFrames = ["first", "second", "history-back", "history-forward", "reload", "paste", "blocked"]
const requiredFrames = [...colourFrames, "close-return", "back-return"]

type Capture = {
  label: string
  file: string
  sha256: string
  width: number
  height: number
  matches: number
  samples: number
}

function command(args: string[], cwd: string, timeout = 180_000) {
  const result = Bun.spawnSync(args, {
    cwd,
    env: { ...process.env, TEMP: cwd, TMP: cwd, OCM_TEST_TMP: cwd },
    stdout: "pipe",
    stderr: "pipe",
    maxBuffer: 8 << 20,
    timeout,
  })
  if (!result.success) throw Error(basename(args[0]) + " failed (" + result.exitCode + "): " + result.stderr.toString().slice(-1600))
  return result.stdout.toString().trim()
}

function checkedScratch() {
  dirs(work)
  const base = realpathSync(work)
  const dir = realpathSync(mkdtempSync(join(base, "webpreview-check-")))
  const rel = relative(base, dir)
  assert.ok(rel.startsWith("webpreview-check-") && !rel.includes("..") && !/[\\/]/.test(rel))
  return dir
}

function verifyManifest(path: string, dir: string) {
  const badging = command([join(tools, "aapt"), "dump", "badging", path], dir)
  assert.match(badging, /^package: name='dev\.ocmobile\.webpreviewcheck' versionCode='1'/m)
  assert.ok(badging.includes("sdkVersion:'" + android.min + "'"))
  assert.ok(badging.includes("targetSdkVersion:'" + android.target + "'"))
  assert.doesNotMatch(badging, /uses-permission:|launchable-activity:/)
  const xml = command([join(tools, "aapt"), "dump", "xmltree", path, "AndroidManifest.xml"], dir)
  assert.doesNotMatch(xml, /\bE: (?:uses-permission(?:-sdk-\d+)?|intent-filter|provider|service|receiver)\b/)
  assert.match(xml, /android:testOnly\([^)]+\)=\(type 0x12\)0xffffffff/)
  assert.doesNotMatch(xml, /android:debuggable\([^)]+\)=\(type 0x12\)0xffffffff/)
  assert.match(xml, /android:allowBackup\([^)]+\)=\(type 0x12\)0x0\b/)
  assert.match(xml, /android:usesCleartextTraffic\([^)]+\)=\(type 0x12\)0x0\b/)
  const instrument = xml.split(/\n\s*E: instrumentation /).slice(1)
  assert.equal(instrument.length, 1)
  assert.ok(instrument[0].includes('="' + runner + '"'))
  assert.match(instrument[0], /android:targetPackage\([^)]+\)="dev\.ocmobile\.webpreviewcheck"/)
  const activities = xml.split(/\n\s*E: activity /).slice(1)
  assert.equal(activities.length, 2)
  for (const name of [activityClass, hostClass]) {
    const entry = activities.find((part) => part.includes('="' + name + '"'))
    assert.ok(entry, name)
    assert.match(entry, /android:exported\([^)]+\)=\(type 0x12\)0x0\b/)
    assert.match(entry, /android:hardwareAccelerated\([^)]+\)=\(type 0x12\)0x0\b/)
    assert.doesNotMatch(entry, /android:process\(/)
  }
  const entries = command(["jar", "tf", path], dir).split(/\r?\n/).filter(Boolean)
  assert.ok(entries.includes("AndroidManifest.xml") && entries.includes("classes.dex"))
  assert.doesNotMatch(entries.join("\n"), /(?:^|\n)(?:assets\/|lib\/)|(?:server\.mjs|\.jks|\.keystore)$/m)
  for (const name of entries) {
    assert.match(name, /^(?:AndroidManifest\.xml|resources\.arsc|classes(?:\d+)?\.dex|META-INF\/(?:[A-Za-z0-9_.-]+)?|META-INF\/versions\/\d+\/?)$/)
  }
}

async function buildProbe(dir: string) {
  const stdlib = join(compiler, "kotlin-stdlib.jar")
  ensure([activity, manifest, testSource, platform, stdlib, join(compiler, "kotlin-compiler.jar"), d8, join(tools, process.platform === "win32" ? "aapt2.exe" : "aapt2")])
  const activityDigest = await sha(activity)
  const fixtureDigest = await sha(testSource)
  const manifestDigest = await sha(manifest)
  dirs(join(dir, "dex"))
  const host = join(dir, "component.jar")
  command([
    "java", "-Djava.io.tmpdir=" + dir, "-Xmx768m", "-cp", join(compiler, "*"),
    "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
    "-no-stdlib", "-no-reflect", "-jvm-target", "17",
    "-classpath", [platform, stdlib].join(delimiter),
    activity, testSource, "-d", host,
  ], dir)
  command([
    "java", "-Djava.io.tmpdir=" + dir, "-Xmx768m", "-cp", d8,
    "com.android.tools.r8.D8", "--release", "--min-api", String(android.min),
    "--lib", platform, "--output", join(dir, "dex"), host, stdlib,
  ], dir)
  const dex = readdirSync(join(dir, "dex")).filter((file) => /^classes(?:\d+)?\.dex$/.test(file))
    .map((file) => readFileSync(join(dir, "dex", file)))
  const hasClass = (name: string) => dex.some((data) => data.includes("L" + name.replaceAll(".", "/") + ";"))
  for (const name of [activityClass, runner, hostClass]) assert.ok(hasClass(name), name)
  for (const name of ["dev.ocmobile.app.preview.MainActivity", "dev.ocmobile.app.preview.AgentService", "dev.rune.RuneView"])
    assert.ok(!hasClass(name), "Production app code must not be in the component probe: " + name)
  command([join(tools, "aapt2"), "link", "-o", "unsigned.apk", "-I", platform, "--manifest", manifest], dir)
  command(["jar", "uf", "unsigned.apk", "-C", "dex", "."], dir)
  command([join(tools, "zipalign"), "-f", "-P", "16", "4", "unsigned.apk", "aligned.apk"], dir)
  const path = join(dir, "aligned.apk")
  verifyManifest(path, dir)
  assert.equal(await sha(activity), activityDigest, "Production Activity changed during component compilation")
  assert.equal(await sha(testSource), fixtureDigest)
  assert.equal(await sha(manifest), manifestDigest)
  const info = {
    package: pkg, activityClass, activitySHA256: activityDigest, fixtureSHA256: fixtureDigest,
    manifestSHA256: manifestDigest, alignedUnsignedSHA256: await sha(path), softwareOnly: true,
    permissions: [], productionActivitySourceCompiledDirectly: true,
    note: "Component only, same disposable process for instrumentation, not production hardware/DEX or device proof.",
  }
  await Bun.write(join(dir, "build.json"), JSON.stringify(info, null, 2))
  console.log("Unsigned software-only component APK: " + path + " SHA256 " + info.alignedUnsignedSHA256)
  return { path, info }
}

// Resolve the existing signing key from the verified signed reference APK's Git
// common directory (as in android-git-qa). A source rehearsal clone itself may
// not own a key. No arbitrary key override, key copy, or key generation.
async function referenceSigningInputs(dir: string) {
  const path = process.env.OCM_WEBPREVIEW_REFERENCE_APK ?? ""
  const expected = process.env.OCM_WEBPREVIEW_REFERENCE_SHA256 ?? ""
  const commit = process.env.OCM_WEBPREVIEW_REFERENCE_COMMIT ?? ""
  assert.ok(isAbsolute(path) && /^[a-f0-9]{64}$/.test(expected) && /^[a-f0-9]{40}$/.test(commit),
    "Run requires a signed reference APK, exact SHA256 and commit")
  const apk = realpathSync(path)
  assert.equal(basename(apk), "OpenCode-" + android.abi + "-preview.apk")
  assert.equal(basename(dirname(apk)), "releases")
  const checkout = dirname(dirname(apk))
  assert.equal(command(["git", "-C", checkout, "rev-parse", "HEAD"], dir), commit)
  assert.equal(command(["git", "-C", checkout, "status", "--porcelain"], dir), "", "Reference checkout must be clean")
  const common = realpathSync(command(["git", "-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"], dir))
  const key = join(dirname(common), ".keys", "preview.jks")
  ensure([apk, apk + ".sha256", key, signer])
  assert.equal(await sha(apk), expected)
  assert.equal((await Bun.file(apk + ".sha256").text()).split(/\s+/)[0], expected)
  const badging = command([join(tools, "aapt"), "dump", "badging", apk], dir)
  assert.match(badging, /^package: name='dev\.ocmobile\.app\.preview' versionCode='\d+'/m)
  const certificate = signingCertificate(apk)
  return { key, expected, commit, certificate }
}

function device(dir: string, expectedNormalSHA256: string) {
  const args = [process.env.OCM_ADB ?? join(sdk, "platform-tools/adb"), "-P", port, "-s", serial]
  const adb = (...rest: string[]) => command([...args, ...rest], dir, 240_000)
  const shell = (...rest: string[]) => adb("shell", ...rest)
  const scope = () => {
    assert.equal(adb("emu", "avd", "name").split(/\r?\n/)[0].trim(), "Ocma34", "Only the dedicated Ocma34 is allowed")
    assert.equal(adb("get-state"), "device")
    assert.ok(["ro.kernel.qemu", "ro.boot.qemu"].some((prop) => shell("getprop", prop) === "1"))
    assert.equal(shell("getprop", "ro.build.version.sdk"), "34")
    assert.ok(shell("getprop", "ro.product.cpu.abilist").split(",").includes(android.abi))
    assert.equal(shell("getprop", "sys.boot_completed"), "1")
  }
  function installedDigest() {
    const installed = shell("pm", "list", "packages", pkg)
    if (!installed) return null
    assert.equal(installed, "package:" + pkg, "Ambiguous installed test package")
    const match = /^package:(\/data\/app\/[\w.=/+~-]+\/base\.apk)$/.exec(shell("pm", "path", pkg))
    assert.ok(match, "Unexpected test APK path")
    const digest = shell("sha256sum", match[1]).split(/\s+/)[0]
    assert.match(digest, /^[a-f0-9]{64}$/)
    return digest
  }
  scope()
  assert.equal(installedDigest(), null, "Disposable package already installed; do not overwrite")
  const normalPath = /^package:(\/data\/app\/[\w.=/+~-]+\/base\.apk)$/.exec(shell("pm", "path", "dev.ocmobile.app.preview"))
  assert.ok(normalPath, "Unexpected normal preview APK path")
  const normalSHA256 = shell("sha256sum", normalPath[1]).split(/\s+/)[0]
  assert.equal(normalSHA256, expectedNormalSHA256, "Installed normal preview APK must match the signed reference")
  const webview = shell("dumpsys", "webviewupdate")
  const current = webview.split(/\r?\n/).find((line) => /Current WebView package \(name, version\)/.test(line))?.trim()
  const provider = /Current WebView package \(name, version\): \(com\.android\.webview, ([^)\s]+)\)/.exec(current ?? "")?.[1]
  writeFileSync(join(dir, "device-preflight.json"), JSON.stringify({
    avd: "Ocma34", serial, port, api: 34, abi: android.abi, normalSHA256,
    provider: current ?? "unknown", providerValid: !!provider &&
      /Any WebView package installed: true/.test(webview) &&
      /Valid package com\.android\.webview.*installed\/enabled/.test(webview),
  }, null, 2))
  assert.ok(provider && /Any WebView package installed: true/.test(webview) &&
    /Valid package com\.android\.webview.*installed\/enabled/.test(webview),
  "Ocma34's installed WebView provider is unavailable; no provider install or device run")
  return { adb, shell, args, scope, installedDigest, provider }
}

// Consume instrumentation status data locally. Never print the PNG base64 or use a
// network server to obtain frames. A failure may still preserve genuine partial evidence.
async function parseResult(raw: string, dir: string) {
  const captures: Capture[] = []
  const labels = new Set<string>()
  const results: Record<string, string> = {}
  let fields: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const status = /^INSTRUMENTATION_STATUS: (previewLabel|previewPng|previewMatches|previewSamples)=(.*)$/.exec(line)
    if (status) {
      assert.ok(!(status[1] in fields), "Duplicate capture field")
      fields[status[1]] = status[2]
      continue
    }
    if (/^INSTRUMENTATION_STATUS_CODE:/.test(line)) {
      if (fields.previewLabel) {
        const label = fields.previewLabel
        assert.match(label, /^[a-z][a-z-]{0,40}$/)
        assert.ok(requiredFrames.includes(label) || label.startsWith("failure-"), "Unexpected capture label")
        assert.ok(!labels.has(label), "Duplicate capture label")
        labels.add(label)
        const coded = fields.previewPng
        assert.ok(coded && coded.length <= 350_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(coded))
        const data = Uint8Array.from(atob(coded), (c) => c.charCodeAt(0))
        assert.ok(data.length <= 256 * 1024 && data.length >= 8)
        assert.deepEqual(Array.from(data.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10])
        const file = label + ".png"
        const output = join(dir, file)
        assert.ok(!existsSync(output))
        await Bun.write(output, data)
        const { width, height, format } = await Bun.file(output).image().metadata()
        assert.ok(width && height && width <= 4096 && height <= 4096 && format === "png")
        const matches = Number(fields.previewMatches)
        const samples = Number(fields.previewSamples)
        assert.ok(Number.isInteger(matches) && Number.isInteger(samples) &&
          ((matches === -1 && samples === -1) || (samples > 0 && matches >= 0 && matches <= samples)))
        captures.push({ label, file, sha256: await sha(output), width, height, matches, samples })
      } else {
        assert.equal(Object.keys(fields).length, 0, "Incomplete capture status")
      }
      fields = {}
      continue
    }
    const result = /^INSTRUMENTATION_RESULT: (settings|render|navigation|paste|blocked|close|back|failureStage|failureType|failure)=(.*)$/.exec(line)
    if (result) {
      assert.ok(!(result[1] in results), "Duplicate runner result")
      results[result[1]] = result[2].slice(0, 240)
    }
  }
  assert.equal(Object.keys(fields).length, 0, "Truncated capture status")
  const completed = /(?:^|\n)INSTRUMENTATION_CODE: -1(?:\r?\n|$)/.test(raw)
  const allChecks = required.every((key) => results[key] === "verified") && !results.failureStage
  const frames = requiredFrames.every((key) => labels.has(key))
  const pixels = colourFrames.every((label) => {
    const frame = captures.find((item) => item.label === label)
    return !!frame && frame.samples > 0 && frame.matches >= Math.max(10, Math.floor(frame.samples / 30))
  })
  return { results, captures, completed, verified: completed && allChecks && frames && pixels &&
    !captures.some((frame) => frame.label.startsWith("failure-")) }
}

async function runProbe(dir: string) {
  const reference = await referenceSigningInputs(dir)
  const guest = device(dir, reference.expected)
  const { path, info } = await buildProbe(dir)
  const signed = join(dir, "webpreviewcheck.apk")
  // The same existing test APK signing path used by android-paths/storage/tasks.
  // Never create a key, change signing files, or sign a production artifact here.
  command([
    "java", "-Djava.io.tmpdir=" + dir, "-jar", signer, "sign",
    "--ks", reference.key, "--ks-pass", "pass:android", "--v4-signing-enabled", "false",
    "--out", signed, "--in", path,
  ], dir)
  const cert = signingCertificate(signed)
  assert.equal(cert, reference.certificate, "Test signer must equal the exact installed signed reference APK")
  verifyManifest(signed, dir)
  const digest = await sha(signed)
  const evidence: Record<string, unknown> = {
    ...info, signedProbeSHA256: digest, signingCertificateSHA256: cert, avd: "Ocma34",
    serial, port, providerVersion: guest.provider, referenceSHA256: reference.expected, referenceCommit: reference.commit, verified: false,
  }
  let attempted = false
  let failure: string | undefined
  try {
    guest.scope()
    assert.equal(guest.installedDigest(), null, "Test package appeared before install")
    attempted = true
    assert.match(guest.adb("install", "--no-incremental", "-t", signed), /Success/)
    assert.equal(guest.installedDigest(), digest, "Installed disposable APK differs from probe")
    const output = Bun.spawnSync([...guest.args, "shell", "am", "instrument", "-w", "-r", pkg + "/.PreviewCheck"], {
      cwd: dir, env: { ...process.env, TEMP: dir, TMP: dir, OCM_TEST_TMP: dir },
      stdout: "pipe", stderr: "pipe", maxBuffer: 10 << 20, timeout: 15 * 60_000,
    })
    // The full stdout contains actual PNG bytes; keep only decoded images and compact results.
    const result = await parseResult(output.stdout.toString(), dir)
    Object.assign(evidence, result, { instrumentationExit: output.exitCode })
    if (!output.success || !result.verified) failure = "Component visual/DOM/control checks did not all pass"
  } catch (error) {
    failure = error instanceof Error ? error.message.slice(0, 300) : "Component fixture failed"
  } finally {
    evidence.cleanup = "not-installed"
    if (attempted) {
      try {
        guest.scope()
        const actual = guest.installedDigest()
        if (actual === null) {
          evidence.cleanup = "absent"
        } else {
          assert.equal(actual, digest, "Refusing to uninstall unverified package")
          assert.match(guest.adb("uninstall", pkg), /Success/)
          assert.equal(guest.installedDigest(), null)
          evidence.cleanup = "verified-disposable-package-uninstalled"
        }
      } catch {
        evidence.cleanup = "blocked: package or device identity unverified"
        failure ??= "Disposable package cleanup could not be verified"
      }
    }
    evidence.verified = evidence.verified === true && !failure &&
      evidence.cleanup === "verified-disposable-package-uninstalled"
    // Keep every real decoded frame discoverable even if a later status block
    // was truncated or a negative fixture failed before parseResult completed.
    evidence.actualPngFiles = await Promise.all(readdirSync(dir).filter((name) =>
      /^[a-z][a-z-]{0,40}\.png$/.test(name)).map(async (name) => ({
        file: name, sha256: await sha(join(dir, name)),
      })))
    if (failure) evidence.failure = failure
    await Bun.write(join(dir, "runtime.json"), JSON.stringify(evidence, null, 2))
  }
  console.log(JSON.stringify({ result: evidence.verified ? "PASS" : "UNVERIFIED", failure,
    provider: guest.provider, cleanup: evidence.cleanup, evidence: join(dir, "runtime.json") }))
  if (!evidence.verified) throw Error("Component fixture incomplete; inspect evidence. No production hardware/device claim.")
}

if (import.meta.main) {
  const args = Bun.argv.slice(2)
  const onlyBuild = args.length === 1 && args[0] === "--build-only"
  const run = args.length === 3 && args[0] === "--run" && args[1] === serial && args[2] === port
  assert.ok(onlyBuild || run, "Use --build-only (unsigned, no ADB) or --run emulator-5582 5144 only after approved dedicated-device handoff")
  const dir = checkedScratch()
  // Scope all temporary compiler/signer work to the F worktree scratch.
  process.env.TEMP = process.env.TMP = process.env.OCM_TEST_TMP = dir
  if (onlyBuild) await buildProbe(dir)
  else await runProbe(dir)
}
