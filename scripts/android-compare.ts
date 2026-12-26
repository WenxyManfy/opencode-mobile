// Build a single portable HTML file from reviewed, versioned PNGs. Each capture
// keeps the APK it came from, including earlier builds in the same release folder.
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { apk, sha } from "./tools"
import { checkScreenshots } from "./capture-source"

type Frame = { name: string; file: string; apk: string; width: number; height: number; sha256: string }
type Scene = { before: string; after: string; title: string; description: string }
const root = dirname(apk)
const screenshots = new Set<string>()
async function release(version: string) {
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const dir = join(root, version)
  const data = await Bun.file(join(dir, "android.json")).json()
  assert.equal(data.version, version)
  assert.ok(Number.isSafeInteger(data.versionCode) && data.versionCode > 0)
  assert.equal(data.apk, "OpenCode-arm64-v8a-preview.apk")
  assert.equal(await sha(join(dir, data.apk)), data.sha256)
  async function image(name: string) {
    assert.match(name, /^[a-z0-9-]+$/)
    const frame = data.captures.find((frame: Frame) => frame.name === name) as Frame | undefined
    assert.ok(frame, `${version}: missing ${name}`)
    assert.equal(frame.file, `android/${name}.png`)
    assert.match(frame.apk, /^[a-f0-9]{64}$/)
    assert.notEqual(frame.apk, data.testApkSha256, "Test APKs cannot stand in for published versions")
    const path = join(dir, frame.file)
    screenshots.add(path)
    const bytes = await Bun.file(path).bytes()
    assert.equal(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), frame.sha256)
    const { width, height, format } = await new Bun.Image(bytes).metadata()
    assert.deepEqual([width, height, format], [frame.width, frame.height, "png"])
    const label = frame.apk === data.sha256 ? `Сборка ${data.versionCode}` : `Ранняя версия ${version}`
    return {
      label,
      width,
      height,
      digest: frame.apk,
      src: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
    }
  }
  return { image, versionCode: data.versionCode, certificate: data.certificate }
}

