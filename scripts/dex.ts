import { join } from "node:path"
import { rmSync } from "node:fs"
import { dirs, run, ensure, work, platform, compiler, d8, kotlin } from "./tools"
import { android } from "./native"

export function dex() {
  const stdlib = join(compiler, "kotlin-stdlib.jar")
  const host = join(work, "host.jar")
  const out = join(work, "dex")
  ensure([join(compiler, "kotlin-compiler.jar"), stdlib, platform, d8, kotlin])
  rmSync(out, { force: true, recursive: true })
  dirs(out)
  run([
    "java",
    "-Xmx1500m",
    "-cp",
    join(compiler, "*"),
    "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
    "-no-stdlib",
    "-no-reflect",
    "-jvm-target",
    "17",
    "-classpath",
    [platform, stdlib].join(process.platform === "win32" ? ";" : ":"),
    kotlin,
    "android/kotlin",
    "-d",
    host,
  ])
  run([
    "java",
    "-Xmx1500m",
    "-cp",
    d8,
    "com.android.tools.r8.D8",
    "--release",
    "--min-api",
    String(android.min),
    "--lib",
    platform,
    "--output",
    out,
    host,
    stdlib,
  ])
  ensure([join(out, "classes.dex")])
  console.log("Kotlin and RuneActivity compiled to DEX")
}

if (import.meta.main) dex()
