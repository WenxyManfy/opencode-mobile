import assert from "node:assert/strict"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import versions from "../versions.json"
import { android, llvm } from "./native"
import { apk, dirs, run, sha, signer, tools, work } from "./tools"
import { entry } from "./bundle"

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
  for (const flag of [
    "name='dev.ocmobile.app.preview'",
    "launchable-activity: name='dev.ocmobile.app.preview.MainActivity'",
    `sdkVersion:'${android.min}'`,
    `targetSdkVersion:'${android.target}'`,
    `native-code: '${android.abi}'`,
  ]) {
    assert.ok(info.includes(flag), `Missing: ${flag}\n${info.slice(0, 650)}`)
  }
  const entries = run(["jar", "tf", path]).split(/\r?\n/)
  assert.ok(entries.includes("classes.dex") && entries.includes("assets/licenses/Bun.md"))
  for (const name of ["Highlights.md", "vt100.txt", "vte.txt", "unicode-width.txt", "arrayvec.txt"])
    assert.ok(entries.includes(`assets/licenses/${name}`), `Missing license: ${name}`)
  assert.ok(!entries.some((x) => /\.(jks|keystore|env|pem)$/i.test(x)))
  const dir = join(work, "verify")
  rmSync(dir, { recursive: true, force: true })
  dirs(dir)
  const bin = `lib/${android.abi}/libbun.so`
  const app = `lib/${android.abi}/libopencode_mobile.so`
  run(["jar", "xf", path, app, bin, "classes.dex", "assets/versions.json"], dir)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "assets/versions.json"), "utf8")), versions)
  if (compareBundle)
    assert.ok(
      readFileSync(join(dir, app)).includes(readFileSync(entry)),
      "The app does not contain the current SDK bundle",
    )
  assert.equal(await sha(join(dir, bin)), android.bunSha256)
  const dex = readFileSync(join(dir, "classes.dex"))
  for (const cls of [
    "Ldev/ocmobile/app/preview/MainActivity;",
    "Ldev/rune/RuneView;",
    "Ldev/rune/RuneActivity;",
  ])
    assert.ok(dex.includes(cls), cls)
  for (const file of [bin, app]) {
    const elf = run([join(llvm, "llvm-readelf"), "-hlW", join(dir, file)])
    assert.match(elf, /Machine:\s+AArch64/)
    const segments = elf.split("\n").filter((l) => /^\s*LOAD\s/.test(l))
    assert.ok(
      segments.length && segments.every((l) => Number(l.trim().split(/\s+/).at(-1)) >= 16384),
      `ELF alignment: ${file}`,
    )
    if (file === bin) assert.match(elf, /\/system\/bin\/linker64/)
  }
  const exports = run([join(llvm, "llvm-nm"), "--dynamic", "--defined-only", join(dir, app)])
  assert.match(exports, /\bJNI_OnLoad\b/)
  console.log("APK signature, alignment, manifest, DEX, ABI, JNI and Bun digest verified")
}

if (import.meta.main) {
  checkSources()
  await verify(apk)
  assert.equal(await sha(apk), readFileSync(`${apk}.sha256`, "utf8").split(" ")[0])
}
