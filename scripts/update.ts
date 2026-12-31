import {
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdtempSync,
  renameSync,
} from "node:fs"
import { basename, join } from "node:path"
import { root } from "./native"
import { apk, dirs, run, scratch, sha, work } from "./tools"
import { checkSources, signingCertificate } from "./check"
import {
  apkCodes,
  apkVersion,
  checkBuildVersion,
  checkSigning,
  lockReleases,
  previousApks,
  sharedCheckout,
  shouldCreateKey,
} from "./previous-apks"
import port from "../package.json"
import current from "../versions.json"
import git from "../android/git.json"
import { sourceKit, verifyGitSources } from "./git-sources"

export { parseApkVersion } from "./previous-apks"

const github = "https://github.com/anomalyco"
const version = /^v?(\d+\.\d+\.\d+)$/
export function stableTag(input: string) {
  const match = version.exec(input)
  if (!match) throw Error("Expected a stable release tag, e.g. v2.6.7")
  return `v${match[1]}`
}

// The main checkout stays pinned when the user prepares successive updates. Reuse the largest
// published Android build number as a floor, including when a newer port was built locally.
const codePattern = /android:versionCode="(\d+)"/
function nextVersionCode(source: string, codes: number[]) {
  const code = Math.max(Number(codePattern.exec(source)?.[1]), ...codes)
  if (!Number.isSafeInteger(code) || code < 1 || code >= 2_100_000_000) throw Error("Invalid versionCode")
  return code + 1
}

export function incrementManifest(source: string, codes: number[]) {
  return source.replace(codePattern, `android:versionCode="${nextVersionCode(source, codes)}"`)
}

type ExpectedUpdate = { opencode: string; minimum: number }

export function checkUpdateVersion(
  actual: ReturnType<typeof apkVersion> & { opencode: unknown },
  expected: ExpectedUpdate,
) {
  if (actual.code < expected.minimum)
    throw Error(`Outdated update: versionCode ${actual.code}, expected at least ${expected.minimum}`)
  if (actual.versionName !== `${port.version}-preview` || actual.opencode !== expected.opencode)
    throw Error(`Expected Android ${port.version}-preview with OpenCode ${expected.opencode}`)
}

