import assert from "node:assert/strict"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import versions from "../versions.json"
import { android, llvm } from "./native"
import { apk, dirs, run, sha, signer, staging, tools, work } from "./tools"
import { service } from "./bundle"
import pkg from "../package.json"

export function checkSources() {
  for (const [name, rev] of [
    ["opencode", versions.commit],
    ["rune", versions.rune],
  ]) {
    const folder = `upstream/${name}`
    assert.equal(run(["git", "-C", folder, "rev-parse", "HEAD"]), rev, `${folder} differs from versions.json`)
    assert.equal(
      run(["git", "-C", folder, "status", "--porcelain"]),
      "",
      `Uncommitted upstream changes in ${name}`,
    )
  }
  const toml = readFileSync("upstream/opencode/packages/desktop/Cargo.toml", "utf8")
  assert.ok(toml.includes(`rev = "${versions.rune}"`), "Rune pin and Desktop differ")
  assert.equal(pkg.dependencies["@opencode/server"], versions.opencode)
  assert.equal(pkg.devDependencies["@opencode/sdk"], versions.opencode)
  assert.equal(pkg.dependencies["@effect/platform-bun"], pkg.dependencies.effect)
  assert.equal(
    pkg.dependencies.effect,
    JSON.parse(readFileSync("upstream/opencode/package.json", "utf8")).workspaces.catalog.effect,
  )
  assert.equal(Bun.version, versions.bun)
  for (const pkg of ["core", "server", "sdk"]) {
    for (const dir of ["node_modules/@opencode", "upstream/opencode/packages"]) {
      assert.equal(
        JSON.parse(readFileSync(`${dir}/${pkg}/package.json`, "utf8")).version,
        versions.opencode,
        `${dir}/${pkg}`,
      )
    }
  }
  console.log(`Sources verified: OpenCode ${versions.opencode}, Rune ${versions.rune.slice(0, 9)}`)
}

export async function verify(path: string, compareBundle = false) {
  const signing = run(["java", "-jar", signer, "verify", "--verbose", path])
  assert.match(signing, /Verified using v[23] scheme .*true/)
  run([join(tools, "zipalign"), "-c", "-P", "16", "4", path])
  const info = run([join(tools, "aapt"), "dump", "badging", path])
  const manifest = readFileSync("android/AndroidManifest.xml", "utf8")
  const versionCode = manifest.match(/android:versionCode="(\d+)"/)?.[1]
  assert.ok(versionCode)
  for (const flag of [
    "name='dev.ocmobile.app.preview'",
    `versionCode='${versionCode}'`,
    `versionName='${pkg.version}-preview'`,
    "application-label:'OpenCode'",
    "launchable-activity: name='dev.ocmobile.app.preview.MainActivity'",
    `sdkVersion:'${android.min}'`,
    `targetSdkVersion:'${android.target}'`,
    `native-code: '${android.abi}'`,
  ]) {
    assert.ok(info.includes(flag), `Missing: ${flag}\n${info.slice(0, 650)}`)
  }
  const entries = run(["jar", "tf", path]).split(/\r?\n/)
  assert.ok(entries.includes("classes.dex") && entries.includes("assets/licenses/Bun.md"))
  for (const name of [
    "OpenCode.txt",
    "Desktop.txt",
    "Rune.txt",
    "Inter.txt",
    "OpenMono.txt",
    "CommitMono.txt",
    "ThirdParty.md",
    "Highlights.md",
    "Ghostty.txt",
    "Effect.txt",
  ])
    assert.ok(entries.includes(`assets/licenses/${name}`), `Missing license: ${name}`)
  assert.ok(!entries.some((x) => /\.(jks|keystore|env|pem)$/i.test(x)))
  const dir = join(work, "verify")
  rmSync(dir, { recursive: true, force: true })
  dirs(dir)
  const bin = `lib/${android.abi}/libbun.so`
  const app = `lib/${android.abi}/libopencode_mobile.so`
  const script = "assets/server.mjs"
  assert.ok(entries.includes(script) && !entries.includes("assets/runtime.mjs"))
  run(["jar", "xf", path, app, bin, "classes.dex", "assets/versions.json", script], dir)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "assets/versions.json"), "utf8")), versions)
  if (compareBundle) {
    assert.equal(await sha(join(dir, script)), await sha(service), "Unexpected server bundle")
    assert.equal(await sha(join(dir, app)), await sha(join(staging, app)), "Unexpected Desktop library")
  }
  const desktop = readFileSync(join(dir, app))
  for (const key of ["narrow-view-session", "narrow-tabs-trigger", "composer-dock", "OPENCODE_SERVER_URL"])
    assert.ok(desktop.includes(key), `Missing Desktop control or service: ${key}`)
  const server = readFileSync(join(dir, script), "utf8")
  assert.ok(server.includes("OCM_READY "))
  assert.ok(!/[a-zA-Z]:\\\\[^"\n]*\\\\node_modules\\\\/.test(server), "Server contains a Windows build path")
  assert.ok(!server.includes("local-test-key"), "Test provider found in packaged service")
  assert.equal(await sha(join(dir, bin)), android.bunSha256)
  const dex = readFileSync(join(dir, "classes.dex"))
  for (const cls of [
    "Ldev/ocmobile/app/preview/MainActivity;",
    "Ldev/ocmobile/app/preview/ActivityFactory;",
    "Ldev/ocmobile/app/preview/RestartActivity;",
    "Ldev/ocmobile/app/preview/DesktopActivity;",
    "server.mjs",
    "Ldev/rune/RuneView;",
    "Ldev/rune/RuneActivity;",
  ])
    assert.ok(dex.includes(cls), cls)
  for (const file of [bin, app]) {
    const elf = run([join(llvm, "llvm-readelf"), "-hlWd", join(dir, file)])
    assert.match(elf, /Machine:\s+AArch64/)
    for (const [, name] of elf.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)) {
      assert.match(
        name,
        /^lib(android|log|dl|m|c|z)\.so$/,
        `Unexpected Android dependency in ${file}: ${name}`,
      )
    }
    const segments = elf.split("\n").filter((l) => /^\s*LOAD\s/.test(l))
    assert.ok(
      segments.length && segments.every((l) => Number(l.trim().split(/\s+/).at(-1)) >= 16384),
      `ELF alignment: ${file}`,
    )
    if (file === bin) assert.match(elf, /\/system\/bin\/linker64/)
  }
  const exports = run([join(llvm, "llvm-nm"), "--dynamic", "--defined-only", join(dir, app)])
  assert.match(exports, /\bJNI_OnLoad\b/)
  console.log(
    "APK signature, alignment, manifest, DEX, Desktop controls, server, ABI, JNI and Bun digest verified",
  )
}

if (import.meta.main) {
  checkSources()
  await verify(apk)
  assert.equal(await sha(apk), readFileSync(`${apk}.sha256`, "utf8").split(" ")[0])
}
