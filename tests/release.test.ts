import { expect, test } from "bun:test"
import { checkReleaseContents } from "../scripts/check"
import { captureSources } from "../scripts/capture-source"

const entries = ["classes.dex", "assets/server.mjs", "assets/git.json", "assets/versions.json"]

test("gallery distinguishes the release, older revisions and the isolated test copy", () => {
  const apk = "a".repeat(64)
  const prior = { apk: "b".repeat(64) }
  const fixture = { apk: "c".repeat(64) }
  const current = { apk, reference: "session" }
  expect(captureSources(apk, [prior, current])).toEqual({ current: 1, instrumented: 0 })
  expect(captureSources(apk, [current, prior, fixture], fixture.apk)).toEqual({ current: 1, instrumented: 1 })
  expect(() => captureSources(apk, [current], apk)).toThrow()
  expect(() => captureSources(apk, [current], fixture.apk)).toThrow()
  expect(() => captureSources(apk, [fixture], fixture.apk)).toThrow()
  expect(() => captureSources(apk, [current, { ...fixture, reference: "model" }], fixture.apk)).toThrow()
  expect(() => captureSources(apk, [current, { apk: "invalid" }])).toThrow()
})

test("the preview excludes instrumentation and test application flags", () => {
  const flag = (name: string, value: string) => `A: android:${name}(0x0101000f)=(type 0x12)${value}`
  checkReleaseContents(flag("debuggable", "0x0"), entries)
  for (const name of ["debuggable", "testOnly"]) {
    expect(() => checkReleaseContents(flag(name, "0xffffffff"), entries)).toThrow()
  }
  expect(() => checkReleaseContents("E: instrumentation (line=7)", entries)).toThrow()
})

test("no separate fixture DEX, provider settings or signing material ships in the preview", () => {
  for (const file of [
    "classes2.dex",
    "classes.dex",
    "assets/model.json",
    "assets/config/opencode.json",
    "opencode.jsonc",
    "assets/preview.jks",
    "assets/.env",
  ]) {
    expect(() => checkReleaseContents("", [...entries, file])).toThrow()
  }
})
