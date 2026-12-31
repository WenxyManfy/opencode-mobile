// Reuse the exact Rust dependencies built for the Windows preview or Android client.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { android, llvm, root, sdk, target } from "./native"
import { dirs, run, scratch } from "./tools"
import versions from "../versions.json"

const serial = Bun.argv[2]
if (serial) assert.match(serial, /^emulator-\d+$/)
const dep = join(root, "target", ...(serial ? ["desktop", target] : ["pc"]), "debug/deps")
const libs = readdirSync(dep).filter((file) => {
  const id = /^libbrowser_extensions-([0-9a-f]+)\.rlib$/.exec(file)?.[1]
  if (!id) return false
  const meta = join(dep, "../.fingerprint", `browser-extensions-${id}`, "lib-browser_extensions.json")
  const { features, rustflags } = JSON.parse(readFileSync(meta, "utf8"))
  return features.includes("install") && (!serial || rustflags.includes("-Clink-arg=-Wl,-z,defs"))
})
assert.equal(libs.length, 1, "Build the selected Desktop target first; check for stale artifacts")
const dir = mkdtempSync(join(scratch, "ocm-zip-"))
try {
  const exe = serial ? "check-zip" : "check-zip.exe"
  const atomic = serial ? "atomic-zip" : "atomic-zip.exe"
  const rustc = [
    "rustc",
    `+${versions.rust}`,
    "--edition=2024",
    "-L",
    `dependency=${dep}`,
    "--extern",
    `browser_extensions=${join(dep, libs[0])}`,
    ...(serial
      ? [
          "-L",
          `dependency=${join(root, "target/desktop/debug/deps")}`,
          "--target",
          target,
          "-C",
          `linker=${join(llvm, "clang.exe")}`,
          "-C",
          `link-arg=--target=${target}${android.min}`,
          "-C",
          "strip=symbols",
        ]
      : []),
  ]
  run([...rustc, "tests/project_zip.rs", "-o", join(dir, exe)])
  run([...rustc, "--test", "android/project_zip.rs", "-o", join(dir, atomic)])
  dirs(join(dir, "demo-main"), join(dir, "src"), join(dir, "nested/.git"))
  await Bun.write(join(dir, "demo-main/Пример.txt"), "Привет из Android\n")
  await Bun.write(join(dir, "main.ts"), "export const answer = 42\n")
  await Bun.write(join(dir, "src/app.ts"), "export function start() {}\n")
  await Bun.write(join(dir, "nested/.git/config"), "[core]\n")
  run(["jar", "cfM", "tree.zip", "demo-main"], dir)
  run(["jar", "cfM0", "flat.zip", "main.ts", "src"], dir)
  run(["jar", "cfM", "metadata.zip", "nested"], dir)
  // A real Git export has its own timestamps, file modes and archive comment. Keep dotfiles,
  // reject links. Build the second tree in the index so Windows needs no symlink privilege.
  const repo = join(dir, "export")
  dirs(repo)
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    })
    assert.ok(p.success, p.stderr.toString())
    return p.stdout.toString().trim()
  }
  git("init", "--template=", "-b", "main")
  await Bun.write(join(repo, ".gitignore"), "dist/\n")
  await Bun.write(join(repo, "Код.ts"), "export const привет = 1\n")
  git("add", "--", ".gitignore", "Код.ts")
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "export")
  git("archive", "--prefix=demo-main/", "--format=zip", "--output=../git.zip", "HEAD")
  await Bun.write(join(repo, "target"), "Код.ts")
  git("update-index", "--add", "--cacheinfo", `120000,${git("hash-object", "-w", "target")},alias`)
  git("archive", "--format=zip", "--output=../link.zip", git("write-tree"))
  const broken = Buffer.from(await Bun.file(join(dir, "flat.zip")).arrayBuffer())
  // Break the later entry so the CRC error can occur after a file has been written.
  const main = broken.indexOf("answer = 42")
  const app = broken.indexOf("function start()")
  assert.ok(main > 0 && app > 0)
  broken[Math.max(main, app)] ^= 1
  await Bun.write(join(dir, "bad.zip"), broken)
  if (!serial) {
    console.log(run([join(dir, exe)], dir))
    console.log(run([join(dir, atomic)], dir))
  } else {
    const port = Bun.argv[3] ?? "5037"
    assert.match(port, /^\d+$/)
    const adb = (...args: string[]) =>
      run([process.env.OCM_ADB ?? join(sdk, "platform-tools/adb"), "-P", port, "-s", serial, ...args], dir)
    assert.ok(["ro.kernel.qemu", "ro.boot.qemu"].some((k) => adb("shell", "getprop", k) === "1"))
    const remote = adb("shell", "mktemp", "-d", "/data/local/tmp/ocm.XXXXXXXXXX")
    assert.match(remote, /^\/data\/local\/tmp\/ocm\.[a-zA-Z0-9]+$/)
    try {
      adb(
        "push",
        "-Z",
        exe,
        atomic,
        "tree.zip",
        "flat.zip",
        "metadata.zip",
        "bad.zip",
        "git.zip",
        "link.zip",
        `${remote}/`,
      )
      adb("shell", "chmod", "700", `${remote}/${exe}`, `${remote}/${atomic}`)
      console.log(adb("shell", `cd ${remote} && ./${exe} && exec ./${atomic}`))
    } finally {
      adb("shell", "rm", "-rf", remote)
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
