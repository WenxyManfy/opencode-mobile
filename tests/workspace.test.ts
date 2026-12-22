import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { scratch } from "../scripts/tools"
import { workspace, type FileCommand } from "../runtime/workspace"

let home: string
let root: string
beforeEach(() => {
  home = mkdtempSync(join(scratch, "workspace-test-"))
  root = join(home, "Workspace")
  mkdirSync(root)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const run = (op: string, path: string, args: Partial<FileCommand> = {}) =>
  workspace(root, { op, path, ...args })

test("nested directories, dotfiles, rename and nonrecursive deletion", async () => {
  await run("mkdir", "проект")
  await run("mkdir", "проект/код")
  const path = "проект/код/.config.json"
  await run("save", path, { id: "new", text: "{}" })
  expect(await run("files", "проект/код")).toMatchObject({ items: [{ name: ".config.json", folder: false }] })
  await expect(run("remove", "проект/код", { folder: true })).rejects.toThrow("пустую")
  await expect(run("remove", path, { folder: true })).rejects.toThrow()
  await run("rename", path, { name: "main.json", folder: false })
  await run("rename", "проект/код", { name: "src", folder: true })
  expect(await run("read", "проект/src/main.json")).toMatchObject({ text: "{}" })
  await run("remove", "проект/src/main.json", { folder: false })
  await run("remove", "проект/src", { folder: true })
  expect(await run("files", "проект")).toMatchObject({ total: 0 })
})

test("all pages are reachable and folders precede files", async () => {
  for (let i = 0; i < 170; i++) writeFileSync(join(root, String(i)), "")
  await run("mkdir", "z")
  const first = await run("files", "")
  if (!("items" in first)) throw Error("listing expected")
  expect(first.items[0]).toEqual({ name: "z", folder: true })
  const rest = await run("files", "", { offset: first.items.length })
  if (!("items" in rest)) throw Error("listing expected")
  expect(new Set([...first.items, ...rest.items].map((entry) => entry.name)).size).toBe(171)
})

test("traversal, absolute paths, links and unsupported names stay outside the browser", async () => {
  writeFileSync(join(home, "secret"), "safe")
  symlinkSync(home, join(root, "outside"), "junction")
  for (const path of [
    "../secret",
    "C:/secret",
    "/secret",
    "foo//secret",
    "foo/../secret",
    "..\\secret",
    "outside/secret",
    "a:b",
    "nul.txt",
    "a.",
  ]) {
    await expect(run("read", path)).rejects.toThrow()
    await expect(run("save", path, { id: "new", text: "replaced" })).rejects.toThrow()
    await expect(run("remove", path, { folder: false })).rejects.toThrow()
  }
  await expect(run("files", "outside")).rejects.toThrow()
  await expect(run("rename", "outside", { folder: true, name: "in" })).rejects.toThrow()
  await expect(run("mkdir", "outside/hole")).rejects.toThrow()
  expect(await run("files", "")).toMatchObject({ total: 0, skipped: 1 })
  expect(readFileSync(join(home, "secret"), "utf8")).toBe("safe")
})

test("UTF-8, byte limit, BOM, concurrent edits and collision protection", async () => {
  writeFileSync(join(root, "doc"), "\ufeffтекст\r\n")
  const original = await run("read", "doc")
  if (!("revision" in original)) throw Error("file expected")
  expect(original.text).toBe("текст\r\n")
  const edit = { id: "edit", text: "обновлён", revision: original.revision }
  await run("save", "doc", edit)
  expect(readFileSync(join(root, "doc"), "utf8")).toBe("\ufeffобновлён")
  writeFileSync(join(root, "doc"), "from shell")
  await expect(run("save", "doc", edit)).rejects.toThrow("изменился")
  await expect(run("save", "doc", { id: "new", text: "" })).rejects.toThrow("занято")
  await run("save", "other", { id: "new", text: "а".repeat(65536) })
  await expect(run("rename", "other", { folder: false, name: "doc" })).rejects.toThrow("занято")
  await expect(run("rename", "other", { folder: false, name: "../back" })).rejects.toThrow()
  await expect(run("save", "big", { id: "new", text: "а".repeat(65537) })).rejects.toThrow()
  expect(readFileSync(join(root, "doc"), "utf8")).toBe("from shell")
  for (const bytes of [Buffer.from([0xff]), Buffer.from([65, 0]), Buffer.alloc(131073, 65)]) {
    writeFileSync(join(root, "bad"), bytes)
    await expect(run("read", "bad")).rejects.toThrow()
  }
})
