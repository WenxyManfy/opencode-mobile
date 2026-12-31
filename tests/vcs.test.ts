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

test("Review: a large untracked folder cannot displace a tracked edit from the patch budget", async () => {
  await checkPatchBudget("modified")
}, 60000)

test("Review: a staged file keeps its patch budget before the first commit", async () => {
  await checkPatchBudget("added")
}, 60000)

async function checkPatchBudget(status: "added" | "modified") {
  const home = mkdtempSync(join(scratch, "ocm-budget-"))
  const directory = join(home, "projects", "Workspace")
  const git = (...args: string[]) => {
    const job = Bun.spawnSync(["git", ...args], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    })
    if (!job.success) throw Error(job.stderr.toString())
  }
  try {
    const file = join(directory, "z.ts")
    await Bun.write(file, "export const value = 45\n")
    git("init", "--template=", "-b", "main")
    git("add", "--", "z.ts")
    if (status === "modified") {
      git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "seed")
      await Bun.write(file, "export const value = 46\n")
    }
    const text = "a".repeat(5_100_000) + "\n"
    for (const name of ["1.txt", "2.txt"]) await Bun.write(join(directory, "a", name), text)
    const api = await launch(home)
    try {
      const stream = await events(api)
      await checkCatalog(api, stream).finally(() => stream.close())
      const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}&mode=working`
      const check = async (untracked = "") => {
        const changes: { file: string; patch: string; status: string }[] = (
          await (await request(api, `vcs/diff?${query}${untracked}`)).json()
        ).data
        expect(changes.map((item) => item.file)).toEqual(["a/1.txt", "a/2.txt", "z.ts"])
        expect(changes[0].patch.length).toBeGreaterThan(5_100_000)
        expect(changes[1].patch.length).toBeLessThan(200)
        expect(changes[2].status).toBe(status)
        if (status === "added") {
          expect(changes[2].patch).toContain("+export const value = 45")
        } else {
          expect(changes[2].patch).toContain("-export const value = 45")
          expect(changes[2].patch).toContain("+export const value = 46")
        }
      }
      await check("&untracked=files")
      await check()
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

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
