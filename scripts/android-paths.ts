// Compile a separate self-instrumented APK with the policy from the Android Desktop build.
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { android, llvm, root, sdk, target } from "./native"
import { d8, dirs, platform, run, signer, tools, work } from "./tools"
import versions from "../versions.json"

const [serial, port = "5037"] = Bun.argv.slice(2)
assert.match(serial, /^emulator-\d+$/)
assert.match(port, /^\d+$/)
const adb = (...args: string[]) =>
  run([process.env.OCM_ADB ?? join(sdk, "platform-tools/adb"), "-P", port, "-s", serial, ...args])
assert.ok(["ro.kernel.qemu", "ro.boot.qemu"].some((k) => adb("shell", "getprop", k) === "1"))
const pkg = "dev.ocmobile.pathcheck"
assert.equal(adb("shell", "pm", "list", "packages", pkg), "")
const dep = join(root, "target/desktop", target, "debug/deps")
function library(name: string) {
  const crate = name.replaceAll("-", "_")
  const libs = readdirSync(dep).filter((file) => {
    const id = new RegExp(`^lib${crate}-([0-9a-f]+)\\.rlib$`).exec(file)?.[1]
    if (!id) return false
    const meta = join(dep, "../.fingerprint", `${name}-${id}`, `lib-${crate}.json`)
    return JSON.parse(readFileSync(meta, "utf8")).rustflags.includes("-Clink-arg=-Wl,-z,defs")
  })
  if (name === "opencode-kit") {
    // Two Rune text feature sets can coexist; only kit::path's platform-neutral helpers are linked.
    libs.sort((a, b) => statSync(join(dep, b)).mtimeMs - statSync(join(dep, a)).mtimeMs)
    libs.splice(1)
  }
  assert.equal(libs.length, 1, `Build the Android Desktop target first: ${name}`)
  return ["--extern", `${crate}=${join(dep, libs[0])}`]
}
const dir = mkdtempSync(join(work, "paths-"))
try {
  const src = join(root, "tests/paths")
  const call = (...args: string[]) => run(args, dir)
  const lib = `lib/${android.abi}`
  dirs(join(dir, lib), join(dir, "classes"), join(dir, "dex"))
  const tool = readFileSync(
    join(work, "port/packages/desktop/apps/desktop/src/session/timeline/tool_open.rs"),
    "utf8",
  )
  const relative = tool.match(/^pub\(crate\) fn relative\(path: &str, directory: &str\)[^]*?^}/m)?.[0]
  assert.ok(relative?.includes("crate::review::data::normalize_path(s)"))
  await Bun.write(
    join(dir, "relative.rs"),
    relative!.replace(
      "crate::review::data::normalize_path(s)",
      "opencode_search::file_rank::normalize_path(s)",
    ),
  )
  await Bun.write(join(dir, "check.rs"), Bun.file(join(src, "check.rs")))
  call(
    "rustc",
    `+${versions.rust}`,
    "--edition=2024",
    "--crate-type=cdylib",
    "-L",
    `dependency=${dep}`,
    "-L",
    `dependency=${join(root, "target/desktop/debug/deps")}`,
    ...library("browser-policy"),
    ...library("opencode-kit"),
    ...library("opencode-search"),
    "--target",
    target,
    "-C",
    `linker=${join(llvm, "clang.exe")}`,
    "-C",
    `link-arg=--target=${target}${android.min}`,
    "-C",
    "link-arg=-Wl,-z,max-page-size=16384",
    "-C",
    "link-arg=-Wl,-z,defs",
    "-C",
    "strip=symbols",
    "check.rs",
    "-o",
    `${lib}/libpaths.so`,
  )
  call(
    "javac",
    "--release",
    "17",
    "-encoding",
    "UTF-8",
    "-cp",
    platform,
    "-d",
    "classes",
    join(src, "PathCheck.java"),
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
    join(src, "AndroidManifest.xml"),
  )
  call("jar", "uf", "unsigned.apk", "lib", "-C", "dex", ".")
  const shared = join(run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]), "..")
  call(
    "java",
    "-jar",
    signer,
    "sign",
    "--ks",
    join(shared, ".keys/preview.jks"),
    "--ks-pass",
    "pass:android",
    "--v4-signing-enabled",
    "false",
    "--out",
    "paths.apk",
    "unsigned.apk",
  )
  assert.match(adb("install", "--no-incremental", "-t", join(dir, "paths.apk")), /Success/)
  try {
    const report = adb("shell", "am", "instrument", "-w", `${pkg}/.PathCheck`)
    console.log(report)
    assert.match(report, /paths=verified/)
    assert.match(report, /INSTRUMENTATION_CODE: -1$/)
  } finally {
    assert.match(adb("uninstall", pkg), /Success/)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
