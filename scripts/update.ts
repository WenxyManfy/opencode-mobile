import { existsSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs"
import { join } from "node:path"
import { root } from "./native"
import { dirs, run, work } from "./tools"
import { checkSources } from "./check"
import current from "../versions.json"

const github = "https://github.com/anomalyco"
const version = /^v?(\d+\.\d+\.\d+)$/
export function stableTag(input: string) {
  const match = version.exec(input)
  if (!match) throw Error("Expected a stable release tag, e.g. v2.6.7")
  return `v${match[1]}`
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

async function latest() {
  const response = await fetch("https://api.github.com/repos/anomalyco/opencode/releases/latest", {
    headers: { "User-Agent": "opencode-mobile-port" },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw Error(`GitHub: ${response.status}`)
  const release = (await response.json()) as { tag_name: string; draft: boolean; prerelease: boolean }
  if (release.draft || release.prerelease) throw Error("Stable releases only")
  return stableTag(release.tag_name)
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
  if (option === "--check" || (!rehearsal && next === current.opencode)) return
  if (!rehearsal && !Bun.semver.satisfies(next, `>${current.opencode}`)) throw Error("Downgrade refused")
  if (run(["git", "status", "--porcelain"]))
    throw Error("Commit the current changes before preparing an update")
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
  const old = read(manifest)
  const updated = old.replace(
    /android:versionCode="(\d+)"/,
    (_, num) => `android:versionCode="${Number(num) + 1}"`,
  )
  if (old === updated) throw Error("versionCode missing")
  writeFileSync(join(cwd, manifest), updated)
  step(cwd, [process.execPath, "install", "--ignore-scripts", ...(rehearsal ? ["--frozen-lockfile"] : [])])
  for (const task of ["test", "build", "check"]) step(cwd, [process.execPath, "run", task])
  if (rehearsal) {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
    console.log("Clean rebuild rehearsal passed. Temporary checkout removed.")
    return
  }
  console.log(
    `Candidate verified: ${cwd}\nReview before committing or merging ${branch}. Main checkout unchanged.`,
  )
}

if (import.meta.main) await update()
