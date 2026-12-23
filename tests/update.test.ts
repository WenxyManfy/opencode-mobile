import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import versions from "../versions.json"
import { desktopPins, incrementManifest, stableTag } from "../scripts/update"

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

test("successive update APKs advance beyond the pinned manifest and every prepared build", () => {
  const pinned = '<manifest android:versionCode="5" android:versionName="0.3.0-preview">'
  expect(incrementManifest(pinned, [])).toBe(pinned.replace('"5"', '"6"'))
  expect(incrementManifest(pinned, [3, 10, 9])).toBe(pinned.replace('"5"', '"11"'))
  expect(() => incrementManifest("<manifest>", [8])).toThrow()
  expect(() => incrementManifest(pinned, [2_100_000_000])).toThrow()
})
