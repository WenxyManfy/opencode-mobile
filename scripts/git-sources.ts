// Corresponding sources, licenses and complete command-line build scripts for the Git programs.
import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import pins from "../android/git.json"
import { androidGit } from "./git-android"
import { apk, dirs, run, scratch, sha, work } from "./tools"

export const sourceKit = `Git-${pins.version}-android-sources.zip`


// Both packaging and verification use the same normalized filename allowlist.
function sourceKitFiles(sources: readonly { archive: string }[]) {
  return [
    "android/git.json",
    "scripts/git-android.ts",
    "scripts/native.ts",
    "scripts/tools.ts",
    "versions.json",
    "README.txt",
    ...sources.map(({ archive }) => {
      assert.match(archive, /^[\w.-]+\.zip$/)
      return `.build/${archive}`
    }),
  ]
}

export function checkGitSourceEntries(entries: readonly string[], files: readonly string[]) {
  const allowed = new Set(files)
  assert.equal(allowed.size, files.length, "Duplicate expected source kit file")
  for (const file of files) {
    const parts = file.split("/")
    assert.ok(
      parts.every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== ".."),
      "Invalid expected source kit filename",
    )
    // JAR creates directory entries, but other valid ZIP writers may omit them.
    for (let i = 1; i < parts.length; i++) allowed.add(parts.slice(0, i).join("/") + "/")
  }
  const seen = new Set<string>()
  for (const entry of entries) {
    // Don't print unexpected entry names: they may themselves contain private data.
    assert.ok(allowed.has(entry), "Unexpected Git source kit entry")
    assert.ok(!seen.has(entry), "Duplicate Git source kit entry")
    seen.add(entry)
  }
  for (const file of files) assert.ok(seen.has(file), `Missing Git source kit entry: ${file}`)
}

// Our JAR-generated source kit is a single, comment-free ZIP32. Read its directory
// records directly: a newline inside a filename must not masquerade as two lines
// of "jar tf" output. Also reject conflicting local-header/central-directory names.
export function gitSourceEntryNames(bytes: ArrayBuffer) {
  const zip = new DataView(bytes)
  const end = bytes.byteLength - 22
  assert.ok(end >= 0 && zip.getUint32(end, true) === 0x06054b50, "Invalid source kit ZIP footer")
  const count = zip.getUint16(end + 10, true)
  const directory = zip.getUint32(end + 16, true)
  assert.ok(
    zip.getUint32(end + 4, true) === 0 &&
      zip.getUint16(end + 8, true) === count &&
      count !== 0xffff &&
      zip.getUint16(end + 20, true) === 0 &&
      directory + zip.getUint32(end + 12, true) === end,
    "Unsupported source kit ZIP layout",
  )
  const entries: string[] = []
  let offset = directory
  for (let i = 0; i < count; i++) {
    assert.ok(offset + 46 <= end && zip.getUint32(offset, true) === 0x02014b50, "Invalid source kit ZIP entry")
    const length = zip.getUint16(offset + 28, true)
    const next = offset + 46 + length + zip.getUint16(offset + 30, true) + zip.getUint16(offset + 32, true)
    const local = zip.getUint32(offset + 42, true)
    assert.ok(
      length > 0 && next <= end && zip.getUint16(offset + 34, true) === 0 &&
        local + 30 <= directory && zip.getUint32(local, true) === 0x04034b50,
      "Invalid source kit ZIP record",
    )
    assert.ok(
      zip.getUint16(local + 26, true) === length &&
        local + 30 + length + zip.getUint16(local + 28, true) <= directory,
      "Invalid source kit ZIP filename",
    )
    const name = new Uint8Array(bytes, offset + 46, length)
    const localName = new Uint8Array(bytes, local + 30, length)
    assert.ok(
      name.every((byte, index) => byte >= 0x20 && byte < 0x7f && byte === localName[index]),
      "Invalid or conflicting source kit ZIP filename",
    )
    entries.push(new TextDecoder().decode(name))
    offset = next
  }
  assert.equal(offset, end, "Invalid source kit ZIP directory length")
  return entries
}

