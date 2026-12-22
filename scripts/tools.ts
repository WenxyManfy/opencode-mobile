import { join } from "node:path"
import { tmpdir } from "node:os"
import { existsSync, mkdirSync } from "node:fs"
import { root, android, sdk } from "./native"

export const work = join(root, ".build")
export const scratch =
  process.env.OCM_TEST_TMP ?? (existsSync("D:/temp/opencode") ? "D:/temp/opencode" : tmpdir())
export const tools = join(sdk, "build-tools", android.buildTools)
export const platform = join(sdk, "platforms", `android-${android.target}`, "android.jar")
export const compiler = join(process.env.KOTLIN_HOME ?? "D:/tools/kotlinc", "lib")
export const d8 = join(tools, "lib", "d8.jar")
export const signer = join(tools, "lib", "apksigner.jar")
export const apk = join(root, "releases", `OpenCode-${android.abi}-preview.apk`)
export const staging = join(work, "staging")
export const kotlin = join(root, "upstream/rune/crates/rune/android/src/main/java")

export function run(args: string[], cwd = root) {
  const proc = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", maxBuffer: 16 << 20 })
  if (!proc.success)
    throw Error(
      `${args[0]} exited ${proc.exitCode}\n${proc.stdout.toString().slice(-1800)}\n${proc.stderr.toString().slice(-3200)}`,
    )
  return proc.stdout.toString().trim()
}
export function ensure(files: string[]) {
  for (const path of files) if (!existsSync(path)) throw Error(`Missing build input: ${path}`)
}
export const dirs = (...paths: string[]) => paths.forEach((p) => mkdirSync(p, { recursive: true }))
export const sha = async (file: string) =>
  new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex")
