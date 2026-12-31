import { expect, test } from "bun:test"
import { checkGitSourceEntries, gitSourceEntryNames } from "../scripts/git-sources"

const files = ["android/git.json", "scripts/git-android.ts", ".build/source.zip", "README.txt"]
const entries = ["android/", "scripts/", ".build/", ...files]

// A small, valid ZIP of empty files. Build local and central records independently
// to exercise duplicate/ambiguous names without invoking a tool or writing a file.
function archive(names: readonly string[], localNames = names, orphan?: string) {
  const encoder = new TextEncoder()
  const central = names.map((name) => encoder.encode(name))
  const local = localNames.map((name) => encoder.encode(name))
  const hidden = orphan === undefined ? undefined : encoder.encode(orphan)
  const directory = local.reduce((size, name) => size + 30 + name.length, 0) +
    (hidden === undefined ? 0 : 30 + hidden.length)
  const directorySize = central.reduce((size, name) => size + 46 + name.length, 0)
  const bytes = new ArrayBuffer(directory + directorySize + 22)
  const zip = new DataView(bytes)
  const body = new Uint8Array(bytes)
  let a = 0
  let b = directory
  for (let i = 0; i < central.length; i++) {
    const name = central[i]
    const localName = local[i]
    zip.setUint32(a, 0x04034b50, true)
    zip.setUint16(a + 4, 20, true)
    zip.setUint16(a + 26, localName.length, true)
    body.set(localName, a + 30)
    zip.setUint32(b, 0x02014b50, true)
    zip.setUint16(b + 4, 20, true)
    zip.setUint16(b + 6, 20, true)
    zip.setUint16(b + 28, name.length, true)
    zip.setUint32(b + 42, a, true)
    body.set(name, b + 46)
    a += 30 + localName.length
    b += 46 + name.length
  }
  if (hidden) {
    // No corresponding central entry: the normal ZIP listing stays unchanged.
    zip.setUint32(a, 0x04034b50, true)
    zip.setUint16(a + 4, 20, true)
    zip.setUint16(a + 26, hidden.length, true)
    body.set(hidden, a + 30)
  }
  zip.setUint32(b, 0x06054b50, true)
  zip.setUint16(b + 8, names.length, true)
  zip.setUint16(b + 10, names.length, true)
  zip.setUint32(b + 12, directorySize, true)
  zip.setUint32(b + 16, directory, true)
  return bytes
}

const check = (names: readonly string[]) => checkGitSourceEntries(gitSourceEntryNames(archive(names)), files)

test("source kit accepts exactly the expected files with optional parent directories", () => {
  expect(() => check(files)).not.toThrow()
  expect(() => check(entries)).not.toThrow()
  expect(() => check([...entries].reverse())).not.toThrow()
})

test("source kit rejects missing, additional or duplicate archive entries", () => {
  expect(() => check(entries.filter((name) => name !== "README.txt"))).toThrow()
  for (const name of ["extra.txt", "extra/", "README.txt", "android/"]) {
    expect(() => check([...entries, name])).toThrow()
  }
  expect(() => checkGitSourceEntries(entries, [...files, "README.txt"])).toThrow()
})

test("source kit rejects an unlisted local file record before the central directory", () => {
  expect(() => checkGitSourceEntries(gitSourceEntryNames(archive(entries, entries, "orphan.txt")), files)).toThrow()
})

test("source kit rejects descriptors, inconsistent lengths, encryption and duplicate offsets", () => {
  const change = (mutate: (view: DataView, central: number) => void) => {
    const bytes = archive(entries)
    const view = new DataView(bytes)
    const central = view.getUint32(bytes.byteLength - 6, true)
    mutate(view, central)
    expect(() => gitSourceEntryNames(bytes)).toThrow()
  }
  change((view, central) => view.setUint16(central + 8, 8, true))
  change((view, central) => view.setUint16(central + 8, 1, true))
  change((view, central) => view.setUint32(central + 20, 1, true))
  change((view, central) => view.setUint32(central + 24, 0xffffffff, true))
  change((view) => view.setUint32(18, 1, true))
  change((view, central) => {
    const second = central + 46 + view.getUint16(central + 28, true)
    view.setUint32(second + 42, 0, true)
  })
})

test("source kit rejects filename aliases, control characters and conflicting ZIP headers", () => {
  for (const name of ["./README.txt", "../README.txt", "/README.txt", "scripts\\git-android.ts",
    "README.txt ", "README.txt\nextra.txt", "README.txt\r", "\ufeffREADME.txt"]) {
    expect(() => check(entries.map((entry) => entry === "README.txt" ? name : entry))).toThrow()
  }
  const altered = entries.map((entry) => entry === "README.txt" ? "UNSAFE.txt" : entry)
  expect(() => gitSourceEntryNames(archive(entries, altered))).toThrow()
})
