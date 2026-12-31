import assert from "node:assert/strict"
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from "node:path"
import { android, llvm, root, target } from "./native"
import { dirs, ensure, run, work } from "./tools"
import versions from "../versions.json"

export const publicReaderOpen = "https://reader.opencodemobile.invalid/open"
export const publicReaderLibrary = "libocm_public_reader.so"
export const publicReaderNotice = "PublicReader.txt"

const workspace = join(root, "android/public-reader")
const manifest = join(workspace, "Cargo.toml")
const safeFeatures = ["_ring", "_rustls", "_tls", "rustls", "rustls-no-provider", "rustls-webpki-roots"]

type CargoPackage = {
  id: string
  name: string
  version: string
  source: string | null
  manifest_path: string
  license: string | null
  license_file: string | null
}
type CargoGraph = {
  workspace_root: string
  workspace_members: string[]
  packages: CargoPackage[]
  resolve: { root: string | null; nodes: { id: string; features: string[] }[] } | null
}

// This MUST be the isolated locked reader crate, not the Desktop Cargo graph.
// Exact features fail closed: automatic compression/cookies in ureq can
// transform headers/body before the broker verifies them.
export function checkPublicReaderGraph(value: CargoGraph, expectedWorkspace = workspace) {
  assert.equal(resolve(value.workspace_root), resolve(expectedWorkspace), "Reader must use its standalone Cargo workspace")
  const graph = value.resolve
  assert.ok(graph && graph.root, "Missing reader dependency graph")
  assert.deepEqual(value.workspace_members, [graph.root], "Reader workspace is not isolated")
  const owner = value.packages.filter((p) => p.id === graph.root)
  assert.equal(owner.length, 1)
  assert.equal(owner[0].name, "ocmobile-public-reader")
  assert.equal(resolve(owner[0].manifest_path), join(resolve(expectedWorkspace), "Cargo.toml"))
  const readers = value.packages.filter((p) => p.name === "ureq")
  assert.equal(readers.length, 1, "Review reader transport versions")
  assert.equal(readers[0].version, "3.5.0")
  const nodes = graph.nodes.filter((n) => n.id === readers[0].id)
  assert.equal(nodes.length, 1, "Missing reader transport")
  assert.deepEqual([...nodes[0].features].sort(), [...safeFeatures].sort(), "Unsafe reader transport feature unification")
  assert.equal(new Set(graph.nodes.map((n) => n.id)).size, graph.nodes.length, "Duplicate dependency graph node")
  return graph
}

export function publicReaderMetadata(): CargoGraph {
  const value = JSON.parse(run([
    "cargo", "+" + versions.rust, "metadata", "--locked", "--offline",
    "--filter-platform", target, "--manifest-path", manifest, "--format-version", "1",
  ], workspace)) as CargoGraph
  checkPublicReaderGraph(value)
  return value
}

const registrySource = "registry+https://github.com/rust-lang/crates.io-index"
const maxLicense = 256 * 1024
const maxNotices = 2 * 1024 * 1024

function within(parent: string, child: string) {
  const rel = relative(parent, child)
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}
function licenseText(path: string, parent: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxLicense, "Unexpected reader license file")
  assert.ok(within(realpathSync(parent), realpathSync(path)), "Reader license escapes package")
  return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path))
}

// Include complete license texts for the standalone graph, not just SPDX names.
// Only read bounded LICENSE/NOTICE/COPYING files at the verified package root;
// the local browser-policy crate uses the pinned Desktop MIT license.
export function publicReaderNotices(value: CargoGraph, cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo")) {
  const graph = checkPublicReaderGraph(value)
  const registry = realpathSync(join(cargoHome, "registry", "src"))
  const nodeIds = new Set(graph.nodes.map((n) => n.id))
  const packages = value.packages.filter((p) => nodeIds.has(p.id))
  assert.equal(packages.length, nodeIds.size)
  const sections = ["OpenCode Mobile public page text reader\nStandalone locked Rust transport; local application component.\nThird-party license notices:\n"]
  for (const p of packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) {
    if (p.id === graph.root) continue
    const dir = dirname(p.manifest_path)
    assert.ok(p.license || p.license_file, "Missing reader dependency license")
    sections.push("\n=== " + p.name + " " + p.version + " (" + (p.license ?? "license file") + ") ===\n")
    if (p.name === "browser-policy" && p.source === null) {
      const expected = join(root, "upstream/opencode/packages/desktop/crates/browser-policy")
      assert.equal(realpathSync(dir), realpathSync(expected), "Unexpected reader policy crate")
      const desktop = join(root, "upstream/opencode/packages/desktop")
      sections.push(licenseText(join(desktop, "LICENSE"), desktop))
      continue
    }
    assert.equal(p.source, registrySource, "Unexpected reader dependency source")
    const actual = realpathSync(dir)
    assert.ok(within(registry, actual) && basename(actual) === p.name + "-" + p.version, "Reader dependency outside Cargo registry")
    const names = new Set(readdirSync(actual).filter((name) => /^(LICENSE|COPYING|NOTICE)([-._].*)?$/i.test(name)))
    if (p.license_file) {
      assert.equal(basename(p.license_file), p.license_file, "Review nonlocal reader license path")
      names.add(p.license_file)
    }
    assert.ok(names.size > 0 && names.size <= 16, "Missing or unexpected reader license files")
    for (const name of [...names].sort()) {
      sections.push("\n--- " + name + " ---\n" + licenseText(join(actual, name), actual))
    }
  }
  const notice = sections.join("\n")
  assert.ok(Buffer.byteLength(notice) <= maxNotices, "Reader notices exceed bound")
  return notice
}

