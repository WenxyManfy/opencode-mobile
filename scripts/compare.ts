import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { root } from "./native"
import { client, compile } from "./desktop"
import { checkSources } from "./check"
import { gallery } from "./gallery"
import { sha, work } from "./tools"
import versions from "../versions.json"

// Two separate executables, given the same built-in Desktop data and the same Rune input.
const official =
  process.env.OCM_REFERENCE ??
  join(process.env.LOCALAPPDATA!, "Programs/ai.opencode.desktop/opencode-desktop.exe")
const port = client
const out = join(root, "releases/desktop")
const reference = join(out, "reference")
mkdirSync(reference, { recursive: true })
const version = join(official, "../opencode-cli.version")
if (existsSync(version) && readFileSync(version, "utf8").trim() !== versions.opencode)
  throw Error("Installed release differs from the pinned desktop version")
checkSources()
compile(false)
const cases: [string, string, string, string, ...string[]][] = [
  ["session", "session", "390x844", "dark"],
  ["draft", "draft", "390x844", "dark"],
  ["home", "home", "390x844", "light"],
  ["settings", "settings", "390x844", "light"],
  ["wide", "session", "1100x760", "dark"],
  ["sidebar", "layout-side-tabs", "1280x800", "dark"],
  ["changes", "session", "390x844", "light", "narrow-view-review:changes"],
  ["more", "session", "390x844", "dark", "narrow-view-more"],
  ["tabs", "session", "390x844", "dark", "narrow-tabs-trigger"],
  ["files", "session", "390x844", "dark", "narrow-view-more", "narrow-more-file:main"],
  ["terminal", "session", "390x844", "dark", "narrow-view-more", "narrow-more-terminal:main"],
  ["context", "session", "390x844", "light", "narrow-view-more", "narrow-more-context:main"],
  ["details", "session", "390x844", "dark", "narrow-view-more", "narrow-more-details:main"],
  ["model", "session", "390x844", "dark", "model"],
  ["agent", "session", "390x844", "light", "agent"],
]
const differences = []
const captures = []
for (const [name, scene, size, theme, ...keys] of cases) {
  const args = [
    "--scene",
    scene,
    "--theme",
    theme,
    "--size",
    size,
    "--scale",
    size.startsWith("390") ? "2" : "1",
    "--language",
    "ru",
    "--settle",
  ]
  if (keys.length) {
    const script = join(work, `input-${name}.json`)
    await Bun.write(
      script,
      JSON.stringify(keys.map((key, index) => ({ t: 0.1 + index * 0.75, type: "tap", key }))),
    )
    args.push("--script", script, "--fps", "12", "--at", String(0.8 + (keys.length - 1) * 0.75))
  }
  const png = `${name}.png`
  await Promise.all(
    [
      [official, reference],
      [port, out],
    ].map(async ([exe, folder]) => {
      const path = join(folder, png)
      rmSync(path, { force: true })
      const p = Bun.spawn([exe, ...args, "--snap", path], {
        cwd: root,
        stdout: "ignore",
        stderr: "pipe",
        env: { ...process.env, RUNE_DIRS_ROOT: join(work, "compare", folder === out ? "port" : "original") },
      })
      const err = await new Response(p.stderr).text()
      if (
        (await p.exited) !== 0 ||
        !existsSync(path) ||
        /no such key|key not found|there is no service/i.test(err)
      )
        throw Error(err.slice(0, 600))
    }),
  )
  const same = readFileSync(join(out, png)).equals(readFileSync(join(reference, png)))
  captures.push({
    name,
    scene,
    size,
    theme,
    keys,
    same,
    reference: await sha(join(reference, png)),
    port: await sha(join(out, png)),
  })
  if (!same) differences.push(name)
  console.log(`${name}: ${same ? "identical PNG" : "different"}`)
}
await Bun.write(
  join(out, "comparison.json"),
  JSON.stringify({ platform: "Windows", version: versions.opencode, language: "ru", captures }, null, 2) +
    "\n",
)
await gallery()
console.log(
  `Desktop ${versions.opencode}, Windows: ${cases.length - differences.length}/${cases.length} identical`,
)
if (differences.length) process.exitCode = 1
