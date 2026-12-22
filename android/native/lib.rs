#![forbid(unsafe_code)]

mod bridge;
mod files;
mod terminal;
#[cfg(test)]
mod tests;
mod view;

use bridge::{Bridge, Event, Message, Snapshot};
use rune::{App, AppSpec, Key, TextEdit, Tx, Waker};
use serde_json::{Value, json};

#[derive(Default, PartialEq)]
enum Page {
    #[default]
    Chat,
    Sessions,
    Provider,
    Files,
    Folder,
    Manage(usize),
    Delete(usize),
    Terminal,
    Editor {
        new: bool,
    },
    Review {
        new: bool,
    },
    Discard {
        new: bool,
    },
}

#[derive(Default)]
enum Phase {
    #[default]
    Starting,
    Offline(String),
    Ready,
    Waiting,
    Generating,
    Permission {
        id: String,
        text: String,
    },
}

#[derive(Default)]
struct State {
    bridge: Option<Bridge>,
    wake: Option<Waker>,
    phase: Phase,
    page: Page,
    session: Snapshot,
    draft: TextEdit,
    address: TextEdit,
    model: TextEdit,
    key: TextEdit,
    responses: bool,
    plan: bool,
    files: files::Browser,
    terminal: terminal::Terminal,
    notice: String,
}

impl State {
    fn init() -> Self {
        Self {
            address: TextEdit::new("https://api.openai.com/v1"),
            key: TextEdit::new("").secure(),
            ..Self::default()
        }
    }
    fn start(&mut self, wake: Waker) {
        self.phase = Phase::Starting;
        self.wake = Some(wake.clone());
        self.bridge = Some(Bridge::start(wake));
    }
    fn ready(&self) -> bool {
        matches!(self.phase, Phase::Ready)
    }
    fn generating(&self) -> bool {
        matches!(self.phase, Phase::Generating | Phase::Permission { .. })
    }
    fn request(&mut self, data: Value) {
        if !self.ready() {
            return;
        }
        self.notice.clear();
        self.phase = Phase::Waiting;
        self.write(data);
    }
    fn write(&mut self, data: Value) {
        if self
            .bridge
            .as_ref()
            .is_none_or(|b| b.input.send(data).is_err())
        {
            self.phase = Phase::Offline("Нет связи с локальным ядром".into());
        }
    }
    fn send(&mut self, tx: &mut Tx) {
        if !self.ready() {
            return;
        }
        if self.session.model.is_empty() {
            self.page = Page::Provider;
            return;
        }
        let text = self.draft.text.trim().to_owned();
        if text.is_empty() {
            return;
        }
        self.notice.clear();
        self.phase = Phase::Generating;
        self.write(json!({"op":"prompt","text":text,"agent":if self.plan {"plan"} else {"build"}}));
        self.session.messages.push(Message {
            role: "user".into(),
            text,
        });
        self.draft.clear();
        tx.scroll_to_bottom("messages");
    }
    fn reply(&mut self, allow: bool) {
        if let Phase::Permission { id, .. } = &self.phase {
            let request = json!({"op":"reply","id":id,"allow":allow});
            self.phase = Phase::Generating;
            self.write(request);
        }
    }
    fn navigate_back(&mut self) {
        self.notice.clear();
        if self.page == Page::Provider {
            self.key.clear();
        }
        self.page = match self.page {
            Page::Editor { new } if self.files.dirty(new) => Page::Discard { new },
            Page::Review { new } => {
                self.files.diff = Default::default();
                Page::Editor { new }
            }
            Page::Discard { new } => Page::Editor { new },
            Page::Editor { .. } | Page::Manage(_) | Page::Folder => Page::Files,
            Page::Delete(i) => Page::Manage(i),
            Page::Files if !self.files.list.path.is_empty() => {
                let parent = self.files.list.path.rsplit_once('/').map_or("", |(p, _)| p);
                self.request(json!({"op":"files", "path":parent}));
                Page::Files
            }
            _ => Page::Chat,
        };
    }
    fn poll(&mut self, _now: f64, tx: &mut Tx) -> bool {
        let mut count = 0;
        let mut units = 0;
        while count < 64 && units < 65536 {
            let Some(event) = self.bridge.as_ref().and_then(|b| b.output.try_recv().ok()) else {
                break;
            };
            count += 1;
            match event {
                Event::State(snapshot) => {
                    if snapshot.id != self.session.id {
                        self.draft.clear();
                    }
                    self.plan = snapshot.agent == "plan";
                    self.session = snapshot;
                    self.page = Page::Chat;
                    self.phase = Phase::Ready;
                    self.notice.clear();
                    tx.scroll_to_bottom("messages");
                }
                Event::Files(list) => {
                    self.files.loaded(list);
                    self.phase = Phase::Ready;
                    self.page = Page::Files;
                }
                Event::File {
                    path,
                    text,
                    revision,
                    saved,
                } => {
                    self.files.open(path, text, revision);
                    self.phase = Phase::Ready;
                    if saved {
                        self.page = Page::Files;
                        self.refresh();
                    } else {
                        self.page = Page::Editor { new: false };
                    }
                }
                Event::Pty { event, text } => {
                    units += self.terminal.receive(event, text);
                }
                Event::Delta { text } => {
                    if let Some(last) = self
                        .session
                        .messages
                        .last_mut()
                        .filter(|m| m.role == "assistant")
                    {
                        last.text.push_str(&text);
                    } else {
                        self.session.messages.push(Message {
                            role: "assistant".into(),
                            text,
                        });
                    }
                    self.notice.clear();
                }
                Event::Permission { id, text } => {
                    self.phase = Phase::Permission { id, text };
                }
                Event::Tool { text } | Event::Notice { text } => {
                    self.notice = text;
                }
                Event::Error { text } => {
                    self.notice = text;
                    self.phase = Phase::Ready;
                }
                Event::Offline(reason) => {
                    self.phase = Phase::Offline(reason);
                    self.bridge = None;
                    self.terminal = terminal::Terminal::default();
                }
            }
        }
        if units > 0 && self.bridge.is_some() {
            self.terminal.update_history();
            self.write(json!({"op":"term-ack", "units":units}));
        }
        if (count == 64 || units >= 65536)
            && let Some(wake) = &self.wake
        {
            wake();
        }
        count > 0
    }
}

