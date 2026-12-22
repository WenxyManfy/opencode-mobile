import versions from "../versions.json"
import { checkSources } from "./check"

checkSources()
for (const command of [
  ["check", "--no-script", "--no-pretty"],
  ["scripts/bundle.ts"],
  ["scripts/desktop-smoke.ts"],
  ["test", "./tests"],
]) {
  const result = Bun.spawnSync([process.execPath, ...command], { stdout: "inherit", stderr: "inherit" })
  if (!result.success) process.exit(result.exitCode || 1)
}
console.log(`OpenCode ${versions.opencode}: host tests passed`)
