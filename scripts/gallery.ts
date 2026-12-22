import { join } from "node:path"
import { root } from "./native"
import versions from "../versions.json"

const labels: Record<string, string> = {
  session: "Чат",
  draft: "Новая сессия",
  home: "Главная",
  settings: "Настройки",
  wide: "Широкое окно",
  sidebar: "Боковая панель",
  changes: "Изменения",
  more: "Ещё",
  tabs: "Вкладки",
  files: "Файлы",
  terminal: "Терминал",
  context: "Контекст",
  details: "Детали сеанса",
  model: "Модели",
  agent: "Агенты",
  connect: "Провайдеры",
  "connect-models": "Подключение моделей",
  "connect-key": "Ввод ключа",
  permission: "Запрос разрешения",
  shell: "Команды в чате",
  queue: "Очередь и вопросы",
  "reply-image": "Изображение в ответе",
  table: "Таблица в чате",
  plugin: "Диалог плагина",
  mcp: "Вход в MCP",
  remote: "Удалённые папки",
  link: "Подтверждение ссылки",
  disconnected: "Нет подключения",
  worktree: "Рабочее дерево",
  browser: "Панель браузера",
}
const out = join(root, "releases/desktop")
export async function gallery() {
  const { captures, version } = (await Bun.file(join(out, "comparison.json")).json()) as {
    version: string
    captures: { name: string; size: string; same: boolean }[]
  }
  if (version !== versions.opencode || captures.some((c) => !Object.hasOwn(labels, c.name)))
    throw Error("Unexpected comparison data")
  const same = captures.filter((c) => c.same).length
  await Bun.write(
    join(out, "index.html"),
    `<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Сравнение · OpenCode Desktop ${version}</title>
<style>
*{box-sizing:border-box}body{background:#191919;color:#f4f4f4;font:14px/1.5 system-ui,sans-serif;margin:16px auto;max-width:1600px;padding:0 14px}header{display:flex;align-items:center;flex-wrap:wrap;gap:8px 14px}h1{font-size:16px;font-weight:600;margin:0 auto 0 0}p{color:#c0c0c0;margin:8px 0 12px;font-size:13px}a{color:inherit}select{font:inherit;color:inherit;background:#292929;border:1px solid #555;padding:5px 8px;border-radius:6px}main{display:flex;justify-content:center;gap:12px}figure{margin:0;text-align:center;flex:1;min-width:0}figcaption{font-weight:550;margin-bottom:8px}img{display:block;max-width:100%;max-height:max(60vh,calc(100vh - 168px));margin:auto;object-fit:contain}output{color:#8fdeb1}output.diff{color:#ffc678}small{display:block;text-align:center;margin:12px 0;color:#bdbdbd}@media(max-width:540px){main{gap:6px}figcaption{font-size:12px}body{padding:0 6px}h1{width:100%}}
</style>
<header><h1>OpenCode Desktop ${version}</h1><select aria-label="Экран">${captures.map(({ name, size, same }) => `<option value="${name}" data-match="${same}">${labels[name]} · ${size}</option>`).join("")}</select><output></output></header>
<p>Совпали ${same} из ${captures.length} пар PNG. Оба клиента запущены в Windows на одних и тех же демонстрационных данных. Эти снимки показывают интерфейс на ПК. Доступность функций в Android проверяется отдельно.</p>
<main>${["Установленный Desktop", "Сборка из исходников"].map((title) => `<figure><figcaption>${title}</figcaption><a target="_blank"><img alt="${title}"></a></figure>`).join("")}</main>
<small>Нажмите на снимок, чтобы открыть его целиком. <a href="comparison.json">Сценарии и SHA-256</a></small>
<script>
const control=document.querySelector('select'),result=document.querySelector('output');
function show(){const choice=control.selectedOptions[0];const same=choice.dataset.match==='true';result.textContent=same?'PNG идентичны':'PNG различаются';result.className=same?'':'diff';document.querySelectorAll('img').forEach((image,i)=>{image.src=image.parentElement.href=(i?'':'reference/')+choice.value+'.png'})}
control.onchange=show;show();
</script></html>`,
  )
}

if (import.meta.main) await gallery()
