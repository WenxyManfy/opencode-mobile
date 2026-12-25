import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { auth, checkCatalog, events, request } from "./chat-client"
import { vcsCheck } from "./vcs-client"

test("Desktop VCS: init, branches, UTF-8 diff, restore, local push and clone", async () => {
  const home = mkdtempSync(join(scratch, "ocm-vcs-"))
  try {
    const api = await launch(home)
    try {
      await vcsCheck(api, home, () => {})
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 60000)

test("Review: reading a folder leaves it alone; explicit init shows existing files before the first commit", async () => {
  const home = mkdtempSync(join(scratch, "ocm-review-"))
  try {
    const api = await launch(home)
    try {
      const dir = join(home, "projects", "Workspace")
      const query = `location%5Bdirectory%5D=${encodeURIComponent(dir)}`
      const file = join(dir, "Android.txt")
      const text = "Привет из Android\nOpenCode Desktop\n"
      await Bun.write(file, text)
      const stream = await events(api)
      try {
        await checkCatalog(api, stream)
        const changes = async () => (await (await request(api, `vcs/diff?${query}&mode=working`)).json()).data
        expect(await changes()).toEqual([])
        expect(existsSync(join(dir, ".git"))).toBe(false)
        expect((await request(api, `vcs/init?${query}`, undefined, "POST")).status).toBe(204)
        const info = await (await request(api, `vcs?${query}`)).json()
        if (!info.data.provider) await stream.next("vcs.branch.updated")
        const diff = await changes()
        expect(diff).toHaveLength(1)
        expect(diff[0].file).toBe("Android.txt")
        expect(diff[0].patch).toContain("+Привет из Android")
        // Another client that had the same empty state open now sees a conflict.
        // A fresh read of this location confirms Git without another write.
        const conflict = await fetch(`${api.url}/api/vcs/init?${query}`, {
          method: "POST",
          headers: { ...auth(api), "content-type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(18000),
        })
        expect(conflict.status).toBe(409)
        await conflict.arrayBuffer()
        expect((await (await request(api, `vcs?${query}`)).json()).data.provider).toBe("git")
        expect(await Bun.file(file).text()).toBe(text)
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 60000)
