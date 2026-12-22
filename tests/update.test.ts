import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import versions from "../versions.json"
import { desktopPins, stableTag } from "../scripts/update"

test("updates resolve the exact versions required by the Desktop release", () => {
  const source = (name: string) => readFileSync(`upstream/opencode/${name}`, "utf8")
  expect(
    desktopPins(
      source("packages/desktop/Cargo.toml"),
      source("packages/desktop/rust-toolchain.toml"),
      source("package.json"),
    ),
  ).toEqual({
    rust: versions.rust,
    rune: versions.rune,
    bun: versions.bun,
  })
  expect(() => desktopPins("", "", "{}")).toThrow()
})

test("update selection only admits stable release tags", () => {
  expect(stableTag("2.6.7")).toBe("v2.6.7")
  for (const ref of ["v2.7.0-rc.1", "dev", "v1.0.0/../dev", "v1.0"]) expect(() => stableTag(ref)).toThrow()
})
