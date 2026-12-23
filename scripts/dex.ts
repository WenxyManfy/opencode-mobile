import { join } from "node:path"
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirs, run, ensure, work, platform, compiler, d8, kotlin } from "./tools"
import { android } from "./native"

function androidSources() {
  const sources = join(work, "rune-android")
  rmSync(sources, { recursive: true, force: true })
  cpSync(kotlin, sources, { recursive: true })
  const view = join(sources, "dev/rune/RuneView.kt")
  const original = readFileSync(view, "utf8")
  // ContentResolver wraps the descriptor with a reference to the document provider. On
  // Android 14 detachFd() releases only the inner descriptor. Close the outer wrapper too,
  // so a provider restart after a save won't take down Desktop. Rust still owns the raw fd.
  const detach = "return pfd.detachFd()"
  if (original.split(detach).length !== 2) throw Error("Review RuneView.openDocumentFd for this Rune version")
  writeFileSync(view, original.replace(detach, "return pfd.use { it.detachFd() }"))
  return sources
}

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
    androidSources(),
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
