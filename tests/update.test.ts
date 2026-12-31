import { test, expect } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import pkg from "../package.json"
import versions from "../versions.json"
import {
  checkBuildVersion,
  checkSigning,
  lockReleases,
  previousApks,
  shouldCreateKey,
} from "../scripts/previous-apks"
import { apk, dirs, scratch } from "../scripts/tools"
import {
  checkUpdateVersion,
  desktopPins,
  incrementManifest,
  parseApkVersion,
  releaseTag,
  stableTag,
} from "../scripts/update"

test("updates resolve the exact versions required by the Desktop release", () => {
  const source = (name: string) => readFileSync(`upstream/opencode/${name}`, "utf8")
  expect(
    desktopPins(
      source("packages/desktop/Cargo.toml"),
      source("packages/desktop/rust-toolchain.toml"),
      source("package.json"),
    ),
  ).toEqual({
    rust: versions.rust,
    rune: versions.rune,
    bun: versions.bun,
  })
  expect(() => desktopPins("", "", "{}")).toThrow()
})

test("update selection only admits stable release tags", () => {
  expect(stableTag("2.6.7")).toBe("v2.6.7")
  for (const ref of ["v2.7.0-rc.1", "dev", "v1.0.0/../dev", "v1.0"]) expect(() => stableTag(ref)).toThrow()
})

test("the public Latest link must name a stable OpenCode release", () => {
  const prefix = "https://github.com/anomalyco/opencode/releases/tag/"
  expect(releaseTag(`${prefix}v2.6.7`)).toBe("v2.6.7")
  for (const value of ["", "2.6.7", "v2.7.0-rc.1", "v2.6.7?x", "v2.6.7/other"])
    expect(() => releaseTag(prefix + value)).toThrow()
  expect(() => releaseTag(prefix.replace("opencode/", "other/") + "v2.6.7")).toThrow()
  expect(() => releaseTag("v2.6.7")).toThrow()
})

test("successive update APKs advance beyond the pinned manifest and every prepared build", () => {
  const pinned = '<manifest android:versionCode="5" android:versionName="0.3.0-preview">'
  expect(incrementManifest(pinned, [])).toBe(pinned.replace('"5"', '"6"'))
  expect(incrementManifest(pinned, [3, 10, 9])).toBe(pinned.replace('"5"', '"11"'))
  expect(() => incrementManifest("<manifest>", [8])).toThrow()
  expect(() => incrementManifest(pinned, [2_100_000_000])).toThrow()
})

function releases() {
  const shared = mkdtempSync(join(scratch, "ocm-updates-"))
  const file = basename(apk)
  const add = (...parts: string[]) => {
    const folder = join(shared, "releases", ...parts)
    dirs(folder)
    const path = join(folder, file)
    writeFileSync(path, "fixture")
    return path
  }
  return { shared, file, add, close: () => rmSync(shared, { recursive: true, force: true }) }
}

test("an archive alone protects the signing key in a worktree, but not in a clean rehearsal clone", () => {
  const repo = releases()
  try {
    const worktree = join(repo.shared, "trial")
    const output = join(worktree, "releases", repo.file)
    repo.add("0.4.1")
    const latest = repo.add("0.4.2")
    repo.add("0.4.3-rc.1")
    repo.add("gallery-0.4.2")
    const { references } = previousApks(repo.shared, output)
    expect(references).toEqual([latest])
    expect(() => shouldCreateKey(false, references)).toThrow(/Restore/)
    expect(shouldCreateKey(true, references)).toBe(false)
    expect(() => checkSigning(references, "different", () => "original")).toThrow(/certificate/)
    checkSigning(references, "original", () => "original")
    expect(shouldCreateKey(false, previousApks(worktree, output).references)).toBe(true)
  } finally {
    repo.close()
  }
})

