import { bundle } from "./bundle"
import { checkSources } from "./check"
import { compile } from "./desktop"

checkSources()
await bundle()
compile(false)
const proc = Bun.spawnSync([process.execPath, "test", "./tests/chat.test.ts"], {
  env: { ...process.env, OCM_RENDER_LIVE: "1" },
  stdout: "inherit",
  stderr: "inherit",
})
if (!proc.success) process.exit(proc.exitCode || 1)
await import("./rune-tools")
