import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { desktop, portableTarZstLib, portableTarZstManifest } from "../scripts/desktop"
import { root } from "../scripts/native"

const runeRoot = join(root, "upstream/rune")
const rune = relative(desktop, runeRoot).replaceAll("\\", "/")
const crate = join(root, "upstream/opencode/packages/desktop/crates/tar-zst")
const manifest = readFileSync(join(crate, "Cargo.toml"), "utf8")
const lib = readFileSync(join(crate, "src/lib.rs"), "utf8")

test("portable tar-zst activates the original feature and Android-only Rune dependencies", () => {
  const generated = Bun.TOML.parse(portableTarZstManifest(manifest, rune)) as {
    features: Record<string, string[]>
    dependencies: Record<string, unknown>
    target: Record<string, { dependencies: Record<string, { path: string; optional: boolean }> }>
  }
  expect(generated.features.default).toEqual(["tar-zst"])
  expect(generated.features["tar-zst"]).toEqual(["dep:rune-zstd", "dep:rune-unicode"])
  // The host continues to re-export the same upstream dependency.
  expect(generated.dependencies["rune-update"]).toEqual({ workspace: true, features: ["tar-zst"] })
  expect(generated.dependencies["rune-unicode"]).toBeUndefined()
  expect(generated.dependencies["rune-zstd"]).toBeUndefined()
  const android = generated.target['cfg(target_os = "android")']!.dependencies
  expect(Object.keys(android).sort()).toEqual(["rune-unicode", "rune-zstd"])
  for (const name of ["rune-unicode", "rune-zstd"]) {
    expect(android[name]!.optional).toBe(true)
    const real = resolve(desktop, "crates/tar-zst", android[name]!.path)
    expect(real).toBe(join(runeRoot, "crates", name))
    expect(existsSync(join(real, "Cargo.toml"))).toBe(true)
  }
})

test("Android keeps both original pinned Rune modules and the desktop re-export", () => {
  const generated = portableTarZstLib(lib, rune)
  expect(generated).toContain('#[cfg(not(target_os = "android"))]\npub use rune_update::tar_zst::*;')
  expect(generated).toContain('#[cfg(target_os = "android")]\npub use portable::*;')
  for (const [module, declaration] of [
    ["path_confinement.rs", "pub(crate) mod path_confinement;"],
    ["tar_zst/mod.rs", "mod portable;"],
  ]) {
    const path = `../../../${rune}/crates/rune-update/src/${module}`
    expect(generated).toContain(`#[cfg(target_os = "android")]\n#[path = "${path}"]\n${declaration}`)
    const actual = resolve(desktop, "crates/tar-zst/src", path)
    expect(actual).toBe(join(runeRoot, "crates/rune-update/src", module!))
    expect(existsSync(actual)).toBe(true)
  }
  // The source is not synthesized or relaxed: Rune still owns confinement,
  // Unicode folding, and its original shared archive path bounds.
  const source = readFileSync(join(runeRoot, "crates/rune-update/src/path_confinement.rs"), "utf8")
  for (const original of ["rune_unicode::to_nfd", 'cfg(all(unix, feature = "tar-zst"))',
    "validate_on_disk_symlink_chain", "MAX_REL_PATH_BYTES", "MAX_REL_PATH_DEPTH"]) {
    expect(source).toContain(original)
  }
})

test("portable tar-zst fails closed if the upstream manifest or re-export drifts", () => {
  expect(() => portableTarZstManifest(manifest + "\n[features]\n", rune)).toThrow()
  expect(() => portableTarZstManifest(manifest.replace('features = ["tar-zst"]', "features = []"), rune)).toThrow()
  expect(() => portableTarZstLib(lib + "\npub use rune_update::tar_zst::*;", rune)).toThrow()
  expect(() => portableTarZstLib(lib.replace("pub use rune_update::tar_zst::*;", ""), rune)).toThrow()
})
