// Package reviewed emulator captures beside a verified APK. Input paths are relative to the
// manifest. Preserve the producing APK digest even for images taken before a final revision.
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { apk, dirs, sha } from "./tools"
import { verify } from "./check"
import { paired, reference } from "./paired"
import versions from "../versions.json"
import pkg from "../package.json"
import { sourceKit, verifyGitSources } from "./git-sources"
import { captureSources, checkScreenshots } from "./capture-source"

type Capture = {
  name: string
  file: string
  title: string
  detail: string
  apk: string
  sha256?: string
  reference?: string
}
const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

const manifest = Bun.argv[2]
assert.ok(manifest, "Pass the path to a reviewed Android screenshot manifest")
const { device, captures, testApkSha256 } = (await Bun.file(manifest).json()) as {
  device: string
  captures: Capture[]
  testApkSha256?: string
}
assert.ok(device && Array.isArray(captures) && captures.length)
const destination = join(dirname(apk), pkg.version)
assert.ok(!existsSync(destination), `Archive already exists: ${destination}`)
const certificate = await verify(apk)
const digest = await sha(apk)
const versionCode = Number(
  (await Bun.file("android/AndroidManifest.xml").text()).match(/android:versionCode="(\d+)"/)?.[1],
)
assert.ok(Number.isSafeInteger(versionCode) && versionCode > 0)
assert.equal((await Bun.file(`${apk}.sha256`).text()).trim(), `${digest}  ${basename(apk)}`)
const { current, instrumented } = captureSources(digest, captures, testApkSha256)
const temp = mkdtempSync(join(dirname(apk), ".archive-"))
try {
  dirs(join(temp, "android"))
  for (const path of [apk, `${apk}.sha256`]) copyFileSync(path, join(temp, basename(path)))
  assert.equal(await sha(join(temp, basename(apk))), digest)
  const sources = versionCode >= 10 ? sourceKit : undefined
  let sourcesSha256: string | undefined
  if (sources) {
    for (const name of [sources, `${sources}.sha256`])
      copyFileSync(join(dirname(apk), name), join(temp, name))
    sourcesSha256 = (await verifyGitSources(join(temp, basename(apk)))).digest
  }
  const frames = []
  const pairs = []
  const unique = new Set<string>()
  for (const c of captures) {
    assert.match(c.name, /^[a-z0-9-]+$/)
    assert.match(c.file, /\.png$/i)
    const file = `android/${c.name}.png`
    const out = join(temp, file)
    assert.ok(!existsSync(out), `Duplicate name ${c.name}`)
    copyFileSync(resolve(dirname(manifest), c.file), out)
    const { width, height, format } = await Bun.file(out).image().metadata()
    assert.ok(width && height && format === "png", `Invalid PNG: ${c.file}`)
    const hash = await sha(out)
    if (c.sha256 !== undefined) assert.equal(hash, c.sha256, `Android screenshot changed: ${c.file}`)
    assert.ok(!unique.has(hash), `Repeated frame: ${c.name}`)
    unique.add(hash)
    const frame = {
      name: c.name,
      title: c.title,
      detail: c.detail,
      apk: c.apk,
      file,
      width,
      height,
      sha256: hash,
    }
    if (c.reference) {
      const pair = { ...frame, reference: await reference(temp, c.reference, width, height) }
      frames.push(pair)
      pairs.push(pair)
    } else frames.push(frame)
  }
  checkScreenshots(frames.map((frame) => join(temp, frame.file)))
  if (pairs.length) await paired(temp, pairs, escape)
  const report = {
    version: pkg.version,
    versionCode,
    opencode: versions.opencode,
    device,
    apk: basename(apk),
    sha256: digest,
    testApkSha256,
    certificate,
    sources,
    sourcesSha256,
    captures: frames,
  }
  await Bun.write(join(temp, "android.json"), JSON.stringify(report, null, 2) + "\n")
  const cards = frames.map((f) => {
    const label =
      f.apk === digest
        ? `Сборка ${versionCode}`
        : f.apk === testApkSha256
          ? "Тестовая копия"
          : "Ранняя сборка"
    const link = "reference" in f ? `<a href="compare.html#${f.name}">Сравнить с Windows</a>` : ""
    return `<figure id="${f.name}" class="${f.apk === digest ? "current" : "previous"}"><a href="${f.file}"><img src="${f.file}" width="${f.width}" height="${f.height}" alt="${escape(f.title)}" loading="lazy"></a>
<figcaption><b>${escape(f.title)}</b><p>${escape(f.detail)}</p><small>${f.width} × ${f.height} · ${label} · ${f.apk.slice(0, 10)}</small>${link}</figcaption></figure>`
  })
  await Bun.write(
    join(temp, "index.html"),
    `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenCode · Android ${pkg.version}</title><style>
*{box-sizing:border-box}body{margin:0 auto;max-width:1360px;padding:24px 4vw 64px;font:15px/1.5 system-ui,sans-serif;background:#181818;color:#fafafa}h1{font-size:clamp(22px,3vw,32px);letter-spacing:-.03em;margin:0}header{max-width:820px;margin-bottom:28px}a{color:inherit;text-underline-offset:4px}nav{display:flex;gap:10px 24px;flex-wrap:wrap}main{display:grid;gap:34px 24px;grid-template-columns:repeat(auto-fit,minmax(min(250px,100%),1fr))}figure{margin:0;min-width:0}img{display:block;width:100%;height:auto;border-radius:10px;background:#292929}figcaption{margin-top:12px}p{color:#c9c9c9;margin:6px 0 12px}small{color:#acacac;font-size:12px}a:focus-visible{outline:2px solid #98ccfc;outline-offset:3px}figure>a{display:block}
label,figcaption>a{display:block;margin-top:10px;font-size:14px}input{accent-color:#98ccfc}body:has(#current:checked) .previous{display:none}figure:target{outline:2px solid #98ccfc;outline-offset:6px;scroll-margin:12px}
</style></head><body><header><h1>OpenCode ${versions.opencode} · Android ${pkg.version} Preview</h1>
<p>${escape(device)}. Всего снимков: ${frames.length}. Нажмите на снимок, чтобы открыть оригинал. В переписке использован локальный тестовый провайдер.</p>
${instrumented ? `<p>Снимков из сборки ${versionCode}: ${current}. Из тестовой копии: ${instrumented}. В ней проверяли действия агента в отдельных проектах. Эту копию в выпуск не включали.</p>` : ""}
<nav>${pairs.length ? '<a href="compare.html">Сравнить с Windows</a>' : ""}<a href="${basename(apk)}">APK для ARM64</a><a href="${basename(apk)}.sha256">SHA-256</a>${sources ? `<a href="${sources}">Исходники Git и библиотек</a>` : ""}<a href="android.json">Данные снимков и сборок</a></nav>
${current < frames.length ? `<label><input type="checkbox" id="current"> Только сборка ${versionCode} (${current} из ${frames.length})</label>` : ""}</header>
<main>${cards.join("\n")}</main></body></html>\n`,
  )
  renameSync(temp, destination)
  console.log(`Archived ${frames.length} Android screenshots and APK: ${destination}`)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
