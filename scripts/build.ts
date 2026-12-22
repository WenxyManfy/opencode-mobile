import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { android, llvm, native, output, root } from "./native"
import { bundle } from "./bundle"
import { dex } from "./dex"
import { apk, dirs, ensure, platform, run, sha, signer, staging, tools, work } from "./tools"
import { checkSources, verify } from "./check"
import versions from "../versions.json"

const key = join(
  dirname(run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])),
  ".keys",
  "preview.jks",
)
const libs = join(staging, "lib", android.abi)
const notices = join(staging, "assets", "licenses")
const base = join(work, "base.apk")
const aligned = join(work, "aligned.apk")
const candidate = join(work, "candidate.apk")
const resources = join(work, "res.zip")

async function getVerified(path: string, url: string, digest: string) {
  if (!existsSync(path)) {
    const res = await fetch(url)
    if (!res.ok) throw Error(`${url} returned ${res.status}`)
    await Bun.write(path, res)
  }
  if ((await sha(path)) !== digest) throw Error(`Checksum mismatch: ${path}`)
}

async function runtime() {
  const local = process.env.OCM_BUN_ANDROID ?? "D:/tools/bun-android/aarch64/bun"
  const name = "bun-linux-aarch64-android"
  const zip = join(work, `${name}.zip`)
  const binary = existsSync(local) ? local : join(work, name, "bun")
  if (!existsSync(binary)) {
    await getVerified(
      zip,
      `https://github.com/oven-sh/bun/releases/download/bun-v${versions.bun}/${name}.zip`,
      android.bunZipSha256,
    )
    run(["jar", "xf", zip, `${name}/bun`], work)
  }
  if ((await sha(binary)) !== android.bunSha256) throw Error("Unexpected Android Bun; check OCM_BUN_ANDROID")
  // PackageManager installs ELF executables from lib/<abi>/lib*.so to nativeLibraryDir.
  copyFileSync(binary, join(libs, "libbun.so"))
  const license = join(work, "bun-LICENSE.md")
  await getVerified(
    license,
    `https://raw.githubusercontent.com/oven-sh/bun/bun-v${versions.bun}/LICENSE.md`,
    versions.bunLicenseSha256,
  )
  const files = {
    "Bun.md": license,
    "Rune.txt": "upstream/rune/LICENSE",
    "OpenCode.txt": "upstream/opencode/LICENSE",
    "Desktop.txt": "upstream/opencode/packages/desktop/LICENSE",
    "Inter.txt": "upstream/rune/themes/opencode/assets/fonts/Inter-LICENSE.txt",
    "IBM-Plex-Mono.txt": "upstream/rune/themes/opencode/assets/fonts/IBMPlexMono-LICENSE.txt",
    "Highlights.md": "upstream/rune/crates/rune-highlights/vendor/LICENSE.md",
  }
  for (const [name, file] of Object.entries(files)) copyFileSync(file, join(notices, name))
}

function terminalLicenses() {
  const packages: { name: string; manifest_path: string }[] = JSON.parse(
    run([
      "cargo",
      `+${versions.rust}`,
      "metadata",
      "--format-version=1",
      "--locked",
      "--offline",
      "--filter-platform",
      "aarch64-linux-android",
    ]),
  ).packages
  for (const name of ["vt100", "vte", "unicode-width", "arrayvec"]) {
    const pkg = packages.find((p) => p.name === name)
    if (!pkg) throw Error(`Missing Rust dependency: ${name}`)
    copyFileSync(
      join(dirname(pkg.manifest_path), name === "vt100" ? "LICENSE" : "LICENSE-MIT"),
      join(notices, `${name}.txt`),
    )
  }
}

function pack() {
  const aapt = join(tools, "aapt2")
  run([aapt, "compile", "--dir", "android/res", "-o", resources])
  run([aapt, "link", "-o", base, "-I", platform, "--manifest", "android/AndroidManifest.xml", resources])
  for (const file of readdirSync(join(work, "dex")))
    copyFileSync(join(work, "dex", file), join(staging, file))
  run([join(llvm, "llvm-strip"), "--strip-all", output, "-o", join(libs, "libopencode_mobile.so")])
  run(["jar", "uf", base, "-C", staging, "."])
  run([join(tools, "zipalign"), "-f", "-P", "16", "4", base, aligned])
  if (!existsSync(key))
    run([
      "keytool",
      "-genkeypair",
      "-keystore",
      key,
      "-alias",
      "androiddebugkey",
      "-storepass",
      "android",
      "-keypass",
      "android",
      "-keyalg",
      "RSA",
      "-keysize",
      "2048",
      "-validity",
      "10000",
      "-dname",
      "CN=Android Debug,O=Android,C=US",
    ])
  run([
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
    candidate,
    aligned,
  ])
}

checkSources()
ensure([platform, signer])
rmSync(staging, { recursive: true, force: true })
dirs(libs, notices, dirname(key), dirname(apk))
await Promise.all([bundle(), runtime()])
copyFileSync(join(root, "versions.json"), join(staging, "assets", "versions.json"))
native()
terminalLicenses()
dex()
pack()
await verify(candidate, true)
copyFileSync(candidate, apk)
await Bun.write(`${apk}.sha256`, `${await sha(apk)}  ${apk.split(/[\\/]/).at(-1)}\n`)
console.log(`Verified preview: ${apk} (${(Bun.file(apk).size / 1048576).toFixed(1)} MiB)`)
