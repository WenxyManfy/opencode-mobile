// Compare the installed Android and Windows clients at the same pixel dimensions. The Windows
// examples are Desktop's built-in scenes; the Android captures contain real emulator activity.
import assert from "node:assert/strict"
import { copyFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { apk, dirs, sha } from "./tools"
import versions from "../versions.json"

type Pair = {
  name: string
  title: string
  file: string
  width: number
  height: number
  reference: { file: string; sha256: string }
}
const desktop = join(dirname(apk), "desktop")

export async function reference(dir: string, name: string, width: number, height: number) {
  assert.match(name, /^[a-z0-9-]+$/)
  const data = await Bun.file(join(desktop, "comparison.json")).json()
  assert.equal(data.version, versions.opencode)
  assert.equal(data.platform, "Windows")
  const frame = data.captures.find((f: { name: string }) => f.name === name)
  assert.ok(frame, `Missing Desktop scene: ${name}`)
  const file = `reference/${name}.png`
  dirs(join(dir, "reference"))
  const out = join(dir, file)
  copyFileSync(join(desktop, file), out)
  assert.equal(await sha(out), frame.reference, `Desktop screenshot changed: ${name}`)
  const image = await Bun.file(out).image().metadata()
  assert.deepEqual([image.width, image.height, image.format], [width, height, "png"])
  return {
    file,
    sha256: frame.reference as string,
    scene: frame.scene as string,
    theme: frame.theme as string,
  }
}

export async function paired(dir: string, pairs: Pair[], escape: (text: string) => string) {
  const choices = pairs.map(
    (p) =>
      `<option data-win="${p.reference.file}" data-apk="${p.file}" data-size="${p.width} × ${p.height}" value="${p.name}">${escape(p.title)}</option>`,
  )
  await Bun.write(
    join(dir, "compare.html"),
    `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenCode ${versions.opencode} · Windows и Android</title>
<style>
*{box-sizing:border-box}body{background:#181818;color:#fafafa;font:15px/1.45 system-ui,sans-serif;margin:16px auto;padding:0 16px;max-width:1120px}header,label,main,nav{display:flex;align-items:center;gap:12px}header,nav{flex-wrap:wrap}h1{font-size:18px;margin:0 auto 0 0}select{background:#292929;border:1px solid #666;border-radius:8px;color:inherit;font:inherit;padding:6px;max-width:100%}a{color:inherit;text-underline-offset:4px}p,nav{color:#c8c8c8;font-size:14px}main,nav{justify-content:center}main{align-items:flex-start;position:relative}figure{margin:0;text-align:center;min-width:0;flex:1}img{display:block;max-width:100%;max-height:max(55vh,calc(100svh - 204px));width:auto;margin:auto}figcaption{margin-bottom:6px}nav{margin:12px 0}input{accent-color:#819aff}main.overlay figure:last-child{position:absolute;inset:0;opacity:var(--blend)}.overlay figcaption{visibility:hidden}body:has(#overlay:checked) label:last-child{display:flex}label:last-child{display:none}@media(max-width:600px){body{padding:0 8px}main{gap:4px}figcaption{font-size:12px}}
:root{color-scheme:dark}
select{appearance:none;padding:8px 32px 8px 10px;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:right 16px center,right 10px center;background-size:6px 6px;background-repeat:no-repeat}
@media(forced-colors:active){select{appearance:auto;background-image:none;padding-right:8px}}
nav{flex-wrap:wrap}select,label{min-width:0}input[type=range]{width:min(30vw,200px)}:focus-visible{outline:2px solid #98ccfc;outline-offset:3px}output{font-variant-numeric:tabular-nums}
</style></head><body>
<header><h1>OpenCode ${versions.opencode} · Windows и Android</h1><select aria-label="Экран">${choices.join("")}</select><a href="index.html">Все снимки Android</a></header>
<p>В Windows открыт пример из Desktop, в Android — тестовый сеанс установленного приложения. Размеры снимков совпадают. Заголовки окна, области нажатия и данные сеансов различаются. Нажмите на снимок для просмотра в полном разрешении.</p>
<nav><output id="size"></output><label><input type="checkbox" id="overlay"> Наложить снимки</label><label>Windows <input type="range" min="0" max="100" value="50" aria-label="Непрозрачность снимка Android"> Android <output id="opacity"></output></label></nav>
<main><figure><figcaption>Windows · Desktop</figcaption><a><img alt="Установленный Desktop"></a></figure><figure><figcaption>Android · APK</figcaption><a><img alt="Установленный APK"></a></figure></main>
<script>
const select=document.querySelector('select'), main=document.querySelector('main'), overlay=document.querySelector('#overlay'), range=document.querySelector('[type=range]');
function show(){
  select.value=location.hash.slice(1);
  if(select.selectedIndex<0)select.selectedIndex=0;
  const files=select.selectedOptions[0].dataset;
  document.querySelector('#size').textContent=files.size;
  document.querySelector('header a').href='index.html#'+select.value;
  document.querySelectorAll('img').forEach((img,i)=>{img.src=img.parentElement.href=i?files.apk:files.win});
}
function blend(){
  main.classList.toggle('overlay',overlay.checked);
  main.style.setProperty('--blend',String(range.value/100));
  document.querySelector('#opacity').textContent=range.value+'%';
  main.lastElementChild.style.pointerEvents=overlay.checked&&range.value<50?'none':'';
}
select.onchange=()=>{location.hash=select.value};window.onhashchange=show;
overlay.onchange=range.oninput=blend;show();blend();
</script></body></html>\n`,
  )
}
