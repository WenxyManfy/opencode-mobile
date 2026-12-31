import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { android, llvm, root, target } from "./native"
import { compile, output } from "./desktop"
import { bundle, service } from "./bundle"
import { dex } from "./dex"
import { ripgrep } from "./ripgrep"
import { buildPublicReader, publicReaderLibrary, publicReaderNotice } from "./public-reader"
import { androidGit } from "./git-android"
import { gitSources, verifyGitSources } from "./git-sources"
import { apk, dirs, ensure, platform, run, sha, signer, staging, tools, work } from "./tools"
import { checkSources, signingCertificate, verify } from "./check"
import {
  apkCodes,
  apkVersion,
  checkBuildVersion,
  checkSigning,
  lockReleases,
  previousApks,
  sharedCheckout,
  shouldCreateKey,
} from "./previous-apks"
import versions from "../versions.json"

const { shared, key } = sharedCheckout()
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
  copyFileSync(await ripgrep(), join(libs, "librg.so"))
  const reader = buildPublicReader()
  copyFileSync(reader.binary, join(libs, publicReaderLibrary))
  for (const file of await androidGit()) {
    copyFileSync(file.path, join(file.name.endsWith(".so") ? libs : notices, file.name))
  }
  copyFileSync("android/git.json", join(staging, "assets/git.json"))
  const license = join(work, "bun-LICENSE.md")
  await getVerified(
    license,
    `https://raw.githubusercontent.com/oven-sh/bun/bun-v${versions.bun}/LICENSE.md`,
    versions.bunLicenseSha256,
  )
  const files = {
    "Bun.md": license,
    [publicReaderNotice]: reader.notice,
    "Rune.txt": "upstream/rune/LICENSE",
    "OpenCode.txt": "upstream/opencode/LICENSE",
    "Desktop.txt": "upstream/opencode/packages/desktop/LICENSE",
    "ThirdParty.md": "upstream/opencode/packages/desktop/THIRD_PARTY_NOTICES.md",
    "Inter.txt": "upstream/opencode/packages/desktop/apps/desktop/assets/fonts/Inter-LICENSE.txt",
    "OpenMono.txt": "upstream/opencode/packages/desktop/apps/desktop/assets/fonts/OpenMono-OFL.txt",
    "CommitMono.txt": "upstream/opencode/packages/desktop/apps/desktop/assets/fonts/CommitMono-LICENSE.txt",
    "Highlights.md": "upstream/rune/crates/rune-highlights/vendor/LICENSE.md",
    "Ghostty.txt": "android/licenses/Ghostty.txt",
    "ripgrep.txt": "android/licenses/ripgrep.txt",
    "Effect.txt": "node_modules/effect/LICENSE",
  }
  for (const [name, file] of Object.entries(files)) copyFileSync(file, join(notices, name))
}

function pack(createKey: boolean) {
  run([
    join(llvm, "clang.exe"),
    `--target=${target}${android.min}`,
    "-shared",
    "-fPIC",
    "-Os",
    "-Wall",
    "-Werror",
    "-Wl,-z,max-page-size=16384",
    "-Wl,-z,defs",
    "-Wl,-soname,libproject_documents.so",
    "-s",
    "android/project_documents.c",
    "-o",
    join(libs, "libproject_documents.so"),
  ])
  const aapt = join(tools, "aapt2")
  const res = join(work, "desktop-res")
  dirs(join(res, "drawable-nodpi"))
  copyFileSync(
    "upstream/opencode/packages/desktop/apps/desktop/assets/icon-prod/icon.png",
    join(res, "drawable-nodpi/launcher.png"),
  )
  run([aapt, "compile", "--dir", res, "-o", resources])
  run([aapt, "link", "-o", base, "-I", platform, "--manifest", "android/AndroidManifest.xml", resources])
  for (const file of readdirSync(join(work, "dex")))
    copyFileSync(join(work, "dex", file), join(staging, file))
  run([join(llvm, "llvm-strip"), "--strip-all", output, "-o", join(libs, "libopencode_mobile.so")])
  run(["jar", "uf", base, "-C", staging, "."])
  run([join(tools, "zipalign"), "-f", "-P", "16", "4", base, aligned])
  if (createKey && !existsSync(key)) generateKey()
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

// Parallel first builds must not generate two different keys in the shared checkout.
function generateKey() {
  const unlock = lockReleases(shared)
  try {
    if (!shouldCreateKey(existsSync(key), previousApks(shared, apk).references)) return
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
  } finally {
    unlock()
  }
}

checkSources()
ensure([platform, signer])
const { references, paths } = previousApks(shared, apk)
const createKey = shouldCreateKey(existsSync(key), references)
rmSync(staging, { recursive: true, force: true })
dirs(libs, notices, dirname(key), dirname(apk))
await Promise.all([bundle(), runtime()])
copyFileSync(service, join(staging, "assets/server.mjs"))
copyFileSync(join(root, "versions.json"), join(staging, "assets", "versions.json"))
compile(true)
dex()
pack(createKey)
const certificate = await verify(candidate, true)
const code = apkVersion(candidate).code
checkBuildVersion(code, apkCodes(paths), "build")
if (references.length) checkSigning(references, certificate, signingCertificate)
console.log(`Git source kit: ${await gitSources()}`)
await verifyGitSources(candidate, dirname(apk))
const unlock = lockReleases(shared)
try {
  const latest = previousApks(shared, apk)
  checkBuildVersion(code, apkCodes(latest.paths), "build")
  const added = latest.references.filter((path) => !references.includes(path))
  if (added.length) checkSigning(added, certificate, signingCertificate)
  copyFileSync(candidate, apk)
  await Bun.write(`${apk}.sha256`, `${await sha(apk)}  ${apk.split(/[\\/]/).at(-1)}\n`)
} finally {
  unlock()
}
console.log(`Verified preview: ${apk} (${(Bun.file(apk).size / 1048576).toFixed(1)} MiB)`)