export function desktopPins(cargo: string, toolchain: string, manifest: string) {
  const rune = cargo.match(
    /^rune\s*=\s*\{[^\n]*github\.com\/anomalyco\/rune"[^\n]*rev\s*=\s*"([a-f0-9]{40})"/m,
  )?.[1]
  const rust = toolchain.match(/^channel\s*=\s*"(\d+\.\d+\.\d+)"/m)?.[1]
  const bun = /^bun@(\d+\.\d+\.\d+)$/.exec(JSON.parse(manifest).packageManager)?.[1]
  if (!rune || !rust || !bun)
    throw Error("Desktop toolchain layout changed. Review the candidate before continuing.")
  return { rune, rust, bun }
}

// The public Latest release link works without a token or the GitHub REST API quota. Only
// accept stable tags for the pinned upstream; the redirect is never used as a download URL.
export function releaseTag(location: string) {
  const prefix = `${github}/opencode/releases/tag/`
  if (!location.startsWith(prefix)) throw Error("Unexpected OpenCode release link")
  const tag = location.slice(prefix.length)
  if (stableTag(tag) !== tag) throw Error("Expected a v-prefixed OpenCode release")
  return tag
}

async function latest() {
  const response = await fetch(`${github}/opencode/releases/latest`, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  if (![302, 303, 307].includes(response.status)) throw Error(`GitHub Latest release: ${response.status}`)
  return releaseTag(response.headers.get("location") ?? "")
}

function step(cwd: string, args: string[]) {
  const proc = Bun.spawnSync(args, { cwd, stdout: "inherit", stderr: "inherit" })
  if (!proc.success) throw Error(`${args[0]} ${args[1]} failed. Candidate retained at ${cwd}`)
}

function cloneSource(cwd: string, name: string, reference: string, rehearse: boolean) {
  const source = rehearse ? join(root, "upstream", name) : `${github}/${name}.git`
  const args = rehearse ? ["--local"] : ["--depth=1", `--revision=${reference}`]
  step(cwd, [
    "git",
    "clone",
    "--quiet",
    "-c",
    "core.longpaths=true",
    "-c",
    "core.autocrlf=false",
    ...args,
    source,
    `upstream/${name}`,
  ])
  const path = join(cwd, "upstream", name)
  if (rehearse) run(["git", "remote", "set-url", "origin", `${github}/${name}.git`], path)
  return run(["git", "rev-parse", "HEAD"], path)
}

// keytool writes the public DER certificate to stdout. Hash the bytes, not a decoded string.
function localCertificate(key: string) {
  if (!existsSync(key)) throw Error("Missing .keys/preview.jks; cannot verify the update certificate")
  const cert = Bun.spawnSync(
    ["keytool", "-exportcert", "-keystore", key, "-alias", "androiddebugkey", "-storepass", "android"],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (!cert.success || !cert.stdout.length) throw Error("Cannot export the local signing certificate")
  return new Bun.CryptoHasher("sha256").update(cert.stdout).digest("hex")
}

async function checkedUpdate(folder: string, references: string[], expected: ExpectedUpdate, key?: string) {
  const path = join(folder, basename(apk))
  if (readFileSync(`${path}.sha256`, "utf8").trim() !== `${await sha(path)}  ${basename(apk)}`)
    throw Error(`Invalid APK checksum: ${path}`)
  const certificate = signingCertificate(path)
  checkSigning(references, certificate, signingCertificate, key ? () => localCertificate(key) : undefined)
  const version = apkVersion(path)
  const files = run(["jar", "tf", path]).split(/\r?\n/)
  const pins = "assets/versions.json"
  if (files.filter((name) => name === pins).length !== 1) throw Error(`Invalid ${pins}: ${path}`)
  const tmp = mkdtempSync(join(scratch, "ocm-update-"))
  try {
    run(["jar", "xf", path, pins], tmp)
    const { opencode } = JSON.parse(readFileSync(join(tmp, pins), "utf8"))
    checkUpdateVersion({ ...version, opencode }, expected)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  if (version.code >= 10 || files.includes("assets/git.json")) await verifyGitSources(path)
  return { path, code: version.code, certificate }
}

async function update() {
  const option = Bun.argv[2] ?? "--check"
  if (option === "--help") {
    console.log("bun run update [--check | --latest | vX.Y.Z | --rehearse]")
    return
  }
  checkSources()
  const rehearsal = option === "--rehearse"
  const tag = rehearsal
    ? `v${current.opencode}`
    : option === "--latest" || option === "--check"
      ? await latest()
      : stableTag(option)
  const next = tag.slice(1)
  console.log(`Installed: v${current.opencode} · Candidate: ${tag}`)
  if (option === "--check") return
  if (!rehearsal && next === current.opencode) {
    console.log(`Уже используется OpenCode ${next}.`)
    return
  }
  if (!rehearsal && !Bun.semver.satisfies(next, `>${current.opencode}`)) throw Error("Downgrade refused")
  const { shared, key } = sharedCheckout()
  const updates = join(shared, "releases", "updates")
  const release = join(updates, tag)
  const prepared = !rehearsal && existsSync(release)
  if (!prepared && run(["git", "status", "--porcelain"]))
    throw Error("Commit the current changes before preparing an update")
  const manifest = "android/AndroidManifest.xml"
  const history = previousApks(shared, apk, rehearsal ? undefined : next)
  if (!prepared && !rehearsal) shouldCreateKey(existsSync(key), history.references)
  const codes = apkCodes(history.paths)
  const expected = {
    opencode: next,
    minimum: nextVersionCode(readFileSync(join(root, manifest), "utf8"), codes),
  }
  if (prepared) {
    const verified = await checkedUpdate(release, history.references, expected, key)
    console.log(`Обновление уже собрано: ${verified.path}`)
    return
  }
  const branch = `${rehearsal ? "rehearse" : "update"}-${tag}`
  const base = join(work, "updates")
  dirs(base)
  const cwd = rehearsal ? mkdtempSync(join(base, "trial-")) : join(base, branch)
  if (rehearsal) {
    step(root, ["git", "clone", "--quiet", "--local", "-c", "core.autocrlf=false", root, cwd])
  } else {
    if (existsSync(cwd)) throw Error(`Existing candidate: ${cwd}`)
    step(root, ["git", "worktree", "add", "-b", branch, cwd, "HEAD"])
  }
  const commit = cloneSource(cwd, "opencode", `refs/tags/${tag}`, rehearsal)
  const read = (name: string) => readFileSync(join(cwd, name), "utf8")
  const dir = "upstream/opencode/packages/desktop"
  const pins = desktopPins(
    read(`${dir}/Cargo.toml`),
    read(`${dir}/rust-toolchain.toml`),
    read("upstream/opencode/package.json"),
  )
  if (pins.rust !== current.rust || pins.bun !== current.bun) {
    throw Error(
      `New toolchain: Rust ${pins.rust}, Bun ${pins.bun}. Verify Android binaries and checksums first. ${cwd}`,
    )
  }
  if (cloneSource(cwd, "rune", pins.rune, rehearsal) !== pins.rune) throw Error("Unexpected Rune revision")
  run(["git", "submodule", "init"], cwd)
  const pkg = JSON.parse(read("package.json"))
  const effect = JSON.parse(read("upstream/opencode/package.json")).workspaces?.catalog?.effect
  if (typeof effect !== "string" || !version.test(effect)) throw Error("Review OpenCode's Effect version")
  pkg.dependencies["@effect/platform-bun"] = effect
  pkg.dependencies.effect = effect
  pkg.dependencies["@opencode/server"] = next
  pkg.devDependencies["@opencode/sdk"] = next
  for (const [file, value] of Object.entries({
    "versions.json": { ...current, ...pins, commit, opencode: next },
    "package.json": pkg,
  })) {
    writeFileSync(join(cwd, file), JSON.stringify(value, null, 2) + "\n")
  }
  writeFileSync(join(cwd, manifest), incrementManifest(read(manifest), codes))
  // Keep updates independent of the host Git version's archive format. Each
  // worktree still verifies the inputs before building its own Android tools.
  dirs(join(cwd, ".build"))
  for (const item of git.sources) {
    const path = join(work, item.archive)
    if (existsSync(path) && (await sha(path)) === item.sha256)
      copyFileSync(path, join(cwd, ".build", item.archive))
  }
  step(cwd, [process.execPath, "install", "--ignore-scripts", ...(rehearsal ? ["--frozen-lockfile"] : [])])
  for (const task of ["test", "build", "check"]) step(cwd, [process.execPath, "run", task])
  // Make the new build easy to find without replacing the current preview or merging code.
  const parent = rehearsal ? join(cwd, "releases/updates") : updates
  dirs(parent)
  const temp = mkdtempSync(join(parent, ".verified-"))
  try {
    for (const name of [basename(apk), `${basename(apk)}.sha256`, sourceKit, `${sourceKit}.sha256`])
      copyFileSync(join(cwd, "releases", name), join(temp, name))
    // Rehearsals use a throwaway checkout with a separate test signing key.
    if (rehearsal) {
      await checkedUpdate(temp, [join(cwd, "releases", basename(apk))], expected)
      renameSync(temp, join(parent, tag))
    } else {
      const verified = await checkedUpdate(temp, history.references, expected, key)
      const unlock = lockReleases(shared)
      try {
        if (existsSync(release)) throw Error(`Update already published: ${release}`)
        const latest = previousApks(shared, apk, next)
        checkBuildVersion(verified.code, apkCodes(latest.paths), "update")
        const added = latest.references.filter((path) => !history.references.includes(path))
        if (added.length) checkSigning(added, verified.certificate, signingCertificate)
        renameSync(temp, release)
      } finally {
        unlock()
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  if (rehearsal) {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
    console.log("Clean rebuild rehearsal passed. Temporary checkout removed.")
    return
  }
  console.log(`Готово: ${join(release, basename(apk))}\nИсходники для проверки: ${cwd} (${branch})`)
}

if (import.meta.main) await update()