export function buildPublicReader() {
  const graph = publicReaderMetadata()
  const notice = publicReaderNotices(graph)
  const nativeTarget = join(root, "target/public-reader-android")
  const binary = join(nativeTarget, target, "release", "public-reader")
  const clang = join(llvm, "clang.exe")
  const arch = "--target=" + target + android.min
  ensure([manifest, join(workspace, "Cargo.lock"), clang, join(llvm, "llvm-ar.exe")])
  // Explicit separate target dir/workspace and the reviewed Android NDK flags.
  // Never cargo install, allow a network fetch, or inherit a feature flag.
  const env: Record<string, string | undefined> = {
    ...process.env,
    CARGO_NET_OFFLINE: "true",
    CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: clang,
    CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS:
      "-Clink-arg=" + arch + " -Clink-arg=-Wl,-z,max-page-size=16384 -Clink-arg=-Wl,-z,defs -Cstrip=symbols",
    CC_aarch64_linux_android: clang,
    CFLAGS_aarch64_linux_android: arch,
    AR_aarch64_linux_android: join(llvm, "llvm-ar.exe"),
  }
  delete env.RUSTFLAGS
  delete env.CARGO_ENCODED_RUSTFLAGS
  const p = Bun.spawnSync([
    "cargo", "+" + versions.rust, "build", "--locked", "--offline", "--release",
    "--manifest-path", manifest, "--bin", "public-reader", "--target", target,
    "--target-dir", nativeTarget, "--jobs", "2",
  ], { cwd: workspace, env, stdout: "pipe", stderr: "pipe", maxBuffer: 8 << 20 })
  if (!p.success) throw Error("Standalone public reader build failed: " + p.stderr.toString().slice(-2400))
  ensure([binary])
  const file = join(work, publicReaderNotice)
  dirs(work)
  writeFileSync(file, notice, "utf8")
  console.log("Public reader: isolated locked HTTPS-only executable built")
  return { binary, notice: file }
}

// One fixed internal marker, never a user URL or text. All ordinary Rune openUrl
// behavior and the separate offline HTML preview remain unchanged.
export function wirePublicReaderOpen(source: string) {
  const anchor = "fun openUrl(url: String): String? {"
  if (source.split(anchor).length !== 2 || source.includes(publicReaderOpen) ||
      source.includes("dev.ocmobile.app.preview.PublicReaderActivity::class.java"))
    throw Error("Review RuneView.openUrl before adding the public text reader")
  return source.replace(anchor, () => anchor + readerOpenBranch)
}
const readerOpenBranch = `
        if (url == "https://reader.opencodemobile.invalid/open") {
            val activity = findActivity(context) ?: return "public reader has no Activity"
            return try {
                activity.startActivity(Intent(activity, dev.ocmobile.app.preview.PublicReaderActivity::class.java))
                null
            } catch (_: RuntimeException) {
                // No raw address/path/exception enters the log or UI.
                "public text reader unavailable"
            }
        }
`

const readerMenuCallback = `
    fn wire_public_reader(&self, el: El) -> El {
        el.on_press(|s: &mut H, tx: &mut Tx| {
            crate::more_drawer(s, MoreEvent::Close, tx);
            let _ = tx.open_url_redacted("https://reader.opencodemobile.invalid/open");
        })
    }`

