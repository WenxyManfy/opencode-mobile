import assert from "node:assert/strict"
import { config, events, request, type Endpoint } from "./chat-client"

// Only run against a fresh test profile. Change files outside OpenCode so an API write
// notification cannot make a disabled native watcher look functional.
export async function watchCheck(
  api: Endpoint,
  directory: string,
  write: (file: string, value?: string) => Promise<void>,
  configure: (value: string) => Promise<void>,
  second?: string,
) {
  const name = "Проверка.txt"
  const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const route = `experimental/fs/watch?${query}`
  const stream = await events({ ...api, timeout: api.timeout ? 90000 : 10000 })
  try {
    await write(name, "до\n")
    assert.equal((await request(api, route, { path: name })).status, 204)
    try {
      for (const event of ["change", "unlink"]) {
        await write(name, event === "change" ? "после\n" : undefined)
        for (let i = 0; ; i++) {
          assert.ok(i < 24, `No ${event} for ${name}`)
          const data = await stream.next("filesystem.changed")
          if (
            data.file?.replaceAll("\\", "/") === directory.replaceAll("\\", "/") + "/" + name &&
            data.event === event
          )
            break
        }
        if (event === "change")
          assert.equal(
            await (await request(api, `fs/read/${encodeURIComponent(name)}?${query}`)).text(),
            "после\n",
          )
      }
    } finally {
      assert.equal((await request(api, route, { path: name }, "DELETE")).status, 204)
    }
    console.log("Watch: external UTF-8 edit, readback, unlink and unsubscribe passed")
  } finally {
    stream.close()
  }
  // On software ARM64 the config → command refresh for several open projects
  // can exceed 90 s of host time. Use the same bound as the Android API checks.
  const changes = await events({ ...api, timeout: api.timeout ?? 10000 })
  try {
    const locations = second ? [directory, second] : [directory]
    const commands = async (location: string) =>
      (await request(api, `command?location%5Bdirectory%5D=${encodeURIComponent(location)}`)).text()
    const flag = async () => {
      const entries = (await (await request(api, `config?${query}`)).json()) as {
        info?: { experimental?: { mcp_apps?: boolean } }
      }[]
      return entries.some((entry) => entry.info?.experimental?.mcp_apps === true)
    }
    for (const location of locations) assert.ok(!(await commands(location)).includes("fixturelive"))
    assert.equal(await flag(), false)
    const start = Date.now()
    await configure(
      JSON.stringify({ ...JSON.parse(config), commands: { fixturelive: { template: "Local fixture" } } }),
    )
    // Require an event even if the first GET already sees the new command.
    // A global change emits events for multiple locations; verify each one by GET.
    await changes.next("command.updated")
    console.log(`Config: command.updated after ${Date.now() - start} ms`)
    for (const location of locations) {
      for (let i = 0; i < 12 && !(await commands(location)).includes("fixturelive"); i++)
        await changes.next("command.updated")
      assert.ok((await commands(location)).includes("fixturelive"))
    }
    assert.equal(
      (await request(api, "experimental/config", { experimental: { mcp_apps: true } }, "PATCH")).status,
      204,
    )
    for (let i = 0; i < 12 && !(await flag()); i++) await changes.next("config.updated")
    assert.equal(await flag(), true)
    console.log(`Config: command in ${locations.length} projects and API flag applied without a restart`)
  } finally {
    changes.close()
  }
}
