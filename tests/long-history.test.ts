import { test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { config, connectProvider, events } from "./chat-client"
import { importHistory, continueHistory } from "./long-history-client"

test("bundled service: 1024 messages survive paging, restart and continuation", async () => {
  const home = mkdtempSync(join(scratch, "ocm-history-"))
  const key = randomBytes(32)
  try {
    await Bun.write(join(home, "config/opencode.json"), config)
    const api = await launch(home, 0, true, key)
    try {
      await importHistory(api, join(home, "projects/Workspace"))
    } finally {
      await api.close()
    }
    const restart = performance.now()
    const next = await launch(home, 0, true, key)
    try {
      console.log(`Long history restart to ready: ${(performance.now() - restart).toFixed(1)} ms`)
      const stream = await events(next)
      await connectProvider(next, stream).finally(() => stream.close())
      await continueHistory(next)
    } finally {
      await next.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 90000)