const readerMenuItem = `
    // A public HTTPS text reader, separate from the offline HTML preview.
    let reader_label = if opencode_i18n::locale().id() == "ru" { "Публичная страница (только текст)" } else { "Read public page (text only)" };
    list = list.child(ops.wire_public_reader(row().key("narrow-more-public-reader")
        .role("button").label(reader_label).w_full().min_h(44.0)
        .py(4.0).pl(12.0).pr(8.0).gap(8.0).center_y().radius(4.0).hover(p.hover)
        .child(icon(&ic::GLOBE, 16.0).color(p.icon_muted))
        .child(text(reader_label).font(MENU).color(p.text).wrap().grow(1.0).shrink().min_w(0.0))));`

// The phone-layout owner composes these three edits with the existing offline
// preview MoreOps adapter at its single narrow menu patch.
export const publicReaderMenuEdits: [string | RegExp, string][] = [
  ["fn wire_back(&self, el: El) -> El;", "$&\n    fn wire_public_reader(&self, el: El) -> El;"],
  ["impl<H: NarrowHost + 'static> MoreOps for H {", "$&" + readerMenuCallback],
  ["let mut list = col().w_full().gap(2.0).padding(2.0);", "$&" + readerMenuItem],
]

// Assert a specifically named private Activity in the signed manifest.
// Lines below each same-depth component belong to that block only, so another
// Activity's attributes cannot satisfy this component's isolation requirements.
export function checkPrivateActivity(xml: string, name: string, process?: string) {
  const lines = xml.split(/\r?\n/)
  // Android class-name expansion: ".Name" and bare "Name" are both
  // relative to the manifest package. Fully qualified names stay unchanged.
  const packageName = "dev.ocmobile.app.preview"
  const canonical = (value: string | undefined) => value === undefined ? undefined :
    value.startsWith(".") ? packageName + value : value.includes(".") ? value : packageName + "." + value
  const qualified = canonical(name)
  const matches: { block: string[]; attrs: string[] }[] = []
  for (let i = 0; i < lines.length; i++) {
    const start = /^(\s*)E: activity(?:\s|\()/.exec(lines[i])
    if (!start) continue
    let j = i + 1
    while (j < lines.length) {
      const element = /^(\s*)E: /.exec(lines[j])
      if (element && element[1].length <= start[1].length) break
      j++
    }
    const block = lines.slice(i, j)
    const attrs = block.slice(1).filter((line) => /^(\s*)A: /.exec(line)?.[1].length === start[1].length + 2)
    const names = attrs.filter((line) => /A: android:name\(/.test(line))
    if (names.some((line) => canonical(/A: android:name\([^)]+\)="([^"]+)"/.exec(line)?.[1]) === qualified)) {
      assert.equal(names.length, 1, "Ambiguous private Activity name")
      matches.push({ block, attrs })
    }
  }
  assert.equal(matches.length, 1, "Expected exactly one private Activity: " + name)
  for (const line of lines) {
    const alias = /A: android:targetActivity\([^)]+\)="([^"]+)"/.exec(line)?.[1]
    assert.ok(canonical(alias) !== qualified, "Alias exposes private Activity")
  }
  const { block, attrs } = matches[0]
  const direct = (attribute: string) => attrs.filter((line) => line.includes("A: android:" + attribute + "("))
  assert.equal(direct("exported").length, 1)
  assert.match(direct("exported")[0], /android:exported\([^)]+\)=\(type 0x12\)0x0\b/)
  assert.equal(direct("excludeFromRecents").length, 1)
  assert.match(direct("excludeFromRecents")[0], /android:excludeFromRecents\([^)]+\)=\(type 0x12\)0xffffffff\b/)
  assert.doesNotMatch(block.join("\n"), /\bE: intent-filter\b/)
  assert.equal(direct("permission").length, 0)
  const processes = direct("process")
  assert.equal(processes.length, process === undefined ? 0 : 1)
  if (process !== undefined) assert.equal(/A: android:process\([^)]+\)="([^"]+)"/.exec(processes[0])?.[1], process, "Unexpected reader process")
}
export function checkPublicReaderManifest(xml: string) {
  checkPrivateActivity(xml, ".PublicReaderActivity", ":publicreader")
  const cleartext = xml.split(/\r?\n/).filter((line) => line.includes("A: android:usesCleartextTraffic("))
  assert.equal(cleartext.length, 1)
  assert.match(cleartext[0], /android:usesCleartextTraffic\([^)]+\)=\(type 0x12\)0x0\b/)
}
