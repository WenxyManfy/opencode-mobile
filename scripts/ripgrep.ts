import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { android, llvm, root, target } from "./native"
import { sha, work } from "./tools"
import versions from "../versions.json"

export async function ripgrep() {
  const version = "16.0.0"
  const release = readFileSync("upstream/opencode/packages/core/src/ripgrep/release.ts", "utf8")
  if (!release.includes(`export const VERSION = "${version}"`))
    throw Error("Review Android ripgrep version and license for this OpenCode release")
  const dest = join(work, `ripgrep-${version}-${versions.rust}-${android.ndk}-${android.min}`)
  const exe = join(dest, "bin/rg")
  const stamp = join(dest, "sha256")
  if (existsSync(exe) && existsSync(stamp) && (await sha(exe)) === readFileSync(stamp, "utf8")) return exe
  const arch = `--target=${target}${android.min}`
  const clang = join(llvm, "clang.exe")
  const p = Bun.spawnSync(
    [
      "cargo",
      `+${versions.rust}`,
      "install",
      "ripgrep",
      "--version",
      `=${version}`,
      "--locked",
      "--force",
      "--jobs",
      "2",
      "--target",
      target,
      "--root",
      dest,
    ],
    {
      env: {
        ...process.env,
        CARGO_TARGET_DIR: join(root, "target/ripgrep"),
        CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: clang,
        CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: `-Clink-arg=${arch} -Clink-arg=-Wl,-z,max-page-size=16384 -Cstrip=symbols`,
        CC_aarch64_linux_android: clang,
        CFLAGS_aarch64_linux_android: arch,
        AR_aarch64_linux_android: join(llvm, "llvm-ar.exe"),
      },
      stderr: "pipe",
    },
  )
  if (!p.success) throw Error(p.stderr.toString().slice(-1800))
  await Bun.write(stamp, await sha(exe))
  console.log(`ripgrep ${version} built for ${target}`)
  return exe
}

if (import.meta.main) console.log(await ripgrep())