fn app_spec() -> AppSpec<State> {
    let mut spec = AppSpec::new(
        "OpenCode Preview",
        (390.0, 844.0),
        State::init,
        view::screen,
    );
    spec.fonts = rune_theme_opencode::FONTS;
    spec.families = rune_theme_opencode::FAMILIES;
    spec.setup = Some(State::start);
    spec.poll = Some(State::poll);
    spec.on_key = Some(|s, event, _| {
        if event.key == Key::Escape && s.ready() && s.page != Page::Chat {
            s.navigate_back();
            return true;
        }
        false
    });
    spec
}

pub fn start() {
    App::new(app_spec()).run();
}

#[cfg(all(feature = "preview", not(target_os = "android")))]
pub fn preview() {
    let mut spec = app_spec();
    if std::env::args().any(|a| a == "--snap") {
        spec.setup = None;
        spec.init = || {
            let mut s = State::init();
            s.phase = Phase::Ready;
            s.session.title = "Новая сессия".into();
            s.session.sessions.push(bridge::Session {
                id: String::new(),
                title: s.session.title.clone(),
            });
            let versions: Value =
                serde_json::from_str(include_str!("../../versions.json")).unwrap();
            s.session.version = versions["opencode"].as_str().unwrap().to_string();
            s.session.bun = versions["bun"].as_str().unwrap().to_string();
            s
        };
        spec.scenes = &[
            ("provider", |s| s.page = Page::Provider),
            ("editor", |s| {
                s.page = Page::Editor { new: false };
                s.files.list.path = "src".into();
                s.files.open("src/main.ts".into(), "export function greet(name: string) {\n  return `Привет, ${name}!`\n}\n\nconsole.log(greet(\"Android\"))\n".into(), String::new());
                s.files.document = TextEdit::new(
                    "// Точка входа\nexport function greet(name: string) {\n  return `Привет, ${name}!`\n}\n\nconsole.log(greet(\"Android\"))\n",
                );
            }),
            ("review", |s| {
                s.page = Page::Editor { new: false };
                s.files.list.path = "src".into();
                s.files.open(
                    "src/main.ts".into(),
                    "function greet(name: string) {\n  return `Привет, ${name}!`\n}\n".into(),
                    String::new(),
                );
                s.files.document = TextEdit::new(
                    "export function greet(name: string) {\n  return `Привет, ${name}!`\n}\n\nconsole.log(greet(\"Android\"))\n",
                );
                s.review();
            }),
            ("terminal", terminal::example),
            ("files", |s| {
                s.page = Page::Files;
                s.files.list.items = [
                    ("assets", true),
                    ("src", true),
                    ("tests", true),
                    (".gitignore", false),
                    ("bun.lock", false),
                    ("package.json", false),
                    ("README.md", false),
                    ("tsconfig.json", false),
                ]
                .into_iter()
                .map(|(name, folder)| bridge::Entry {
                    name: name.into(),
                    folder,
                })
                .collect();
                s.files.list.total = s.files.list.items.len();
            }),
            ("markdown", |s| {
                s.session.title = "Функция приветствия".into();
                s.session.sessions[0].title = s.session.title.clone();
                s.session.messages = vec![
                    Message {role: "user".into(), text: "Как вывести приветствие на TypeScript?".into()},
                    Message {role: "assistant".into(), text: "Создайте файл `src/main.ts` и добавьте функцию **greet**:\n\n```ts\nfunction greet(name: string) {\n  return `Привет, ${name}!`\n}\n\nconsole.log(greet(\"Android\"))\n```\n\nНа экране появится `Привет, Android!`.".into()},
                ];
            }),
        ];
    }
    App::new(spec).run();
}

rune::android_main!(start);
