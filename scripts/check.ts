import assert from "node:assert/strict"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import versions from "../versions.json"
import git from "../android/git.json"
import binaries from "../android/git-binaries.json"
import { verifyGitSources } from "./git-sources"
import { checkPrivateActivity, checkPublicReaderManifest, publicReaderLibrary, publicReaderNotice, publicReaderOpen } from "./public-reader"
import { projectZipMarker } from "./project-export-saf"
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

// Rune registers its methods at JNI_OnLoad. A missing or renamed Kotlin method fails the entire
// registration even if the Rust library linked successfully. Compare against the final DEX.
function verifyViewBindings(dex: string, lib: Buffer) {
  const source = "upstream/rune/crates/rune/src/platform/android"
  const expected = new Set<string>()
  for (const path of new Bun.Glob("**/*.rs").scanSync({ cwd: source })) {
    if (/tests?\.rs$|^media_jni[\\/]|^bridge\.rs$/.test(path)) continue
    const rust = readFileSync(join(source, path), "utf8")
    for (const [, name, signature] of rust.matchAll(/jni_method\(\s*c"(native\w+)",\s*c"([^"]+)"/g)) {
      assert.ok(lib.includes(`${name}\0`) && lib.includes(`${signature}\0`), `JNI entry missing: ${name}`)
      expected.add(name + signature)
    }
  }
  const dump = run([join(tools, "dexdump"), dex])
  const actual = new Set<string>()
  const methods =
    /\(in Ldev\/rune\/RuneView;\)\s+name\s+: '([^']+)'\s+type\s+: '([^']+)'\s+access\s+: [^\n]+\bNATIVE\b/g
  for (const [, name, signature] of dump.matchAll(methods)) actual.add(name + signature)
  assert.ok(expected.has("nativeInit(Ljava/lang/String;)V"))
  assert.deepEqual(actual, expected, "RuneView native method signatures differ from Rune's JNI table")
  console.log(`RuneView: verified ${actual.size} native methods in DEX against the JNI table`)
}

export function signingCertificate(path: string) {
  const signing = run(["java", "-jar", signer, "verify", "--verbose", "--print-certs", path])
  assert.match(signing, /Verified using v[23] scheme .*true/)
  const certificate = signing.match(/Signer #1 certificate SHA-256 digest: ([a-f0-9]{64})\b/)?.[1]
  assert.ok(certificate, "APK signing certificate missing")
  return certificate
}

// The emulator copy for client plugin tests adds its own instrumentation, DEX and model.
// Reject each part independently, even if an APK still has the normal application ID.
export function checkReleaseContents(xml: string, entries: string[]) {
  assert.doesNotMatch(xml, /\bE: instrumentation\b/, "Instrumentation in preview manifest")
  assert.doesNotMatch(xml, /android:(testOnly|debuggable)\([^)]+\)=\(type 0x12\)0xffffffff/)
  assert.deepEqual(
    entries.filter((file) => file.endsWith(".dex")),
    ["classes.dex"],
  )
  for (const file of entries) {
    assert.doesNotMatch(file, /\.(jks|keystore|env|pem)$/i)
    assert.doesNotMatch(file, /(?:^|\/)(?:model|opencode)\.jsonc?$/i, "Provider config found in preview")
  }
}

export async function verify(path: string, compareBundle = false, folder = "verify") {
  const certificate = signingCertificate(path)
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
  const xml = run([join(tools, "aapt"), "dump", "xmltree", path, "AndroidManifest.xml"])
  const provider = xml.split(/\n\s*E: provider /).find((part) => part.includes('=".ProjectDocuments"'))
  assert.ok(provider, "Missing project document provider")
  assert.match(provider, /android:permission\([^)]+\)="android.permission.MANAGE_DOCUMENTS"/)
  assert.match(provider, /android:authorities\([^)]+\)="dev.ocmobile.app.preview.projects"/)
  for (const attr of ["exported", "grantUriPermissions"])
    assert.match(provider, new RegExp(`android:${attr}\\([^)]+\\)=\\(type 0x12\\)0xffffffff`))
  assert.ok(provider.includes('="android.content.action.DOCUMENTS_PROVIDER"'))
  assert.ok(!xml.includes("android.permission.MANAGE_EXTERNAL_STORAGE"))
  const entries = run(["jar", "tf", path]).split(/\r?\n/)
  checkReleaseContents(xml, entries)
  checkPublicReaderManifest(xml)
  checkPrivateActivity(xml, ".ProjectZipExportActivity")
  assert.ok(entries.includes("assets/licenses/Bun.md"))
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
    "ripgrep.txt",
    "Effect.txt",
  ])
    assert.ok(entries.includes(`assets/licenses/${name}`), `Missing license: ${name}`)
  assert.match(folder, /^verify(?:(?:-app)?-emulator-\d+)?$/)
  const dir = join(work, folder)
  rmSync(dir, { recursive: true, force: true })
  dirs(dir)
  const bin = `lib/${android.abi}/libbun.so`
  const search = `lib/${android.abi}/librg.so`
  const app = `lib/${android.abi}/libopencode_mobile.so`
  const documents = `lib/${android.abi}/libproject_documents.so`
  const reader = `lib/${android.abi}/${publicReaderLibrary}`
  const readerNotice = `assets/licenses/${publicReaderNotice}`
  for (const file of [reader, readerNotice]) assert.equal(entries.filter((entry) => entry === file).length, 1, file)
  const script = "assets/server.mjs"
  const commands =
    Number(versionCode) >= 10
      ? Object.entries(binaries).map(([name, expected]) => ({
          path: name.endsWith(".so") ? `lib/${android.abi}/${name}` : `assets/licenses/${name}`,
          expected,
        }))
      : []
  const executables = [...commands.filter((c) => c.path.endsWith(".so")).map((c) => c.path), reader]
  if (commands.length) {
    assert.ok(entries.includes("assets/git.json"))
    run(["jar", "xf", path, "assets/git.json", ...commands.map((c) => c.path)], dir)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "assets/git.json"), "utf8")), git)
    for (const c of commands) assert.equal(await sha(join(dir, c.path)), c.expected, c.path)
  }
  assert.ok(entries.includes(script) && !entries.includes("assets/runtime.mjs"))
  run(["jar", "xf", path, app, bin, search, documents, reader, readerNotice, "classes.dex", "assets/versions.json", script], dir)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "assets/versions.json"), "utf8")), versions)
  if (compareBundle) {
    assert.equal(await sha(join(dir, script)), await sha(service), "Unexpected server bundle")
    assert.equal(await sha(join(dir, app)), await sha(join(staging, app)), "Unexpected Desktop library")
    assert.equal(await sha(join(dir, search)), await sha(join(staging, search)), "Unexpected ripgrep")
    assert.equal(await sha(join(dir, reader)), await sha(join(staging, reader)), "Unexpected public reader executable")
    assert.equal(await sha(join(dir, readerNotice)), await sha(join(staging, readerNotice)), "Unexpected public reader notices")
    assert.equal(
      await sha(join(dir, documents)),
      await sha(join(staging, documents)),
      "Unexpected document adapter",
    )
  }
  const desktop = readFileSync(join(dir, app))
  assert.ok(desktop.includes(publicReaderOpen), "Missing explicit public reader action")
  assert.ok(desktop.includes(projectZipMarker), "Missing local project ZIP action")
  assert.ok(readFileSync(join(dir, readerNotice), "utf8").includes("=== ureq 3.5.0 ("), "Missing reader transport notice")
  if (commands.length) {
    assert.ok(desktop.includes("directory-picker-zip"), "Missing project ZIP picker")
    assert.ok(desktop.includes("android-git-init") && desktop.includes("/api/vcs/init?"))
  }
  for (const key of [
    "narrow-view-session",
    "narrow-tabs-trigger",
    "oc-android-popover-outside",
    "model-presets-search",
    "composer-dock",
    "OPENCODE_SERVER_URL",
  ])
    assert.ok(desktop.includes(key), `Missing Desktop control or service: ${key}`)
  const server = readFileSync(join(dir, script), "utf8")
  assert.ok(server.includes("OCM_READY "))
  for (const text of [
    "OCM_KEY_STDIN",
    "opencode.credential.v1",
    "OPENCODE_RIPGREP_PATH",
    "early-compact",
    "OCM_RESUME_SESSIONS",
    "service-owner.sqlite",
  ])
    assert.ok(server.includes(text), text)
  assert.ok(!/[a-zA-Z]:\\\\[^"\n]*\\\\node_modules\\\\/.test(server), "Server contains a Windows build path")
  assert.ok(!server.includes("local-test-key"), "Test provider found in packaged service")
  if (Number(versionCode) >= 12) {
    assert.ok(server.includes("new Bun.Image"), "Missing mobile image adapter")
    assert.ok(!server.includes("photon worker unavailable"), "Unexpected Photon worker")
  }
  assert.equal(await sha(join(dir, bin)), android.bunSha256)
  const dex = readFileSync(join(dir, "classes.dex"))
  for (const token of ["Ldev/ocmobile/app/preview/PublicReaderActivity;", "Ldev/ocmobile/app/preview/PublicReaderWire;", publicReaderLibrary, publicReaderOpen, "Ldev/ocmobile/app/preview/ProjectZipExportActivity;", projectZipMarker, "dev.ocmobile.project_zip_token", "takeProjectZip", "canSaveProjectZip", "releaseProjectZip"])
    assert.ok(dex.includes(token), token)
  if (Number(versionCode) >= 13) {
    for (const name of [
      "POST_NOTIFICATIONS",
      "FOREGROUND_SERVICE",
      "FOREGROUND_SERVICE_SPECIAL_USE",
      "WAKE_LOCK",
    ])
      assert.ok(xml.includes(`"android.permission.${name}"`), name)
    const agent = xml.split(/\n\s*E: service /).find((part) => part.includes('=".AgentService"'))
    assert.ok(agent?.includes("android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"), "Missing task service")
    assert.match(agent!.split(/\n\s*E: property /)[0], /android:exported\([^)]+\)=\(type 0x12\)0x0\b/)
    assert.ok(server.includes("OCM_TASK_EVENTS") && server.includes("OCM_TASK "))
    assert.ok(desktop.includes("Java_dev_ocmobile_app_preview_TaskMonitor_noticeMask"))
    assert.ok(desktop.includes("ocmobile://session/") && desktop.includes("android-local:"))
    assert.ok(dex.includes("Ldev/ocmobile/app/preview/AgentService;") && dex.includes("noticeMask"))
  }
  if (Number(versionCode) >= 11) {
    assert.ok(desktop.includes("directory-picker-zip-error"), "Missing inline ZIP error")
    assert.ok(desktop.includes("projects/Workspace"), "Missing shared workspace path")
    assert.ok(desktop.includes("Files in this rewind:"), "Missing confirmed rewind count")
    assert.ok(dex.includes("OpenCode · Documents") && dex.includes("legacy"), "Missing legacy documents")
  }
  if (commands.length) {
    for (const token of [
      "libgit.so",
      "libgit_remote_http.so",
      "git-upload-pack",
      "git-receive-pack",
      "git-remote-http",
      "git-remote-https",
      "GIT_EXEC_PATH",
      "GIT_SSL_CAPATH",
      "GIT_TEMPLATE_DIR",
    ])
      assert.ok(dex.includes(token), token)
    assert.ok(server.includes("GIT_EXEC_PATH") && server.includes("GIT_SSL_CAPATH"))
  }
  verifyViewBindings(join(dir, "classes.dex"), desktop)
  for (const cls of [
    "Ldev/ocmobile/app/preview/MainActivity;",
    "Ldev/ocmobile/app/preview/ActivityFactory;",
    "Ldev/ocmobile/app/preview/RestartActivity;",
    "Ldev/ocmobile/app/preview/DesktopActivity;",
    "Ldev/ocmobile/app/preview/LaunchWordmark;",
    "Ldev/ocmobile/app/preview/WordmarkPathsKt;",
    "Ldev/ocmobile/app/preview/ProviderKey;",
    "Ldev/ocmobile/app/preview/ProjectDocuments;",
    "Landroid/provider/DocumentsProvider;",
    "AndroidKeyStore",
    "OCM_KEY_STDIN",
    "OCM_RESUME_SESSIONS",
    await sha(join(dir, script)),
    "librg.so",
    "server.mjs",
    "Ldev/rune/RuneView;",
    "Ldev/rune/RuneActivity;",
  ])
    assert.ok(dex.includes(cls), cls)
  for (const file of [bin, app, search, documents, ...executables]) {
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
    if (file === bin || file === search || executables.includes(file))
      assert.match(elf, /\/system\/bin\/linker64/)
    if (executables.includes(file)) assert.match(elf, /\(FLAGS_1\).*\bPIE\b/)
  }
  const renamed = run([join(llvm, "llvm-nm"), "--dynamic", "--defined-only", join(dir, documents)])
  assert.match(renamed, /\bJava_dev_ocmobile_app_preview_ProjectDocuments_renameEntry\b/)
  assert.ok(dex.includes("renameEntry"))
  const exports = run([join(llvm, "llvm-nm"), "--dynamic", "--defined-only", join(dir, app)])
  assert.match(exports, /\bJNI_OnLoad\b/)
  for (const method of ["takeProjectZip", "canSaveProjectZip", "releaseProjectZip"])
    assert.ok(exports.includes("Java_dev_ocmobile_app_preview_ProjectZipExportActivity_" + method), "Missing private ZIP JNI: " + method)
  const imports = run([join(llvm, "llvm-readelf"), "--dyn-syms", "-W", join(dir, app)])
  for (const symbol of ["malloc", "calloc", "realloc", "free", "posix_memalign"]) {
    assert.match(
      imports,
      new RegExp(`\\bUND ${symbol}@LIBC\\b`),
      `Desktop must use Android libc for ${symbol}`,
    )
  }
  console.log(
    "APK signature, alignment, manifest, DEX, Desktop controls, server, ABI, JNI and Bun digest verified",
  )
  if (commands.length)
    console.log(`Git ${git.version}: commands, HTTPS helper, licenses and VCS action verified`)
  return certificate
}

if (import.meta.main) {
  checkSources()
  await verify(apk)
  assert.equal(await sha(apk), readFileSync(`${apk}.sha256`, "utf8").split(" ")[0])
  const sources = await verifyGitSources(apk)
  console.log(`Verified ${sources.name} against the signed APK: ${sources.digest}`)
}
