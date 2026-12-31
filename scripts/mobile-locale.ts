type Adapt = (path: string, change: (src: string) => string) => void

// The queue counter is already translated in locales/fill/ru.json.
const requests = {
  "rune.permission.allFiles": "Все файлы (*)",
  "rune.permission.allResources": "Все ресурсы (*)",
  "rune.permission.allowAutomation": "Разрешить автоматизацию",
  "rune.permission.automation": "Разрешить автоматизации использовать {{action}}?",
  "rune.permission.automationRead": "Разрешить автоматизации читать файлы?",
  "rune.permission.command": "Выполнить эту команду?",
  "rune.permission.commands": "Выполнить эти команды?",
  "rune.permission.details": "Подробнее",
  "rune.permission.detailsFor": "Подробности запроса {{action}}",
  "rune.permission.directory": "Разрешить доступ к этой внешней папке?",
  "rune.permission.edit": "Изменить этот файл?",
  "rune.permission.edits": "Изменить эти файлы?",
  "rune.permission.fetch": "Загрузить данные по этому URL?",
  "rune.permission.glob": "Найти файлы по шаблону?",
  "rune.permission.grep": "Искать в содержимом файлов?",
  "rune.permission.options": "Варианты одобрения",
  "rune.permission.private": "{{destination}} · Ограниченный доступ",
  "rune.permission.public": "{{destination}} · Доступно всем",
  "rune.permission.publish": "Опубликовать «{{title}}»?",
  "rune.permission.question": "Задать вопрос?",
  "rune.permission.read": "Прочитать этот файл?",
  "rune.permission.reads": "Прочитать эти файлы?",
  "rune.permission.script": "Скрипт",
  "rune.permission.search": "Искать в интернете?",
  "rune.permission.skill": "Загрузить этот навык?",
  "rune.permission.stillAsk": "По-прежнему требуется одобрение: {{patterns}}",
  "rune.permission.task": "Запустить этого субагента?",
  "rune.permission.todos": "Обновить список задач?",
  "rune.permission.tool": "Разрешить {{action}}?",
}

// Wrap phoneLayout's callback: adapt always starts from upstream, so a second write to
// permission.rs would discard the one-time approval button. Windows restores both originals.
export function mobileLocale(adapt: Adapt): Adapt {
  adapt("crates/opencode-i18n/locales/rune/ru.json", (src) => {
    const ru = JSON.parse(src)
    for (const [key, text] of Object.entries(requests)) {
      if (key in ru) throw Error(`Review mobile locale: Desktop now provides ${key}`)
      ru[key] = text
    }
    return JSON.stringify(ru, null, 2) + "\n"
  })

  return (path, change) => {
    if (path !== "crates/session-view/src/dock/permission.rs") return adapt(path, change)
    adapt(path, (src) => {
      const view = change(src)
      const localized = view.replace(
        "let summary = args.iter().map(|(key, value)| {",
        `let russian = opencode_i18n::locale().id() == "ru";
            $&
                if russian && let Some(line) = ru_permission_argument(action, key, value) {
                    return line;
                }`,
      )
      if (localized === view) throw Error(`Review mobile locale: ${path} argument summary`)
      return (
        localized +
        `
// Only the collapsed summary of known Rune tools. Details keep the original keys and values.
fn ru_permission_argument(action: &str, key: &str, value: &str) -> Option<String> {
    let boolean = || match value { "true" => "Да", "false" => "Нет", _ => value };
    let (label, shown) = match (action, key) {
        ("rune_open_file" | "rune_open_diff", "path") => ("Путь", value),
        ("rune_open_file", "startLine") => ("Начальная строка", value),
        ("rune_open_file", "endLine") => ("Конечная строка", value),
        ("rune_open_file", "preview") => (t!("plugin.file.view.preview"), boolean()),
        ("rune_open_terminal", "newTab") => (t!("session.tab.new"), boolean()),
        ("rune_open_diff", "line") => ("Строка", value),
        ("rune_open_diff", "mode") => ("Режим", match value {
            "uncommitted" => "Незафиксированные изменения",
            "branch" => t!("ui.sessionReview.title.branch"),
            "turn" => t!("ui.sessionReview.title.lastTurn"),
            _ => value,
        }),
        ("rune_open_diff", "view") => ("Вид", match value {
            "unified" => t!("ui.sessionReview.diffStyle.unified"),
            "split" => t!("ui.sessionReview.diffStyle.split"),
            _ => value,
        }),
        _ => return None,
    };
    Some(format!("{label}: {shown}"))
}
`
      )
    })
  }
}
