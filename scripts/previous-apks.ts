import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { dirs, run, tools } from "./tools"

export function sharedCheckout() {
  const shared = dirname(run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]))
  return { shared, key: join(shared, ".keys", "preview.jks") }
}

export function lockReleases(shared: string) {
  const folder = join(shared, "releases")
  dirs(folder)
  const lock = join(folder, ".publish.lock")
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw Error(`APK publication already locked: ${lock}. Retry after the other build finishes.`)
    throw error
  }
  return () => rmSync(lock)
}

export function apkVersion(path: string) {
  return parseApkVersion(run([join(tools, "aapt"), "dump", "badging", path]), path)
}

export function parseApkVersion(info: string, path: string) {
  const match =
    /^package: name='dev\.ocmobile\.app\.preview' versionCode='(\d+)'(?: versionName='([^']*)')?/m.exec(info)
  const code = Number(match?.[1])
  if (!Number.isSafeInteger(code) || code < 1 || code > 2_100_000_000)
    throw Error(`Unexpected Android package: ${path}`)
  return { code, versionName: match?.[2] }
}

export function apkCodes(paths: string[]) {
  return paths.map((path) => apkVersion(path).code)
}

export function checkBuildVersion(code: number, codes: number[], mode: "build" | "update") {
  const latest = Math.max(0, ...codes)
  if (code < latest || (mode === "update" && code === latest))
    throw Error(`APK versionCode conflict: candidate ${code}, latest ${latest}. Existing APK retained.`)
}

function versioned(folder: string, file: string, updates = false) {
  const builds: { version: string; path: string }[] = []
  if (!existsSync(folder)) return builds
  const pattern = updates ? /^v(\d+\.\d+\.\d+)$/ : /^(\d+\.\d+\.\d+)$/
  for (const name of readdirSync(folder)) {
    const version = pattern.exec(name)?.[1]
    if (!version) continue
    const path = join(folder, name, file)
    if (existsSync(path)) builds.push({ version, path })
  }
  return builds.sort((a, b) => Bun.semver.order(b.version, a.version))
}

// Worktrees share the original checkout's key and release history. A rehearsal clone has its own.
export function previousApks(shared: string, apk: string, next?: string) {
  const paths: string[] = []
  const references: string[] = []
  const file = basename(apk)
  const local = dirname(apk)
  const common = join(shared, "releases")
  const candidate = next && join(common, "updates", `v${next}`, file)
  for (const folder of relative(local, common) ? [local, common] : [common]) {
    const current = join(folder, file)
    if (existsSync(current)) {
      paths.push(current)
      references.push(current)
    }
    const archives = versioned(folder, file)
    const updates = versioned(join(folder, "updates"), file, true).filter((build) => build.path !== candidate)
    if (next && updates.length && Bun.semver.order(updates[0].version, next) > 0)
      throw Error(`Newer build already prepared: v${updates[0].version}`)
    // Read every versionCode, but only verify the newest signature in each series.
    for (const builds of [archives, updates]) {
      if (builds.length) references.push(builds[0].path)
      for (const build of builds) paths.push(build.path)
    }
  }
  return { paths, references }
}

export function shouldCreateKey(hasKey: boolean, references: string[]) {
  if (!hasKey && references.length)
    throw Error("Restore .keys/preview.jks before building an update for the existing APK")
  return !hasKey
}

export function checkSigning(
  references: string[],
  certificate: string,
  signedBy: (path: string) => string,
  local?: () => string,
) {
  if (!references.length && local?.() !== certificate)
    throw Error("Cannot match the APK to the local signing certificate; restore .keys/preview.jks")
  for (const path of references) {
    if (signedBy(path) !== certificate)
      throw Error(
        `Signing certificate changed since ${path}. Existing APK retained; restore .keys/preview.jks`,
      )
  }
}
