import { join, resolve } from "node:path"
import versions from "../versions.json"

export const root = resolve(import.meta.dir, "..")
export const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? ""
export const android = versions.android
const windows = process.platform === "win32"
const ndk = join(sdk, "ndk", android.ndk)
const prebuilt = windows ? "windows-x86_64" : process.platform === "darwin" ? "darwin-x86_64" : "linux-x86_64"
export const llvm = join(ndk, "toolchains", "llvm", "prebuilt", prebuilt, "bin")
export const target = "aarch64-linux-android"
export const output = join(root, "target", target, "debug", "libopencode_mobile.so")

export function native(locked = true) {
  if (!sdk) throw Error("Set ANDROID_HOME to the Android SDK directory")
  const clang = join(llvm, windows ? "clang.exe" : "clang")
  const args = [`--target=${target}${android.min}`, "-Wl,-z,max-page-size=16384"]
  const result = Bun.spawnSync(
    [
      "cargo",
      `+${versions.rust}`,
      "build",
      "--message-format=short",
      "--lib",
      "--target",
      target,
      "--jobs",
      "5",
      ...(locked ? ["--locked"] : []),
    ],
    {
      cwd: root,
      stdout: "inherit",
      stderr: "pipe",
      env: {
        ...process.env,
        CARGO_TARGET_DIR: join(root, "target"),
        CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: clang,
        CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: args.map((x) => `-Clink-arg=${x}`).join(" "),
        CC_aarch64_linux_android: clang,
        CFLAGS_aarch64_linux_android: args[0],
        AR_aarch64_linux_android: join(llvm, windows ? "llvm-ar.exe" : "llvm-ar"),
      },
    },
  )
  const lines = result.stderr.toString().split(/\r?\n/)
  if (!result.success) console.error(lines.slice(-35).join("\n"))
  else console.log(lines.filter((l) => /Finished|^android[\\/]/.test(l)).join("\n"))
  if (!result.success) throw Error(`Android native build failed (${result.exitCode})`)
}

if (import.meta.main) native(!Bun.argv.includes("--resolve"))
