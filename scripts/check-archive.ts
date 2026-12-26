// Recheck a saved release without its build tree, emulator or temporary capture files.
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import pkg from "../package.json"
import { signingCertificate } from "./check"
import { verifyGitSources } from "./git-sources"
import { apk, sha, tools, run } from "./tools"
import { captureSources, checkScreenshots } from "./capture-source"

const version = Bun.argv[2] ?? pkg.version
assert.match(version, /^\d+\.\d+\.\d+$/, "Expected an archived port version, e.g. 0.3.0")
const dir = join(dirname(apk), version)
const report = await Bun.file(join(dir, "android.json")).json()
const archived = join(dir, basename(apk))
assert.equal(report.version, version)
assert.equal(report.apk, basename(apk))
assert.equal(report.sha256, await sha(archived))
assert.equal((await Bun.file(`${archived}.sha256`).text()).trim(), `${report.sha256}  ${report.apk}`)
assert.equal(report.certificate, signingCertificate(archived))
const info = run([join(tools, "aapt"), "dump", "badging", archived])
assert.match(info, /^package: name='dev\.ocmobile\.app\.preview'/m)
assert.ok(info.includes(`versionCode='${report.versionCode}' versionName='${version}-preview'`))

const gallery = await Bun.file(join(dir, "index.html")).text()
if (report.versionCode >= 10) {
  const source = await verifyGitSources(archived)
  assert.equal(source.name, report.sources)
  assert.equal(source.digest, report.sourcesSha256)
  assert.ok(gallery.includes(`href="${report.sources}"`))
}
const hashes = new Set<string>()
const screenshots: string[] = []
const references = new Set<string>()
const { current, instrumented } = captureSources(report.sha256, report.captures, report.testApkSha256)
assert.equal(gallery.match(/ · Тестовая копия · /g)?.length ?? 0, instrumented)
if (instrumented) {
  assert.ok(gallery.includes(`Всего снимков: ${report.captures.length}.`))
  assert.ok(gallery.includes(`Снимков из сборки ${report.versionCode}: ${current}.`))
  assert.ok(gallery.includes(`Из тестовой копии: ${instrumented}.`))
  assert.ok(gallery.includes(`Только сборка ${report.versionCode} (${current} из ${report.captures.length})`))
}
let pairs = 0
let comparison = ""
async function image(file: string, digest: string, width: number, height: number) {
  const path = join(dir, file)
  assert.equal(await sha(path), digest, `Changed screenshot: ${file}`)
  const meta = await Bun.file(path).image().metadata()
  assert.deepEqual([meta.width, meta.height, meta.format], [width, height, "png"], file)
}

for (const frame of report.captures) {
  const { name, file, width, height, sha256, reference } = frame
  assert.match(name, /^[a-z0-9-]+$/)
  assert.equal(file, `android/${name}.png`)
  assert.ok(!hashes.has(sha256), `Repeated frame: ${file}`)
  hashes.add(sha256)
  await image(file, sha256, width, height)
  screenshots.push(join(dir, file))
  const release = frame.apk === report.sha256
  const start = gallery.indexOf(`<figure id="${name}" class="${release ? "current" : "previous"}">`)
  assert.ok(start >= 0, name)
  if (report.testApkSha256) {
    const card = gallery.slice(start, gallery.indexOf("</figure>", start))
    assert.equal(card.includes(" · Тестовая копия · "), frame.apk === report.testApkSha256, name)
    assert.ok(card.includes(` · ${frame.apk.slice(0, 10)}</small>`), name)
  }
  assert.ok(gallery.includes(`<a href="${file}"><img src="${file}"`), file)
  if (!reference) continue
  assert.match(reference.file, /^reference\/[a-z0-9-]+\.png$/)
  await image(reference.file, reference.sha256, width, height)
  references.add(reference.file)
  comparison ||= await Bun.file(join(dir, "compare.html")).text()
  assert.ok(gallery.includes(`href="compare.html#${name}"`), name)
  assert.ok(
    comparison.includes(
      `data-win="${reference.file}" data-apk="${file}" data-size="${width} × ${height}" value="${name}"`,
    ),
    name,
  )
  pairs++
}
assert.equal(hashes.size, readdirSync(join(dir, "android")).length)
checkScreenshots(screenshots)
if (pairs) assert.equal(references.size, readdirSync(join(dir, "reference")).length)
console.log(
  `Verified APK ${report.versionCode}: ${current}/${hashes.size} current captures, ${instrumented} test captures, ${pairs} pairs`,
)
