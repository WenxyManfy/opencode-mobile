// Self-instrument a disposable copy, never the installed preview or its data.
import assert from "node:assert/strict"
import { mkdtempSync, renameSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import pkg from "../package.json"
import { checkReleaseContents, signingCertificate } from "./check"
import { android, root } from "./native"
import { sharedCheckout } from "./previous-apks"
import { apk, d8, dirs, ensure, platform, run, sha, signer, tools, work } from "./tools"

const preview = "dev.ocmobile.app.preview"
const probe = "dev.ocmobile.taskcheck"

export async function buildTaskProbe(dir: string) {
  const { key } = sharedCheckout()
  const source = join(root, "tests/android/TaskFlow.java")
  const aapt = join(tools, "aapt")
  ensure([apk, `${apk}.sha256`, key, source, platform, d8, signer])
  const digest = await sha(apk)
  assert.equal(
    digest,
    (await Bun.file(`${apk}.sha256`).text()).split(" ")[0],
    "Preview APK checksum mismatch",
  )
  const certificate = signingCertificate(apk)
  const info = run([aapt, "dump", "badging", apk])
  assert.ok(info.includes(`package: name='${preview}'`))
  assert.ok(info.includes(`versionName='${pkg.version}-preview'`))
  checkReleaseContents(
    run([aapt, "dump", "xmltree", apk, "AndroidManifest.xml"]),
    run(["jar", "tf", apk]).split(/\r?\n/),
  )

  const target = resolve(dir, "test.apk")
  dirs(dir)
  const temp = mkdtempSync(join(resolve(dir), "build-"))
  try {
    const call = (...args: string[]) => run(args, temp)
    const instrumentation = `<instrumentation android:name="${probe}.TaskFlow" android:targetPackage="${probe}" />`
    const manifest = (await Bun.file(join(root, "android/AndroidManifest.xml")).text())
      .replace(`package="${preview}"`, `package="${probe}"`)
      .replaceAll('android:name=".', `android:name="${preview}.`)
      .replaceAll(`android:authorities="${preview}.`, `android:authorities="${probe}.`)
      .replace('android:label="OpenCode"', 'android:label="Task check"')
      .replace(' android:icon="@drawable/launcher"', "")
      .replace('android:usesCleartextTraffic="false"', 'android:usesCleartextTraffic="true"')
      .replace("<application ", `${instrumentation}\n    <application android:testOnly="true" `)
    assert.ok(manifest.includes(`package="${probe}"`))
    assert.ok(manifest.includes(`android:name="${preview}.AgentService"`))
    assert.ok(manifest.includes('android:testOnly="true"'))
    assert.ok(manifest.includes('android:usesCleartextTraffic="true"'))
    await Bun.write(join(temp, "AndroidManifest.xml"), manifest)

    dirs(join(temp, "classes"), join(temp, "dex"))
    call("javac", "--release", "17", "-encoding", "UTF-8", "-cp", platform, "-d", "classes", source)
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
      "--output",
      "dex",
      "test.jar",
    )
    renameSync(join(temp, "dex/classes.dex"), join(temp, "classes2.dex"))
    call("jar", "xf", apk, "lib/", "assets/", "classes.dex")
    assert.equal(await sha(apk), digest, "Preview APK changed during extraction")
    call(join(tools, "aapt2"), "link", "-o", "base.apk", "-I", platform, "--manifest", "AndroidManifest.xml")
    call("jar", "uf", "base.apk", "lib", "assets", "classes.dex", "classes2.dex")
    call(join(tools, "zipalign"), "-f", "-P", "16", "4", "base.apk", "aligned.apk")
    const signed = join(temp, "test.apk")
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
      signed,
      "--in",
      "aligned.apk",
    )
    assert.equal(signingCertificate(signed), certificate, "Task probe certificate mismatch")
    assert.ok(call(aapt, "dump", "badging", signed).includes(`package: name='${probe}'`))
    renameSync(signed, target)
    return target
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const dir = join(work, "task-test")
  for (const name of ["classes", "dex"]) rmSync(join(dir, name), { recursive: true, force: true })
  console.log(await buildTaskProbe(dir))
}
