import { readFileSync } from "node:fs"

type Adapt = (path: string, change: (source: string) => string) => void
const page = "features/settings/src/pages/project_extensions.rs"
const jobs = "features/settings/src/jobs.rs"
const manifest = "features/settings/Cargo.toml"
const reader = () => readFileSync(new URL("../android/project_skills.rs", import.meta.url), "utf8").replaceAll("\r\n", "\n")

function once(source: string, from: string, to: string) {
  if (source.split(from).length !== 2) throw Error("Review Android project skill preview adapter: " + from.slice(0, 100))
  return source.replace(from, () => to)
}

const view = `
#[cfg(target_os = "android")]
#[derive(Default)]
struct AndroidSkillState {
    base: String,
    pending: Option<u64>,
    names: Option<Vec<String>>,
    result: Option<android_skill_reader::Outcome>,
}

#[cfg(target_os = "android")]
fn skill_wording(ru: &'static str, en: &'static str) -> &'static str {
    if opencode_i18n::locale().id() == "ru" { ru } else { en }
}

#[cfg(target_os = "android")]
fn local_skill_target(s: &dyn SettingsHost, dir: &str) -> Option<(ServerKey, String)> {
    let st = &s.settings_pages().project.extensions;
    let key = s.active_server_key();
    if !s.settings_open() || !key.is_sidecar() || st.server.as_ref() != Some(&key)
        || st.dir != dir || st.tab != Tab::Skills || s.project_at(dir).is_none()
        || !matches!(&s.settings_pages().page, Page::Project(open, super::project::Tab::Extensions) if open == dir) {
        return None;
    }
    let base = s.live_server_base()?;
    if std::env::var("OPENCODE_SERVER_URL").as_deref() != Ok(base.as_str()) { return None; }
    android_skill_reader::project_name(&std::env::var("HOME").ok()?, dir)?;
    Some((key, base))
}

#[cfg(target_os = "android")]
fn local_skill_request(s: &mut dyn SettingsHost, dir: &str, expected_base: &str,
    request: android_skill_reader::Request, tx: &mut Tx) {
    let Some((server, base)) = local_skill_target(s, dir) else { return; };
    if base != expected_base { return; }
    let state = &mut s.settings_pages_mut().project.extensions.android_skill_preview;
    if state.base != base {
        *state = AndroidSkillState { base: base.clone(), ..Default::default() };
    }
    if state.pending.is_some() { return; }
    match &request {
        android_skill_reader::Request::List => state.names = None,
        android_skill_reader::Request::Read(name) => {
            if !state.names.as_ref().is_some_and(|names| names.contains(name)) { return; }
        }
    }
    // Never use a generation local to a page that can be reset/reopened.
    static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    state.pending = Some(generation);
    state.result = None;
    s.spawn_job(SettingsJob::ForServer {
        server: server.clone(),
        request: SettingsRequest::PreviewProjectSkill {
            server, base, dir: dir.to_owned(), generation, request,
        },
    });
    tx.instant();
}

#[cfg(target_os = "android")]
pub(crate) fn apply_local_skill_preview(s: &mut dyn SettingsHost, server: &ServerKey, base: &str,
    dir: &str, generation: u64, result: android_skill_reader::Outcome, tx: &mut Tx) {
    if local_skill_target(s, dir) != Some((server.clone(), base.to_owned())) { return; }
    let state = &mut s.settings_pages_mut().project.extensions.android_skill_preview;
    if state.base != base || state.pending != Some(generation) { return; }
    state.pending = None;
    match result {
        Ok(android_skill_reader::Payload::Names(names)) => state.names = Some(names),
        other => state.result = Some(other),
    }
    tx.instant();
}

#[cfg(target_os = "android")]
fn android_skill_panel<H: SettingsHost + 'static>(s: &dyn SettingsHost, p: &Pal, dir: &str) -> El {
    use android_skill_reader::{Failure, Payload, Request};
    let Some((_, base)) = local_skill_target(s, dir) else { return rune::el(); };
    let state = &s.settings_pages().project.extensions.android_skill_preview;
    let current = state.base == base;
    let pending = current && state.pending.is_some();
    let mut panel = col().key("project-local-skill-preview").w_full().gap(8.0)
        .child(text(skill_wording("Локальный текст навыка (не доверен)", "Local skill text (untrusted)")).font(HEAD).color(p.text).wrap())
        .child(text(skill_wording(
            "Только просмотр .opencode/skills/<имя>/SKILL.md. Навыки не устанавливаются, код не выполняется и текст не отправляется модели.",
            "Inspect only .opencode/skills/<name>/SKILL.md. No skill is installed, no code is run, and the text is not sent to the model.")).font(BODY).color(p.muted).wrap());
    let button = |key: &str, label: String| row().key(key).role("button").label(label.clone())
        .w_full().min_h(44.0).center().px(10.0).radius(6.0).fill(p.q.neutral)
        .focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(BODY).color(p.text).wrap());
    if !pending {
        let expected = base.clone();
        let directory = dir.to_owned();
        panel = panel.child(button("project-local-skill-scan", skill_wording("Найти тексты навыков", "Find skill text").to_owned())
            .on_press(move |s: &mut H, tx: &mut Tx| local_skill_request(s, &directory, &expected, Request::List, tx)));
    } else {
        panel = panel.child(text(skill_wording("Чтение…", "Reading…")).font(BODY).color(p.muted));
    }
    if !current { return panel; }
    if pending || state.names.is_some() || state.result.is_some() {
        let expected = base.clone();
        let directory = dir.to_owned();
        panel = panel.child(button("project-local-skill-clear", skill_wording("Закрыть просмотр", "Clear preview").to_owned())
            .on_press(move |s: &mut H, tx: &mut Tx| {
                if local_skill_target(s, &directory).is_some_and(|(_, base)| base == expected) {
                    s.settings_pages_mut().project.extensions.android_skill_preview = AndroidSkillState::default();
                    tx.instant();
                }
            }));
    }
    if !pending {
        if let Some(names) = &state.names {
            if names.is_empty() {
                panel = panel.child(text(skill_wording("Подходящие тексты не найдены.", "No eligible skill text found.")).font(BODY).color(p.muted));
            }
            for name in names {
                let selected = name.clone();
                let expected = base.clone();
                let directory = dir.to_owned();
                panel = panel.child(button(&format!("local-skill-{name}"), name.clone())
                    .on_press(move |s: &mut H, tx: &mut Tx| local_skill_request(s, &directory, &expected, Request::Read(selected.clone()), tx)));
            }
        }
    }
    match &state.result {
        Some(Ok(Payload::Text { name, text: body })) => {
            // Plain Rune text, not Markdown, not link handling, not composer input.
            panel = panel.child(text(format!("{name}/SKILL.md")).font(HEAD).color(p.text).wrap())
                .child(text(body.clone()).font(BODY).color(p.text).wrap());
        }
        Some(Err(error)) => {
            let label = match error {
                Failure::Missing => skill_wording("Папка или текст навыка не найдены.", "Skill directory or text not found."),
                Failure::TooLarge => skill_wording("Лимит: 64 записи, 16 КиБ на текст.", "Limit: 64 entries, 16 KiB per text."),
                Failure::Invalid => skill_wording("Нужен безопасный текст UTF-8.", "Expected valid displayable UTF-8 text."),
                Failure::Changed => skill_wording("Файл изменился. Найдите текст повторно.", "File changed. Find the text again."),
                Failure::Outside | Failure::Unavailable => skill_wording("Этот путь недоступен для локального просмотра.", "Path unavailable for local preview."),
            };
            panel = panel.child(text(label).font(BODY).color(p.danger).wrap());
        }
        _ => {}
    }
    panel
}
`