test("updates count all prior codes, exclude only the requested APK and reject a newer prepared tag", () => {
  const repo = releases()
  try {
    const root = repo.add()
    const older = repo.add("0.4.2")
    const latest = repo.add("0.4.10")
    const prepared = repo.add("updates", "v2.6.9")
    const candidate = repo.add("updates", "v2.6.10")
    repo.add("updates", "v2.7.0-beta")
    const history = previousApks(repo.shared, root, "2.6.10")
    expect(history.references).toEqual([root, latest, prepared])
    expect(new Set(history.paths)).toEqual(new Set([root, older, latest, prepared]))
    const codes = new Map([
      [root, 13],
      [older, 12],
      [latest, 19],
      [prepared, 15],
    ])
    const previous = history.paths.map((path) => codes.get(path)!)
    expect(incrementManifest('android:versionCode="13"', previous)).toBe('android:versionCode="20"')
    expect(() => previousApks(repo.shared, root, "2.6.9")).toThrow(/Newer build/)
    expect(previousApks(repo.shared, root).paths).toContain(candidate)
  } finally {
    repo.close()
  }
})

test("a prepared APK must advance the local build and match both the port and requested OpenCode", () => {
  const expected = { opencode: "2.6.8", minimum: 14 }
  const info = `package: name='dev.ocmobile.app.preview' versionCode='14' versionName='${pkg.version}-preview'`
  const candidate = { ...parseApkVersion(info, "test.apk"), opencode: "2.6.8" }
  checkUpdateVersion(candidate, expected)
  expect(() => parseApkVersion(info.replace("dev.ocmobile.app", "other.app"), "test.apk")).toThrow()
  expect(() => parseApkVersion(info.replace("'14'", "'0'"), "test.apk")).toThrow()
  for (const mismatch of [
    { code: 13 },
    { code: 12 },
    { versionName: "0.4.2-preview" },
    { opencode: "2.6.7" },
  ])
    expect(() => checkUpdateVersion({ ...candidate, ...mismatch }, expected)).toThrow()
})

test("ordinary builds allow a repeat but not a downgrade against worktree and shared APKs", () => {
  const repo = releases()
  try {
    const archived = repo.add("0.4.2")
    const current = repo.add()
    const local = join(repo.shared, "branch", "releases")
    dirs(local)
    const output = join(local, repo.file)
    writeFileSync(output, "fixture")
    const history = previousApks(repo.shared, output)
    expect(new Set(history.paths)).toEqual(new Set([archived, current, output]))
    checkBuildVersion(14, [12, 13, 14], "build")
    expect(() => checkBuildVersion(13, [14, 12, 13], "build")).toThrow(/versionCode/)
  } finally {
    repo.close()
  }
})

test("an update without other APKs must match the local signing certificate", () => {
  const signedBy = () => "unused"
  expect(() => checkSigning([], "first", signedBy)).toThrow(/certificate/)
  expect(() => checkSigning([], "first", signedBy, () => "other")).toThrow(/certificate/)
  checkSigning([], "first", signedBy, () => "first")
  const unused = () => {
    throw Error("production key requested")
  }
  checkSigning(["trial.apk"], "trial", () => "trial", unused)
})

test("publishers share an exclusive lock and a later publisher must advance the winning code", () => {
  const repo = releases()
  try {
    const unlock = lockReleases(repo.shared)
    try {
      expect(() => lockReleases(repo.shared)).toThrow(/publication/)
      repo.add("updates", "v2.6.8")
    } finally {
      unlock()
    }
    const release = lockReleases(repo.shared)
    try {
      const output = join(repo.shared, "branch", "releases", repo.file)
      expect(previousApks(repo.shared, output, "2.6.8").references).toEqual([])
      const codes = previousApks(repo.shared, output, "2.6.9").paths.map(() => 14)
      expect(() => checkBuildVersion(14, codes, "update")).toThrow(/versionCode/)
      checkBuildVersion(15, codes, "update")
    } finally {
      release()
    }
  } finally {
    repo.close()
  }
})
