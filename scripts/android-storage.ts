// This APK contains only the instrumentation. It runs against the exact installed preview,
// in a disposable emulator, and is removed when the checks finish.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { signingCertificate } from "./check"
import { emulator } from "./emulator"
import { android, root } from "./native"
import { apk, d8, dirs, ensure, platform, run, signer, tools, work } from "./tools"

const testPackage = "dev.ocmobile.storagecheck"
const source = join(root, "tests/android")
const shared = dirname(run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]))
const key = join(shared, ".keys/preview.jks")
const host = join(work, "host.jar")
ensure([key, host, apk])

async function build(dir: string) {
  const target = join(dir, "storage.apk")
  const call = (...args: string[]) => run(args, dir)
  dirs(join(dir, "classes"), join(dir, "dex"), join(dir, "assets"))
  const js = await Bun.build({ entrypoints: [join(source, "provider.ts")], target: "bun" })
  assert.ok(js.success && js.outputs.length === 1)
  await Bun.write(join(dir, "assets/check.mjs"), js.outputs[0])
  const classpath = [platform, host].join(delimiter)
  call(
    "javac",
    "--release",
    "17",
    "-encoding",
    "UTF-8",
    "-cp",
    classpath,
    "-d",
    "classes",
    join(source, "StorageTest.java"),
  )
  call("jar", "cf", "test.jar", "-C", "classes", ".")
  call(
    "java",
    "-cp",
    d8,
    "com.android.tools.r8.D8",
    "--release",
    "--min-api",
    String(android.min),
    "--lib",
    platform,
    "--classpath",
    host,
    "--output",
    "dex",
    "test.jar",
  )
  call(
    join(tools, "aapt2"),
    "link",
    "-o",
    "unsigned.apk",
    "-I",
    platform,
    "--manifest",
    join(source, "AndroidManifest.xml"),
  )
  call("jar", "uf", "unsigned.apk", "assets", "-C", "dex", ".")
  call(
    "java",
    "-jar",
    signer,
    "sign",
    "--ks",
    key,
    "--ks-pass",
    "pass:android",
    "--v4-signing-enabled",
    "false",
    "--out",
    target,
    "--in",
    "unsigned.apk",
  )
  assert.equal(signingCertificate(target), signingCertificate(apk), "Instrumentation certificate mismatch")
  return target
}

const temp = mkdtempSync(join(work, "storage-"))
try {
  const test = await build(temp)
  const { adb, shell, verifyInstalled } = await emulator("app")
  verifyInstalled()
  assert.equal(shell("pm", "list", "packages", testPackage), "", "Test package already installed")
  assert.match(adb("install", "--no-incremental", "-t", test), /Success/)
  try {
    const report = shell("am", "instrument", "-w", `${testPackage}/.StorageTest`)
    console.log(report)
    for (const name of ["documents", "keystore", "git"]) assert.ok(report.includes(`${name}=verified`), name)
    const manifest = await Bun.file(join(root, "android/AndroidManifest.xml")).text()
    if (Number(manifest.match(/android:versionCode="(\d+)"/)?.[1]) >= 11) {
      assert.ok(report.includes("legacy=verified"))
      assert.ok(report.includes("copy=verified"))
    }
    assert.match(report, /INSTRUMENTATION_CODE: -1$/)
  } finally {
    assert.match(adb("uninstall", testPackage), /Success/)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
