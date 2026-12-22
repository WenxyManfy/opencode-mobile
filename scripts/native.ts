import { join, resolve } from "node:path"
import versions from "../versions.json"

export const root = resolve(import.meta.dir, "..")
export const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? ""
export const android = versions.android
const ndk = join(sdk, "ndk", android.ndk)
export const llvm = join(ndk, "toolchains", "llvm", "prebuilt", "windows-x86_64", "bin")
export const target = "aarch64-linux-android"
