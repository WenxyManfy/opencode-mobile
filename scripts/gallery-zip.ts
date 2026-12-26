// Distribute the reviewed gallery independently of the APK, signing key and local build tree.
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { apk, dirs, run, sha } from "./tools"

const version = Bun.argv[2]
assert.match(version, /^\d+\.\d+\.\d+$/, "Pass the archived release version")
const dir = join(dirname(apk), version)
const name = `OpenCode-Mobile-${version}-screenshots.zip`
const output = join(dirname(apk), name)
assert.ok(!existsSync(output), `Gallery already packaged: ${output}`)
run([process.execPath, "scripts/check-archive.ts", version])
const data = await Bun.file(join(dir, "android.json")).json()
const files = new Set(["index.html", "android.json"])
for (const frame of data.captures) {
  files.add(frame.file)
  if (!frame.reference) continue
  files.add(frame.reference.file)
  files.add("compare.html")
}

const temp = mkdtempSync(join(dirname(apk), ".gallery-"))
try {
  const prefix = `https://github.com/WenxyManfy/opencode-mobile/releases/download/v${version}-preview/`
  dirs(join(temp, "android"), join(temp, "reference"))
  for (const path of files) {
    assert.match(path, /^(?:(?:android|reference)\/[a-z0-9-]+\.png|index\.html|compare\.html|android\.json)$/)
    copyFileSync(join(dir, path), join(temp, path))
  }
  // Only the download links leave the extracted directory. Preview pages and PNGs stay local.
  let html = await Bun.file(join(dir, "index.html")).text()
  // GitHub releases start at build 10. Earlier galleries are local-only and
  // the standalone ZIP doesn't include their APK or its checksum.
  if (data.versionCode < 10) {
    html = html.replace(/<a href="OpenCode-arm64-v8a-preview\.apk(?:\.sha256)?">[^<]*<\/a>/g, "")
    assert.ok(!html.includes(`href="${data.apk}`))
  }
  for (const file of [data.apk, data.sources].filter(Boolean)) {
    assert.match(file, /^[a-zA-Z0-9.-]+$/)
    for (const suffix of ["", ".sha256"]) {
      html = html.replaceAll(`href="${file}${suffix}"`, `href="${prefix}${file}${suffix}"`)
    }
  }
  const manifest = Bun.argv[3]
  if (manifest) {
    const { previous, current } = await Bun.file(manifest).json()
    assert.equal(current, version)
    assert.match(previous, /^\d+\.\d+\.\d+$/)
    run([process.execPath, "scripts/android-compare.ts", manifest, "--versioned", "--check"])
    const page = `android-${previous}-to-${version}.html`
    copyFileSync(join(dirname(apk), page), join(temp, page))
    files.add(page)
    assert.ok(html.includes("<nav>"))
    html = html.replace("<nav>", `<nav><a href="${page}">Сравнить с Android ${previous}</a>`)
  }
  await Bun.write(join(temp, "index.html"), html)
  const archive = join(temp, name)
  run(["jar", "cfM", archive, ...files], temp)
  const paths = run(["jar", "tf", archive]).split(/\r?\n/)
  assert.deepEqual(paths.sort(), [...files].sort())
  const check = join(temp, "unpacked")
  dirs(check)
  run(["jar", "xf", archive], check)
  for (const file of files) assert.equal(await sha(join(check, file)), await sha(join(temp, file)), file)
  renameSync(archive, output)
  console.log(`Verified ${files.size} files · ${output} · SHA-256 ${await sha(output)}`)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
