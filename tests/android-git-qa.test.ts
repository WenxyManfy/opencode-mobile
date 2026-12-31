import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { acceptStage, assertDeviceScope, assertInstalledHash, gitProbeManifest, installedBase, probePackage, qaMessage, type Stage } from "../scripts/android-git-qa"
import { root } from "../scripts/native"
import { platform, run, scratch } from "../scripts/tools"

test("disposable Git QA manifest isolates the probe without changing release sources or authorities", () => {
  const original = readFileSync(join(root, "android/AndroidManifest.xml"), "utf8")
  const transformed = gitProbeManifest(original)
  expect(probePackage).toBe("dev.ocmobile.gitcheck")
  expect(transformed).toContain('package="dev.ocmobile.gitcheck"')
  expect(transformed).toContain('android:name="dev.ocmobile.gitcheck.GitCommitFlow" android:targetPackage="dev.ocmobile.gitcheck"')
  expect(transformed).toContain('android:testOnly="true"')
  expect(transformed).toContain('android:usesCleartextTraffic="true"')
  expect(transformed).toContain('android:name="dev.ocmobile.app.preview.DesktopActivity" android:exported="false"')
  expect(transformed).not.toContain('android:authorities="dev.ocmobile.app.preview.')
  expect(transformed.match(/android:authorities="dev\.ocmobile\.gitcheck\./g)?.length)
    .toBe(original.match(/android:authorities="dev\.ocmobile\.app\.preview\./g)?.length)
  expect(transformed.match(/<uses-permission[^>]+>/g)).toEqual(original.match(/<uses-permission[^>]+>/g))
  expect(() => gitProbeManifest(transformed)).toThrow()
  expect(() => gitProbeManifest(original.replace('android:usesCleartextTraffic="false"', ""))).toThrow()
  expect(readFileSync(join(root, "android/AndroidManifest.xml"), "utf8")).toBe(original)
})

test("Git QA evidence requires ordered actual observations and matching parent, staged tree, index, session and refreshed commit", () => {
  const oid = (c: string) => c.repeat(40)
  const index = "6".repeat(64)
  const expected: Stage[] = [
    { stage: "session", evidence: { id: "ses_fixture", empty: true, parent: oid("2") } },
    { stage: "history", evidence: { first: oid("1"), second: oid("2") } },
    { stage: "preview", evidence: { tree: oid("3"), index, old: oid("4"), staged: oid("5") } },
    { stage: "before-confirm", evidence: { parent: oid("2"), message: qaMessage } },
    { stage: "committed", evidence: { commit: oid("7"), tree: oid("3"), index } },
    { stage: "history-refreshed", evidence: { commit: oid("7"), session: "ses_fixture" } },
  ]
  const observed: Stage[] = []
  for (const stage of expected) observed.push(acceptStage(observed, stage))
  expect(observed).toEqual(expected)
  expect(() => acceptStage([], expected[1])).toThrow()
  expect(() => acceptStage(observed, expected[5])).toThrow()
  expect(() => acceptStage([], { ...expected[0], evidence: { ...expected[0].evidence, empty: false } })).toThrow()
  expect(() => acceptStage(expected.slice(0, 3), { ...expected[3], evidence: { parent: oid("8"), message: qaMessage } })).toThrow()
  expect(() => acceptStage(expected.slice(0, 4), { ...expected[4], evidence: { ...expected[4].evidence, tree: oid("8") } })).toThrow()
  expect(() => acceptStage(expected.slice(0, 4), { ...expected[4], evidence: { ...expected[4].evidence, index: "9".repeat(64) } })).toThrow()
  expect(() => acceptStage(expected.slice(0, 5), { ...expected[5], evidence: { ...expected[5].evidence, session: "ses_other" } })).toThrow()
})

test("disposable cleanup requires exact dedicated native ARM64 API34 device and unique installed probe digest", () => {
  const valid = { serial: "emulator-5582", port: "5144", avd: "Ocma34", qemu: true, api: "34", abi: "arm64-v8a", boot: "1" }
  expect(() => assertDeviceScope(valid)).not.toThrow()
  for (const change of [{ serial: "emulator-5560" }, { port: "5037" }, { avd: "ValeraFull34" },
    { qemu: false }, { api: "35" }, { abi: "x86_64" }, { boot: "0" }])
    expect(() => assertDeviceScope({ ...valid, ...change })).toThrow()
  const path = "/data/app/~~Fixture/dev.ocmobile.gitcheck-AbC==/base.apk"
  const hash = "1".repeat(64)
  expect(installedBase("package:" + path)).toBe(path)
  for (const wrong of ["", "package:/data/local/tmp/probe.apk", "package:/data/app/../x/base.apk",
    "package:" + path + "\npackage:/data/app/another/split.apk", "package:/data/app//x/base.apk"])
    expect(() => installedBase(wrong)).toThrow()
  expect(() => assertInstalledHash(path, hash + "  " + path, hash)).not.toThrow()
  expect(() => assertInstalledHash(path, "2".repeat(64) + "  " + path, hash)).toThrow()
  expect(() => assertInstalledHash(path, hash + "  /data/app/replaced/base.apk", hash)).toThrow()
  expect(() => assertInstalledHash(path, hash + "  " + path + "\nextra", hash)).toThrow()
  const runner = readFileSync(join(root, "scripts/android-git-qa.ts"), "utf8")
  const install = runner.indexOf('assert.match(dev.adb("install"')
  const owned = runner.indexOf("dev.owned(probeHash)", install)
  expect(owned).toBeGreaterThan(install)
  expect(runner.indexOf("installedOwned = true", install)).toBeGreaterThan(owned)
  expect(runner).toContain('if (installedOwned) {\n          dev.owned(probeHash)\n          dev.shell("am", "force-stop", probePackage)\n          dev.owned(probeHash)\n          assert.match(dev.adb("uninstall", probePackage), /Success/)')
})

test("actual Android fixture compiles and permits only two shell seed commits before explicit accessible third commit", () => {
  const fixture = join(root, "tests/android/GitCommitFlow.java")
  const source = readFileSync(fixture, "utf8")
  expect(source.match(/git\("commit", "-m",/g)).toHaveLength(2)
  expect(source).toContain('git("commit", "-m", FIRST)')
  expect(source).toContain('git("commit", "-m", SECOND)')
  expect(source).toContain('var actual = matching("Create local commit", AccessibilityNodeInfo.ACTION_CLICK, false)')
  expect(source).toContain('actual.performAction(AccessibilityNodeInfo.ACTION_CLICK)')
  const mark = source.indexOf('mark("before-confirm"')
  const recheck = source.indexOf("assertBefore();", mark)
  expect(recheck).toBeGreaterThan(mark)
  expect(source.indexOf("actual.performAction(AccessibilityNodeInfo.ACTION_CLICK)", recheck)).toBeGreaterThan(recheck)
  expect(source).not.toMatch(/input tap|sendStringSync|\/prompt"|git\("push"|git\("add", "--", "\."/)
  expect(source).toContain('git("rev-parse", "HEAD^{tree}").equals(expectedTree)')
  expect(source).toContain('hash(index).equals(indexHash)')
  expect(source).toContain('assertBefore(); // Setting text must never itself commit.')
  expect(source).toContain("ACTION_SET_TEXT")
  expect(source).toContain("ACTION_CLICK")
  expect(source).toContain('getJSONArray("data").length() == 0')
  const dir = mkdtempSync(join(scratch, "ocm-git-ui-java-"))
  try {
    run(["javac", "--release", "17", "-encoding", "UTF-8", "-cp", platform, "-d", dir, fixture])
    expect(existsSync(join(dir, "dev/ocmobile/gitcheck/GitCommitFlow.class"))).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