const manifest = Bun.argv[2]
assert.ok(manifest, "Specify the comparison manifest")
const { previous, current, scenes } = (await Bun.file(manifest).json()) as {
  previous: string
  current: string
  scenes: Scene[]
}
assert.notEqual(previous, current)
assert.ok(Array.isArray(scenes) && scenes.length)
const [old, latest] = await Promise.all([release(previous), release(current)])
assert.ok(latest.versionCode > old.versionCode, "Expected an upgrade to a later build")
assert.match(old.certificate, /^[0-9a-f]{64}$/)
assert.equal(latest.certificate, old.certificate, "Signing certificate changed")
const screens = []
const names = new Set<string>()
for (const scene of scenes) {
  const { title, description, after: id } = scene
  assert.ok(title && description && !names.has(id))
  names.add(id)
  const [before, after] = await Promise.all([old.image(scene.before), latest.image(id)])
  assert.deepEqual([before.width, before.height], [after.width, after.height], title)
  screens.push({ title, description, id, before, after })
}
checkScreenshots([...screenshots])
const path = join(
  root,
  Bun.argv.includes("--versioned") ? `android-${previous}-to-${current}.html` : "android-compare.html",
)
const page = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<link rel="icon" href="data:,">
<title>OpenCode · Android ${previous} и ${current}</title>
<style>
*{box-sizing:border-box}body{background:#161616;color:#f4f4f4;font:15px/1.45 system-ui;margin:0 auto;max-width:1430px;padding:18px 3vw}header,nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap}h1{font-size:clamp(20px,3vw,28px);letter-spacing:-.035em;margin:0 auto 0 0}p{color:#d0d0d0;margin:13px 0}nav{margin:12px 0}nav a,button{background:none;color:inherit;padding:6px 11px;text-decoration:none;border:1px solid #494949;border-radius:7px;cursor:pointer;font:inherit}nav a[aria-current=true],button[aria-pressed=true]{background:#eee;color:#141414}a:focus-visible,button:focus-visible{outline:2px solid #98ccfc;outline-offset:3px}
main{display:grid;grid-template-columns:1fr 1fr;gap:14px;text-align:center}figure{margin:0;min-width:0}figcaption{font-size:clamp(12px,2vw,16px);margin-bottom:8px}img{display:block;width:auto;max-width:100%;max-height:70svh;margin:0 auto;border-radius:6px}body.zoom main{grid-template-columns:1fr}body.zoom img{max-height:none}small{display:block;text-align:center;margin-top:14px;color:#aaa}output{font-size:13px;color:#bfbfbf;font-variant-numeric:tabular-nums}body.wide main{grid-template-columns:1fr}body.wide img{max-height:none}@media(max-width:620px){main{gap:5px}nav a,button{padding:5px 8px;font-size:14px}nav{gap:5px}}
body.zoom figure{overflow:auto}body.zoom img{max-width:none}body.wide:not(.zoom) img{max-height:37svh}
aside{display:flex;align-items:center;justify-content:center;gap:12px;margin:10px auto 14px;font-size:14px}aside[hidden]{display:none}
input{min-width:0;width:min(50vw,400px);height:28px;accent-color:#96bdff;cursor:ew-resize}
body.split main{display:block;overflow:auto}body.split figure,#layers{display:none}
body.split #layers{display:block;position:relative;width:fit-content;max-width:100%;margin:auto;overflow:hidden}
#layers img:last-child{position:absolute;inset:0;width:100%;height:100%;clip-path:inset(0 0 0 var(--cut))}
#layers:after{content:'';position:absolute;top:0;bottom:0;left:var(--cut);width:2px;transform:translateX(-50%);background:#96bdff;box-shadow:0 0 4px #111;pointer-events:none}
body.split.wide:not(.zoom) #layers img{max-height:64svh}body.split.zoom #layers{max-width:none;width:max-content}
</style></head><body><header><h1>OpenCode · Android ${previous} → ${current}</h1><output></output><button id="split" aria-pressed="false" type="button">Наложить</button><button id="zoom" aria-pressed="false" type="button">Крупнее</button></header>
<nav aria-label="Сравнить экраны"></nav><p></p><aside hidden><span></span><input type="range" aria-label="Граница между снимками" min="0" max="100" value="50"><span></span></aside>
<main><figure><figcaption></figcaption><img alt="Раньше"></figure><figure><figcaption></figcaption><img alt="Сейчас"></figure><div id="layers"><img alt="Раньше"><img alt="Сейчас"></div></main>
<small>Снимки установленных APK на эмуляторе Android 14. Темы и данные сеансов в отдельных примерах различаются.</small>
<script>
const screens=${JSON.stringify(screens).replaceAll("<", "\\u003c")};
const nav=document.querySelector('nav'), zoom=document.querySelector('#zoom'), split=document.querySelector('#split');
const bar=document.querySelector('aside'), cut=bar.querySelector('input'), layers=document.querySelector('#layers');
for(const screen of screens){const link=document.createElement('a');link.href='#'+screen.id;link.textContent=screen.title;nav.append(link)}
function show(){
 const s=screens.find(x=>x.id===location.hash.slice(1))||screens[0];
 for(const link of nav.children)link.setAttribute('aria-current',String(link.hash==='#'+s.id));
 document.querySelector('p').textContent=s.description;
 document.querySelector('output').textContent=s.after.width+' × '+s.after.height+' px';
 document.body.classList.toggle('wide',s.after.width>s.after.height);
 document.querySelectorAll('figure').forEach((f,i)=>{
    const image=i?s.after:s.before, label=f.querySelector('figcaption'), img=f.querySelector('img');
    label.textContent=(i?'Сейчас · ':'Раньше · ')+image.label;label.title='SHA-256 APK: '+image.digest;
    img.src=image.src;img.alt=s.title+' · '+image.label;
    const side=bar.querySelectorAll('span')[i];side.textContent=image.label;side.title=label.title;
    layers.children[i].src=img.src;layers.children[i].alt=img.alt;
  });
  document.querySelector('main').scrollLeft=0;
}
function reveal(){layers.style.setProperty('--cut',cut.value+'%');cut.setAttribute('aria-valuetext',cut.value+'% слева, '+(100-cut.value)+'% справа')}
cut.oninput=reveal;reveal();
split.onclick=()=>{const on=document.body.classList.toggle('split');bar.hidden=!on;split.setAttribute('aria-pressed',String(on));split.textContent=on?'Рядом':'Наложить'};
zoom.onclick=()=>{const large=document.body.classList.toggle('zoom');zoom.setAttribute('aria-pressed',String(large));zoom.textContent=large?'Обычный размер':'Крупнее'};
addEventListener('hashchange',show);show();
</script></body></html>\n`
if (Bun.argv.includes("--check")) {
  assert.ok((await Bun.file(path).text()) === page, "Portable comparison differs from the reviewed archives")
} else {
  await Bun.write(path, page)
}
console.log(`Verified ${screens.length} Android pairs · ${Buffer.byteLength(page)} bytes · ${path}`)
