import { test } from "bun:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, renameSync, rmSync } from "node:fs"
import path, { join } from "node:path"
import { configReferenceWatch, referenceWatchHelpers } from "../scripts/config-reference-watch"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { events, request } from "./chat-client"

test("config reference adapter rejects missing or ambiguous upstream hooks", async () => {
  const dist = join(import.meta.dir, "../node_modules/@opencode/core/dist")
  const entry = await Bun.file(join(dist, "config.js")).text()
  const chunk = entry.match(/exports_config\s*\} from "(\.\/chunks\/[\w-]+\.js)"/)?.[1]
  assert.ok(chunk)
  const source = await Bun.file(join(dist, chunk)).text()
  const patched = configReferenceWatch(source)
  assert.throws(() => configReferenceWatch(patched), /Review OpenCode/)
  assert.throws(() => configReferenceWatch(source + source), /Review OpenCode/)
})

test("bundled service follows edits, replacement and retargeting of a global {file:shell.txt}", async () => {
  const home = mkdtempSync(join(scratch, "ocm-config-ref-"))
  const directory = join(home, "projects/Workspace")
  const route = `config?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const settings = join(home, "config/opencode.json")
  const shell = join(home, "config/shell.txt")
  const nested = join(home, "config/Профили/shell.txt")
  try {
    await Bun.write(join(directory, "opencode.json"), JSON.stringify({ shell: "project-disabled" }))
    await Bun.write(shell, "first\n")
    await Bun.write(settings, JSON.stringify({ shell: "{file:shell.txt}" }))
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const read = async () => {
        const entries = (await (await request(api, route)).json()) as { info?: { shell?: string } }[]
        const shells = entries.map((entry) => entry.info?.shell)
        assert.ok(!shells.includes("project-disabled"))
        return shells.findLast((value) => value !== undefined)
      }
      assert.equal(await read(), "first")
      const stream = await events({ ...api, timeout: 10000 })
      try {
        // Other open locations can publish the same event before this one reloads.
        const changed = async (expected: string) => {
          for (let i = 0; i < 12; i++) {
            await stream.next("config.updated")
            if ((await read()) === expected) return
          }
          assert.equal(await read(), expected)
        }
        // A startup reload could mask one missed write. Require two independent saves.
        await Bun.write(shell, "second\n")
        await changed("second")
        await Bun.write(shell + ".new", "third\n")
        renameSync(shell + ".new", shell)
        await changed("third")

        await Bun.write(nested, "fourth")
        await Bun.write(settings, JSON.stringify({ shell: "{file:Профили/shell.txt}" }))
        await changed("fourth")
        await Bun.write(nested, "пятый\n")
        await changed("пятый")
        rmSync(nested)
        await changed("")
        await Bun.write(nested, "restored")
        await changed("restored")
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)


// A mobile entries watch is non-recursive and ENOENT stops a leaf-parent
// subscription. Creation/replacement of the directory itself must restore the
// reference watch without a restart or an unrelated config save.
async function referenceParentScenario(replaceAncestor: boolean) {
  const home = mkdtempSync(join(scratch, "ocm-config-ref-parent-"))
  const directory = join(home, "projects/Workspace")
  const secondDirectory = join(home, "projects/Second")
  const route = (dir: string) => `config?location%5Bdirectory%5D=${encodeURIComponent(dir)}`
  const settings = join(home, "config/opencode.json")
  const ancestor = join(home, "config/late")
  const parent = join(ancestor, "nested")
  const leaf = join(parent, "shell.txt")
  const old = join(home, "config/old")
  const replacement = join(home, "config/replacement")
  const otherLeaf = join(home, "config/retarget/new/shell.txt")
  try {
    await Bun.write(join(directory, "fixture.txt"), "synthetic directory")
    await Bun.write(join(secondDirectory, "fixture.txt"), "second synthetic directory")
    await Bun.write(settings, JSON.stringify({ shell: "{file:late/nested/shell.txt}" }))
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const readOne = async (dir: string) => {
        const entries = (await (await request(api, route(dir))).json()) as { info?: { shell?: string } }[]
        return entries.map((entry) => entry.info?.shell).findLast((value) => value !== undefined)
      }
      const read = () => Promise.all([readOne(directory), readOne(secondDirectory)])
      const changed = async (expected: string, label: string) => {
        const deadline = Date.now() + 5000
        let actual: (string | undefined)[] = []
        do {
          actual = await read()
          if (actual.every((value) => value === expected)) return
          await Bun.sleep(100)
        } while (Date.now() < deadline)
        assert.deepEqual(actual, [expected, expected], label)
      }
      assert.deepEqual(await read(), ["", ""])
      // Allow the initial watcher readiness rescan to settle before creating
      // any ancestor, so a startup rescan cannot accidentally pass the gate.
      await Bun.sleep(750)
      assert.deepEqual(await read(), ["", ""])
      await Bun.write(leaf, "created")
      await changed("created", "Missing ancestor creation must reload the reference")

      if (replaceAncestor) {
        // Rename the whole directory out of the selected path, then recreate.
        renameSync(ancestor, old)
        await changed("", "Deleting the referenced ancestor must clear the value")
        await Bun.write(leaf, "recreated")
        await changed("recreated", "Recreated descendant must reload without a config edit")
        await Bun.write(leaf, "recreated-edited")
        await changed("recreated-edited", "Recreated descendant must have a live leaf watch")

        // Prepare a complete replacement outside the referenced path. Both
        // renames can land inside one reload debounce interval.
        await Bun.write(join(replacement, "nested/shell.txt"), "replacement")
        renameSync(ancestor, old + "-second")
        renameSync(replacement, ancestor)
        await changed("replacement", "Rapid same-path ancestor replacement must reload")
      } else {
        rmSync(leaf)
        await changed("", "Deleting the referenced file must clear the value")
        await Bun.write(leaf, "recreated")
        await changed("recreated", "Recreated referenced file must reload")
        await Bun.write(leaf + ".new", "replacement")
        renameSync(leaf + ".new", leaf)
        await changed("replacement", "Atomic leaf replacement must reload")
      }
      await Bun.write(leaf, "replacement-edited")
      await changed("replacement-edited", "Replacement leaf edit must reload (not the retired inode)")
      await Bun.write(leaf, "replacement-edited-again")
      await changed("replacement-edited-again", "Replacement watcher must remain attached")

      await Bun.write(settings, JSON.stringify({ shell: "{file:retarget/new/shell.txt}" }))
      await changed("", "Retarget to missing ancestor must clear previous value")
      await Bun.write(leaf, "stale")
      await Bun.sleep(350)
      assert.deepEqual(await read(), ["", ""])
      await Bun.write(otherLeaf, "new-target")
      await changed("new-target", "Creation under the new reference must reload")
      await Bun.write(otherLeaf, "new-target-edited")
      await changed("new-target-edited", "Retargeted leaf watch must remain live")
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

test("bundled service reattaches global file references after ancestor creation and leaf replacement",
  () => referenceParentScenario(false), 85000)

// Windows Bun fs.watch holds a directory handle that rejects rename of a
// watched ancestor (EPERM until the handle closes). Do not count this as an
// Android runtime pass: exercise real ancestor replacement on non-Windows,
// and exercise its identity/retirement mechanics with deterministic mocks below.
test.skipIf(process.platform === "win32")("bundled service reattaches global references after directory replacement",
  () => referenceParentScenario(true), 85000)


type WatchTarget = {
  path: string
  type: "entries"
  names: string[]
  ocmReference: { root: string; identity: string }
}
type WatchUpdate = { path: string; type: "update" }

function mockReferenceWatches() {
  const root = path.resolve(scratch, "mock-global-config")
  const dirs = new Map<string, { ino: bigint; symlink?: boolean; real?: string }>()
  const opened: {
    parent: string
    closed: number
    fire: (file?: string) => void
    fail: () => void
  }[] = []
  const inspected: string[] = []
  const resolved: string[] = []
  const rootInode = { ino: 1n }
  dirs.set(root, rootInode)
  let afterOpen: (() => void) | undefined
  // Execute the exact static helper text inserted into the pinned chunk with
  // fake filesystem metadata/callbacks. No real path watches or file reads.
  const helpers = new Function(
    "path", "ocmReferenceLstat", "ocmReferenceRealpath", "ocmReferenceFsWatch",
    referenceWatchHelpers + "\nreturn { ocmConfigReferenceEdges, ocmReferenceInputs, ocmReferencePlan, ocmReferenceAttach, ocmReferenceWait };",
  )(
    path,
    (file: string) => {
      inspected.push(file)
      const dir = dirs.get(file)
      if (!dir) throw Error("missing directory")
      return { dev: 1n, ino: dir.ino, birthtimeNs: 10n,
        isDirectory: () => !dir.symlink, isSymbolicLink: () => !!dir.symlink }
    },
    (file: string) => {
      resolved.push(file)
      return dirs.get(file)?.real ?? file
    },
    (parent: string, options: { recursive: boolean }, callback: (event: string, file?: string) => void) => {
      assert.deepEqual(options, { recursive: false })
      let error: (() => void) | undefined
      const handle = { parent, closed: 0, fire: (file?: string) => callback("change", file), fail: () => error?.() }
      opened.push(handle)
      afterOpen?.()
      return { close: () => { handle.closed++ }, on: (event: string, listener: () => void) => {
        assert.equal(event, "error"); error = listener
      } }
    },
  ) as {
    ocmConfigReferenceEdges(root: string, files: string[], discoveryNames: string[]): string[]
    ocmReferenceInputs(upstream: (file: string) => boolean, edges: string[]): (file: string) => boolean
    ocmReferencePlan(plan: Map<string, WatchTarget>, sources: { global: string; ocmReferenceEdges: string[] }): void
    ocmReferenceAttach(target: WatchTarget, emit: (update: WatchUpdate) => void, end: () => void): (() => void) | "limit" | undefined
    ocmReferenceWait(wake: () => void): (() => void) | undefined
  }
  const plan = (edges: string[]) => {
    const targets = new Map<string, WatchTarget>()
    helpers.ocmReferencePlan(targets, { global: root, ocmReferenceEdges: edges })
    return [...targets.values()]
  }
  return { root, dirs, inspected, resolved, opened, helpers, plan, afterOpen: (fn: () => void) => { afterOpen = fn } }
}

test("reference edges are exact, root confined, bounded, and preserve upstream input matching", () => {
  const m = mockReferenceWatches()
  const top = join(m.root, "late")
  const parent = join(top, "nested")
  const file = join(parent, "shell.txt")
  const outside = path.resolve(m.root, "..", "outside.txt")
  const existing = join(m.root, "opencode.json")
  const edges = m.helpers.ocmConfigReferenceEdges(m.root, [file, file, outside, existing], ["opencode.json"])
  assert.deepEqual(edges, [top, parent, file])
  const inputs = m.helpers.ocmReferenceInputs((candidate) => candidate === existing, edges)
  assert.ok([top, parent, file, existing].every(inputs))
  assert.ok([join(top, "unrelated"), join(m.root, "sibling"), outside].every((candidate) => !inputs(candidate)))
  assert.deepEqual(m.plan(edges).map(({ path, names }) => ({ path, names })), [{ path: m.root, names: ["late"] }])
  m.dirs.set(top, { ino: 2n })
  m.dirs.set(parent, { ino: 3n })
  assert.deepEqual(m.plan(edges).map(({ path, names }) => ({ path, names })), [
    { path: m.root, names: ["late"] }, { path: top, names: ["nested"] }, { path: parent, names: ["shell.txt"] },
  ])
  const full = m.helpers.ocmConfigReferenceEdges(m.root,
    Array.from({ length: 70 }, (_, i) => join(m.root, "f" + i)), [])
  assert.equal(full.length, 64)
  const oneDeep = join(m.root, ...Array.from({ length: 65 }, (_, i) => "d" + i))
  assert.deepEqual(m.helpers.ocmConfigReferenceEdges(m.root, [oneDeep, file], []), edges)
  // Never resolve a symlink component or add a watcher through it.
  m.dirs.set(top, { ino: 2n, symlink: true, real: outside })
  m.resolved.length = 0
  assert.deepEqual(m.plan(edges).map((target) => target.path), [m.root])
  assert.ok(!m.resolved.includes(top) && !m.resolved.includes(parent))
  m.dirs.set(top, { ino: 2n, real: outside })
  assert.deepEqual(m.plan(edges).map((target) => target.path), [m.root])
  assert.ok(!m.inspected.includes(outside))
})

test("extra reference watches share verified parents, retire stale identities and close on last detach", () => {
  const m = mockReferenceWatches()
  const parent = join(m.root, "late")
  const file = join(parent, "shell.txt")
  m.dirs.set(parent, { ino: 2n })
  const edge = [parent, file]
  const target = m.plan(edge).find((entry) => entry.path === parent)!
  const a: WatchUpdate[] = [], b: WatchUpdate[] = []
  let ended = 0
  const stopA = m.helpers.ocmReferenceAttach(target, (update) => a.push(update), () => ended++)
  const stopB = m.helpers.ocmReferenceAttach({ ...target, names: ["other.txt"] }, (update) => b.push(update), () => ended++)
  assert.equal(typeof stopA, "function")
  assert.equal(typeof stopB, "function")
  if (typeof stopA !== "function" || typeof stopB !== "function") throw Error("attach failed")
  assert.equal(m.opened.length, 1)
  m.opened[0].fire("not-a-reference.txt")
  assert.equal(a.length + b.length, 0)
  m.opened[0].fire("shell.txt")
  assert.deepEqual(a, [{ path: file, type: "update" }])
  assert.equal(b.length, 0)
  m.opened[0].fire("other.txt")
  assert.deepEqual(b, [{ path: join(parent, "other.txt"), type: "update" }])
  stopB()
  assert.equal(m.opened[0].closed, 0)

  // A new inode at the same path forces a new key and native subscription;
  // the previous owner's late detach cannot close or deliver to the new one.
  m.dirs.set(parent, { ino: 3n })
  const next = m.plan(edge).find((entry) => entry.path === parent)!
  assert.notEqual(next.ocmReference.identity, target.ocmReference.identity)
  const c: WatchUpdate[] = []
  const stopC = m.helpers.ocmReferenceAttach(next, (update) => c.push(update), () => ended++)
  if (typeof stopC !== "function") throw Error("replacement attach failed")
  assert.equal(m.opened.length, 2)
  assert.equal(m.opened[0].closed, 1)
  assert.equal(ended, 1)
  assert.equal(a.length, 2) // one known-input retirement event
  m.opened[0].fire("shell.txt")
  assert.equal(a.length, 2)
  stopA()
  assert.equal(m.opened[1].closed, 0)
  m.opened[1].fire("shell.txt")
  assert.deepEqual(c, [{ path: file, type: "update" }])
  stopC()
  assert.equal(m.opened[1].closed, 1)
})

test("extra reference aggregate cap and post-open identity guard fail closed", async () => {
  const m = mockReferenceWatches()
  const files = Array.from({ length: 64 }, (_, i) => join(m.root, "f" + i))
  const [big] = m.plan(files)
  const stop = m.helpers.ocmReferenceAttach(big, () => {}, () => {})
  if (typeof stop !== "function") throw Error("large attach failed")
  const extra = { ...big, names: ["extra"] }
  assert.equal(m.helpers.ocmReferenceAttach(extra, () => {}, () => {}), "limit")
  assert.equal(m.opened.length, 1)
  let wake = 0
  const waits = Array.from({ length: 64 }, () => m.helpers.ocmReferenceWait(() => wake++))
  assert.ok(waits.every((release) => typeof release === "function"))
  assert.equal(m.helpers.ocmReferenceWait(() => wake++), undefined)
  waits[0]?.()
  assert.equal(wake, 0)
  stop()
  await Promise.resolve()
  assert.equal(wake, 63)
  assert.equal(m.opened[0].closed, 1)
  const newStop = m.helpers.ocmReferenceAttach(extra, () => {}, () => {})
  if (typeof newStop !== "function") throw Error("capacity did not release")
  newStop()

  const parent = join(m.root, "late")
  m.dirs.set(parent, { ino: 2n })
  const target = m.plan([parent, join(parent, "file")]).find((entry) => entry.path === parent)!
  // Simulate replacing the parent with a link while watch(path) opens.
  m.afterOpen(() => m.dirs.set(parent, { ino: 3n, symlink: true, real: path.resolve(m.root, "..") }))
  let events = 0
  assert.equal(m.helpers.ocmReferenceAttach(target, () => events++, () => {}), undefined)
  assert.equal(m.opened.at(-1)?.closed, 1)
  m.opened.at(-1)?.fire("file")
  assert.equal(events, 0)
  assert.deepEqual(m.plan([parent, join(parent, "file")]).map((entry) => entry.path), [m.root])
})


test("bundled service keeps both locations live when a full-capacity reference set is retargeted", async () => {
  const home = mkdtempSync(join(scratch, "ocm-config-ref-capacity-"))
  const dirs = [join(home, "projects/One"), join(home, "projects/Two")]
  const settings = join(home, "config/opencode.json")
  const files = (prefix: string) => Array.from({ length: 64 }, (_, i) => prefix + i + ".txt")
  const left = files("old"), right = files("new")
  const ref = (names: string[]) => JSON.stringify({ shell: names.map((name) => "{file:" + name + "}").join("") })
  try {
    for (const dir of dirs) await Bun.write(join(dir, "fixture.txt"), "synthetic directory")
    for (const name of [...left, ...right])
      await Bun.write(join(home, "config", name), name === left[0] ? "old" : name === right[0] ? "new" : "")
    await Bun.write(settings, ref(left))
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const read = () => Promise.all(dirs.map(async (directory) => {
        const route = "config?location%5Bdirectory%5D=" + encodeURIComponent(directory)
        const entries = (await (await request(api, route)).json()) as { info?: { shell?: string } }[]
        return entries.map((entry) => entry.info?.shell).findLast((value) => value !== undefined)
      }))
      const changed = async (expected: string) => {
        const deadline = Date.now() + 5000
        let actual: (string | undefined)[] = []
        do {
          actual = await read()
          if (actual.every((value) => value === expected)) return
          await Bun.sleep(100)
        } while (Date.now() < deadline)
        assert.deepEqual(actual, [expected, expected], "Both locations must share the live reference watcher")
      }
      assert.deepEqual(await read(), ["old", "old"])
      await Bun.sleep(750)
      await Bun.write(settings, ref(right))
      await changed("new")
      await Bun.write(join(home, "config", right[0]), "new-edited")
      await changed("new-edited")
      // Repeated change after both old location subscriptions retired.
      await Bun.write(join(home, "config", right[0]), "new-edited-again")
      await changed("new-edited-again")
      await Bun.write(join(home, "config", left[0]), "stale")
      await Bun.sleep(350)
      assert.deepEqual(await read(), ["new-edited-again", "new-edited-again"])
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 45000)
