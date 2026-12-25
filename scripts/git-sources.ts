// Corresponding sources, licenses and complete command-line build scripts for the Git programs.
import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import pins from "../android/git.json"
import { androidGit } from "./git-android"
import { apk, dirs, run, scratch, sha, work } from "./tools"

export const sourceKit = `Git-${pins.version}-android-sources.zip`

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
    const archives = signed.sources.map(({ archive }) => {
      assert.match(archive, /^[\w.-]+\.zip$/)
      return `.build/${archive}`
    })
    const files = [
      "android/git.json",
      "scripts/git-android.ts",
      "scripts/native.ts",
      "scripts/tools.ts",
      "versions.json",
      "README.txt",
      ...archives,
    ]
    const entries = run(["jar", "tf", kit]).split(/\r?\n/)
    for (const file of files) assert.equal(entries.filter((entry) => entry === file).length, 1, file)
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
    for (const path of [
      "versions.json",
      "android/git.json",
      "scripts/git-android.ts",
      "scripts/native.ts",
      "scripts/tools.ts",
      ...pins.sources.map((item) => `.build/${item.archive}`),
    ]) {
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
    const list = run(["jar", "tf", kit]).split(/\r?\n/)
    for (const item of pins.sources) assert.ok(list.includes(`.build/${item.archive}`))
    await Bun.write(`${kit}.sha256`, `${await sha(kit)}  ${name}\n`)
    return kit
  } finally {
    rmSync(tmp, { force: true, recursive: true })
  }
}
if (import.meta.main) console.log(await gitSources())
