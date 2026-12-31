import { test } from "bun:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join, relative } from "node:path"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { checkCatalog, config, events, model, request } from "./chat-client"
import { blockedConfig, instructionCheck } from "./project-client"

function writeSkill(root: string, name: string) {
  const content = `---\nname: ${name}\ndescription: Local fixture\n---\nText only.\n`
  return Bun.write(join(root, name, "SKILL.md"), content)
}

test("project catalogs ignore local definitions while AGENTS.md reaches the model", async () => {
  const home = mkdtempSync(join(scratch, "ocm-project-isolation-"))
  const directory = join(home, "projects/Тестовый проект")
  try {
    const base = JSON.parse(config)
    const agent = { mode: "primary", description: "Fixture agent" }
    // Disabled servers are listed, but never started. The command doesn't exist in this profile.
    const server = { type: "local", disabled: true, command: [join(home, "absent-mcp")] }
    const global = {
      ...base,
      agents: { globalagent: agent },
      commands: { globalcommand: { template: "Fixture text" } },
      mcp: { servers: { globalmcp: server } },
    }
    const project = JSON.stringify({
      ...JSON.parse(blockedConfig),
      agents: { projectagent: agent },
      mcp: { servers: { projectmcp: server } },
      providers: {
        projectprovider: { ...base.providers.mobile, models: { projectmodel: { name: "Project model" } } },
      },
      model: "projectprovider/projectmodel",
      skills: ["extra-skills"],
    })
    await Bun.write(join(home, "config/opencode.json"), JSON.stringify(global))
    await writeSkill(join(home, "config/skills"), "globalskill")
    await Bun.write(join(directory, "opencode.json"), project)
    await Bun.write(join(directory, ".opencode/opencode.json"), project)
    await writeSkill(join(directory, ".opencode/skills"), "projectskill")
    await writeSkill(join(directory, "extra-skills"), "configuredskill")
    await Bun.write(join(directory, "hidden.md"), "OCM-RULE-CONFIG")
    await Bun.write(join(directory, "AGENTS.md"), "OCM-RULE-LOCAL")

    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const stream = await events(api)
      await checkCatalog(api, stream).finally(() => stream.close())
      await instructionCheck(api, directory, "LOCAL")

      const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      const get = async <T>(route: string) => {
        const { location, data } = (await (await request(api, `${route}?${query}`)).json()) as {
          location: { directory: string }
          data: T
        }
        assert.equal(relative(directory, location.directory), "", `${route}: wrong project`)
        return data
      }
      // Require a positive control in each catalog: an empty startup snapshot is not isolation.
      for (const [route, field, control, ...blocked] of [
        ["agent", "id", "globalagent", "projectagent"],
        ["command", "name", "globalcommand", "fixtureblocked"],
        ["mcp", "name", "globalmcp", "projectmcp"],
        ["provider", "id", model.providerID, "projectprovider"],
        ["integration", "id", model.providerID, "projectprovider"],
        ["skill", "id", "globalskill", "projectskill", "configuredskill"],
      ]) {
        const ids = (await get<Record<string, unknown>[]>(route)).map((row) => row[field])
        assert.ok(ids.includes(control), `${route}: missing global entry ${control}`)
        for (const id of blocked) assert.ok(!ids.includes(id), `${route}: exposed project entry ${id}`)
      }
      const models = await get<(typeof model)[]>("model")
      assert.ok(models.some((m) => m.providerID === model.providerID && m.id === model.id))
      assert.ok(!models.some((m) => m.providerID === "projectprovider" || m.id === "projectmodel"))
      const { providerID, id } = await get<typeof model>("model/default")
      assert.deepEqual({ providerID, id }, model)
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 90000)
