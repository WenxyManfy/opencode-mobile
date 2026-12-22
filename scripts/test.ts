import versions from "../versions.json"
import { checkSources } from "./check"

checkSources()
for (const command of [
  ["check", "--no-script", "--no-pretty"],
  ["scripts/smoke.ts"],
  ["test", "./tests"],
  ["scripts/host.ts", "test"],
]) {
  const result = Bun.spawnSync([process.execPath, ...command], { stdout: "inherit", stderr: "inherit" })
  if (!result.success) process.exit(result.exitCode || 1)
}
console.log(`OpenCode ${versions.opencode}: host tests passed`)