const worker = String.raw`
        #[cfg(target_os = "android")]
        SettingsRequest::PreviewProjectSkill { server, base, dir, generation, request } => {
            use crate::pages::project_extensions::android_skill_reader::{inspect, Failure};
            let result = if server.is_sidecar() && srv.android_embedded() && srv.base == base {
                std::env::var("HOME").map_err(|_| Failure::Unavailable)
                    .and_then(|home| inspect(&home, &dir, request))
            } else { Err(Failure::Outside) };
            SettingsReply::ProjectSkillPreviewLoaded { server, base, dir, generation, result }
        }
`

const reply = String.raw`
        #[cfg(target_os = "android")]
        SettingsReply::ProjectSkillPreviewLoaded { server, base, dir, generation, result } => {
            crate::pages::project_extensions::apply_local_skill_preview(host, &server, &base, &dir, generation, result, tx);
        }
`

// Only apply to disposable Android Desktop sources. The pinned project:false /
// claude:false server configuration and existing Skills catalog remain untouched.
export function projectSkillPreview(adapt: Adapt) {
  adapt(manifest, (source) => {
    const src = source.replaceAll("\r\n", "\n")
    return once(src, "\n[lints]\n", '\n[target.\'cfg(target_os = "android")\'.dependencies]\nrustix = { version = "=1.1.6", default-features = false, features = ["std", "fs", "process"] }\n\n[lints]\n')
  })
  adapt(page, (source) => {
    let src = source.replaceAll("\r\n", "\n")
    src = once(src, "pub struct State {\n", "pub struct State {\n    #[cfg(target_os = \"android\")]\n    android_skill_preview: AndroidSkillState,\n")
    src = once(src, "    s.sync_mcp(\"\");\n    s.sync_mcp(dir);", "    #[cfg(target_os = \"android\")]\n    { s.settings_pages_mut().project.extensions.android_skill_preview = AndroidSkillState::default(); }\n    s.sync_mcp(\"\");\n    s.sync_mcp(dir);")
    src = once(src, "    s.settings_pages_mut().project.extensions.tab = tab;", "    #[cfg(target_os = \"android\")]\n    { s.settings_pages_mut().project.extensions.android_skill_preview = AndroidSkillState::default(); }\n    s.settings_pages_mut().project.extensions.tab = tab;")
    src = once(src, "    pub(super) trait ProjectExtensionsOps: 'static {\n", "    pub(super) trait ProjectExtensionsOps: 'static {\n        #[cfg(target_os = \"android\")]\n        fn local_skill_panel(&self, s: &dyn SettingsHost, p: &Pal, dir: &str) -> El;\n")
    src = once(src, "    impl<H: SettingsHost + 'static> ProjectExtensionsOps for H {\n", "    impl<H: SettingsHost + 'static> ProjectExtensionsOps for H {\n        #[cfg(target_os = \"android\")]\n        fn local_skill_panel(&self, s: &dyn SettingsHost, p: &Pal, dir: &str) -> El { super::android_skill_panel::<H>(s, p, dir) }\n")
    const section = 'ops.section(s, p, SectionArgs { kind: "skills", action: ops.skills_link(p), empty: own.is_empty(), status: None, cards: split("skills", &own, &shared, make_rows), sources_failed: st.sources.failed() })'
    src = once(src, section, 'let standard = ' + section + ';\n            #[cfg(target_os = "android")]\n            let standard = col().w_full().gap(16.0).child(ops.local_skill_panel(s, p, &x.directory)).child(standard);\n            standard')
    return src + '\n#[cfg(target_os = "android")]\npub(crate) mod android_skill_reader {\n' + reader() + '\n}\n' + view
  })
  adapt(jobs, (source) => {
    let src = source.replaceAll("\r\n", "\n")
    src = once(src, "pub enum SettingsRequest {\n", "pub enum SettingsRequest {\n    #[cfg(target_os = \"android\")]\n    PreviewProjectSkill { server: ServerKey, base: String, dir: String, generation: u64, request: crate::pages::project_extensions::android_skill_reader::Request },\n")
    src = once(src, "pub enum SettingsReply {\n", "pub enum SettingsReply {\n    #[cfg(target_os = \"android\")]\n    ProjectSkillPreviewLoaded { server: ServerKey, base: String, dir: String, generation: u64, result: crate::pages::project_extensions::android_skill_reader::Outcome },\n")
    const execute = "pub async fn execute_request(srv: &Server, request: SettingsRequest) -> SettingsReply {\n    match request {\n"
    src = once(src, execute, execute + worker)
    const apply = "        SettingsReply::ProjectExtensionsLoaded { server, dir, plugins, skills, sources, lsps } => {\n"
    src = once(src, apply, reply + apply)
    return src
  })
}
