import { existsSync } from "node:fs"
import { join } from "node:path"
import { bundle } from "./bundle"
import { client, compile } from "./desktop"
import { checkSources } from "./check"
import { launch, desktopEnv } from "./service"
import { scratch } from "./tools"

// Inside this checkout Git would discover the port itself as the preview project.
const home = join(process.env.LOCALAPPDATA ?? scratch, "OpenCodeMobile", "Preview")
const args = Bun.argv.slice(2)
if (args.some((a) => /^--(server|app-id|directory|dirs-root|fixture|demo|scene)(=|$)/.test(a)))
  throw Error("The live preview uses its own service, profile and project. Use bun run compare for scenes.")
checkSources()
await bundle()
compile(false)
const saved = Bun.file(join(home, "last-port"))
const port = existsSync(saved.name!) ? Number(await saved.text()) : 0
const api = await launch(home, port)
try {
  await Bun.write(saved, String(new URL(api.url).port))
  const defaults = args.includes("--size") ? [] : ["--size", "390x844"]
  const language = args.includes("--language") ? [] : ["--language", "ru"]
  const proc = Bun.spawn(
    [
      client,
      "--live",
      "--app-id=dev.ocmobile.app.preview",
      "--directory",
      join(home, "projects/Workspace"),
      ...defaults,
      ...language,
      ...args,
    ],
    {
      env: desktopEnv(api),
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  )
  process.exitCode = await proc.exited
} finally {
  await api.close()
}