// Use the signed APK's manifest, including when checking older archives after a Git update.
export async function verifyGitSources(packagePath: string, directory = dirname(packagePath)) {
  const tmp = mkdtempSync(join(scratch, "ocm-git-check-"))
  try {
    run(["jar", "xf", packagePath, "assets/git.json"], tmp)
    const signed = (await Bun.file(join(tmp, "assets/git.json")).json()) as typeof pins
    assert.match(signed.version, /^\d+\.\d+\.\d+$/)
    const name = `Git-${signed.version}-android-sources.zip`
    const kit = join(directory, name)
    const digest = await sha(kit)
    assert.equal((await Bun.file(`${kit}.sha256`).text()).trim(), `${digest}  ${name}`)
    const files = sourceKitFiles(signed.sources)
    const archives = files.filter((file) => file.startsWith(".build/"))
    checkGitSourceEntries(gitSourceEntryNames(await Bun.file(kit).arrayBuffer()), files)
    run(["jar", "xf", kit, "android/git.json", ...archives], tmp)
    assert.deepEqual(await Bun.file(join(tmp, "android/git.json")).json(), signed)
    for (const [i, path] of archives.entries())
      assert.equal(await sha(join(tmp, path)), signed.sources[i].sha256, path)
    return { name, digest }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export async function gitSources() {
  const commands = await androidGit()
  const tmp = mkdtempSync(join(work, "git-kit-"))
  const name = sourceKit
  const kit = join(dirname(apk), name)
  try {
    const files = sourceKitFiles(pins.sources)
    for (const path of files.filter((file) => file !== "README.txt")) {
      const file = join(tmp, path)
      dirs(dirname(file))
      copyFileSync(path, file)
    }
    const hashes = await Promise.all(commands.map(async (f) => `${await sha(f.path)}  ${f.name}`))
    await Bun.write(
      join(tmp, "README.txt"),
      `OpenCode Mobile: Android command line tools\n\nGit ${pins.version} and git-remote-http are separate programs under GPL version 2.\nSee git/COPYING, curl/COPYING and tls/LICENSE in the extracted sources.\nMbed TLS is used under its GPL-2.0-or-later option. No modifications were made\nto the upstream source files. The source archives and commits are listed in\nandroid/git.json. The build uses the Android system libraries libc, libdl and zlib.\n\nOn Windows x64 install Bun, JDK 21, Git for Windows, CMake with Ninja, and\nthe Android NDK version listed in versions.json. Set ANDROID_HOME to the SDK.\nSet OCM_GIT_ROOT, OCM_CMAKE and OCM_NINJA if needed (see scripts/git-android.ts).\nExtract this entire ZIP including .build, then run: bun scripts/git-android.ts\nThe build runs offline from the four source ZIPs. Outputs under .build/git-android/git:\n  git              -> libgit.so\n  git-remote-http  -> libgit_remote_http.so (also used for HTTPS)\n\nSHA-256 for this release:\n${hashes.join("\n")}\n`,
    )
    dirs(dirname(kit))
    // Stable metadata makes repeated packaging of the same inputs byte-identical.
    run([
      "jar",
      "--create",
      "--file",
      kit,
      "--no-manifest",
      "--no-compress",
      "--date=2026-01-01T00:00:00Z",
      "-C",
      tmp,
      ".",
    ])
    checkGitSourceEntries(gitSourceEntryNames(await Bun.file(kit).arrayBuffer()), files)
    await Bun.write(`${kit}.sha256`, `${await sha(kit)}  ${name}\n`)
    return kit
  } finally {
    rmSync(tmp, { force: true, recursive: true })
  }
}
if (import.meta.main) console.log(await gitSources())
