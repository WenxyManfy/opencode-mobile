import {
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdtempSync,
  readdirSync,
  renameSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { root } from "./native"
import { apk, dirs, run, sha, tools, work } from "./tools"
import { checkSources, signingCertificate } from "./check"
import current from "../versions.json"
import git from "../android/git.json"
import { sourceKit, verifyGitSources } from "./git-sources"

const github = "https://github.com/anomalyco"
const version = /^v?(\d+\.\d+\.\d+)$/
export function stableTag(input: string) {
  const match = version.exec(input)
  if (!match) throw Error("Expected a stable release tag, e.g. v2.6.7")
  return `v${match[1]}`
}

// The main checkout stays pinned when the user prepares successive updates. Reuse the largest
// published Android build number as a floor, including when a newer port was built locally.
export function incrementManifest(source: string, codes: number[]) {
  const pattern = /android:versionCode="(\d+)"/
  const code = Math.max(Number(pattern.exec(source)?.[1]), ...codes)
  if (!Number.isSafeInteger(code) || code < 1 || code >= 2_100_000_000) throw Error("Invalid versionCode")
  return source.replace(pattern, `android:versionCode="${code + 1}"`)
}

function previousCodes(folder: string, next?: string) {
  const paths = existsSync(apk) ? [apk] : []
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      if (!name.startsWith("v") || !version.test(name)) continue
      const path = join(folder, name, basename(apk))
      if (!existsSync(path)) continue
      if (next && Bun.semver.order(name.slice(1), next) > 0)
        throw Error(`Newer build already prepared: ${name}`)
      paths.push(path)
    }
  }
  return paths.map((path) => {
    const info = run([join(tools, "aapt"), "dump", "badging", path])
    const code = /^package: name='dev\.ocmobile\.app\.preview' versionCode='(\d+)'/m.exec(info)?.[1]
    if (!code) throw Error(`Unexpected Android package: ${path}`)
    return Number(code)
  })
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

async function checkedUpdate(folder: string, previous?: string) {
  const path = join(folder, basename(apk))
  if (readFileSync(`${path}.sha256`, "utf8").trim() !== `${await sha(path)}  ${basename(apk)}`)
    throw Error(`Invalid APK checksum: ${path}`)
  const certificate = signingCertificate(path)
  if (previous && existsSync(previous) && signingCertificate(previous) !== certificate)
    throw Error(`Update signed with a different certificate: ${path}`)
  const files = run(["jar", "tf", path]).split(/\r?\n/)
  if (files.includes("assets/git.json")) await verifyGitSources(path)
  return path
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
  const updates = join(dirname(apk), "updates")
  const release = join(updates, tag)
  if (!rehearsal && existsSync(release)) {
    console.log(`Обновление уже собрано: ${await checkedUpdate(release, apk)}`)
    return
  }
  if (run(["git", "status", "--porcelain"]))
    throw Error("Commit the current changes before preparing an update")
  const codes = previousCodes(updates, rehearsal ? undefined : next)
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
  const manifest = "android/AndroidManifest.xml"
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
    await checkedUpdate(temp, rehearsal ? join(cwd, "releases", basename(apk)) : apk)
    renameSync(temp, join(parent, tag))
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
