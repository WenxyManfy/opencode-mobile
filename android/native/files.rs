use crate::bridge::Listing;
use crate::view::{action, button, field, label};
use crate::{Page, State};
use rune::{El, ScrollSpec, TextEdit, Tx, col, icon, row, text_input};
use rune_kit_core::diff::{DiffLabel, DiffMode, DiffState, DiffView, FileDiff, FoldRow};
use rune_kit_core::{
    Kit,
    syntax::{Highlighter, SyntaxTheme, lang_for_path},
};
use rune_theme_opencode::{icons, tree_icons};
use serde_json::json;

#[derive(Default)]
pub(crate) struct Browser {
    pub list: Listing,
    pub name: TextEdit,
    pub document: TextEdit,
    pub diff: DiffState,
    filter: TextEdit,
    revision: String,
    original: String,
}

impl Browser {
    pub fn loaded(&mut self, list: Listing) {
        if self.list.path != list.path || self.list.offset != list.offset {
            self.filter = TextEdit::default();
        }
        self.list = list;
        self.open(String::new(), String::new(), String::new());
    }

    pub fn open(&mut self, path: String, text: String, revision: String) {
        self.diff = DiffState::default();
        self.name = TextEdit::new(path.rsplit('/').next().unwrap_or_default());
        self.document = TextEdit::new(&text);
        self.original = text;
        self.revision = revision;
    }

    pub fn dirty(&self, new: bool) -> bool {
        self.document.text != self.original || (new && !self.name.text.is_empty())
    }

    pub fn can_review(&self) -> bool {
        self.document.text != self.original && self.document.text.len() <= 128 * 1024
    }

    fn path(&self, name: &str) -> String {
        if self.list.path.is_empty() {
            name.to_owned()
        } else {
            format!("{}/{name}", self.list.path)
        }
    }
}

impl State {
    pub(crate) fn refresh(&mut self) {
        let list = &self.files.list;
        self.request(json!({"op":"files", "path":list.path, "offset":list.offset}));
    }

    fn start_file(&mut self, tx: &mut Tx) {
        self.files.open(String::new(), String::new(), String::new());
        self.notice.clear();
        self.page = Page::Editor { new: true };
        tx.focus("Имя файла", false);
    }

    pub(crate) fn review(&mut self) {
        let Page::Editor { new } = self.page else {
            return;
        };
        let f = &mut self.files;
        if !f.can_review() {
            return;
        }
        let path = f.path(if f.name.text.is_empty() {
            "Новый файл"
        } else {
            &f.name.text
        });
        let change = FileDiff::from_texts(path, &f.original, &f.document.text);
        f.diff = DiffState::new(vec![change]);
        f.diff.set_wrap(true);
        f.diff.set_mode(DiffMode::Unified);
        self.page = Page::Review { new };
        self.notice.clear();
    }

    fn save(&mut self) {
        let (Page::Editor { new } | Page::Review { new }) = self.page else {
            return;
        };
        let f = &self.files;
        if !component(&f.name.text) {
            return;
        }
        self.request(
            json!({"op":"save", "path":f.path(&f.name.text), "text":f.document.text,
            "id":if new { "new" } else { "edit" }, "revision":f.revision}),
        );
    }

    fn apply_name(&mut self) {
        let f = &self.files;
        let name = &f.name.text;
        if !component(name) {
            return;
        }
        let request = match self.page {
            Page::Folder => json!({"op":"mkdir", "path":f.path(name)}),
            Page::Manage(i) => {
                let entry = &f.list.items[i];
                json!({"op":"rename", "path":f.path(&entry.name), "name":name,
                    "folder":entry.folder, "offset":f.list.offset})
            }
            _ => return,
        };
        self.request(request);
    }
}

fn component(name: &str) -> bool {
    !name.is_empty()
        && name == name.trim()
        && !name.contains(['/', '\\'])
        && name != "."
        && name != ".."
}

pub(crate) fn toolbar(bar: El, s: &State, k: &Kit) -> El {
    bar.child(
        action("Создать файл", &icons::PLUS, k)
            .disabled(!s.ready())
            .on_press(State::start_file),
    )
    .child(
        action("Создать папку", &icons::FOLDER_ADD_LEFT, k)
            .disabled(!s.ready())
            .on_press(|s: &mut State, tx: &mut Tx| {
                s.files.name = TextEdit::default();
                s.notice.clear();
                s.page = Page::Folder;
                tx.focus("Имя папки", false);
            }),
    )
    .child(
        action("Обновить", &icons::REFRESH, k)
            .disabled(!s.ready())
            .on_press(State::refresh),
    )
}

fn pathbar(s: &State, k: &Kit) -> El {
    let path = &s.files.list.path;
    let mut bar = row().h(44.).w_full().center_y().gap(4.).child(
        row()
            .center_y()
            .h(44.)
            .gap(6.)
            .key("root")
            .label("Корень Workspace")
            .disabled(!s.ready())
            .child(icon(&icons::FOLDER, 18.).color(k.c.icon_muted))
            .child(label("Workspace", k.ty.ui_medium, k.c.text_base))
            .on_press(|s: &mut State| s.request(json!({"op":"files"}))),
    );
    if !path.is_empty() {
        bar = bar
            .child(icon(&icons::CHEVRON_RIGHT, 14.).color(k.c.icon_muted))
            .child(
                label(path.replace('/', " / "), k.ty.ui, k.c.text_muted)
                    .truncate()
                    .min_w(0.)
                    .grow(1.),
            );
    }
    bar
}

pub(crate) fn view(s: &State, k: &Kit) -> El {
    let f = &s.files;
    let list = &f.list;
    let query = f.filter.text.trim().to_lowercase();
    let filter = row()
        .h(44.)
        .w_full()
        .px(12.)
        .gap(8.)
        .center_y()
        .fill(k.c.layer_01)
        .radius(9.)
        .child(icon(&icons::MAGNIFYING_GLASS, 17.).color(k.c.icon_muted))
        .child(
            text_input(&f.filter, k.ty.body)
                .key("filter")
                .label("Фильтр файлов")
                .single_line()
                .grow(1.)
                .min_w(0.)
                .h(44.)
                .py(11.)
                .color(k.c.text_base)
                .placeholder(
                    if list.total > list.items.len() {
                        "Фильтр на странице"
                    } else {
                        "Найти в папке"
                    },
                    k.c.text_muted,
                )
                .on_edit(|s: &mut State| &mut s.files.filter),
        );
    let mut rows = col()
        .key(format!("files-{}-{}", list.path, list.offset))
        .w_full()
        .min_h(0.)
        .grow(1.)
        .scroll(ScrollSpec::default());
    let mut matches = 0;
    for (index, entry) in list.items.iter().enumerate() {
        if !entry.name.to_lowercase().contains(&query) {
            continue;
        }
        matches += 1;
        let glyph = if entry.folder {
            tree_icons::CHEVRON
        } else {
            tree_icons::file(&entry.name).icon()
        };
        let op = if entry.folder { "files" } else { "read" };
        let path = f.path(&entry.name);
        let open = row()
            .key(format!("open-{index}"))
            .label(&entry.name)
            .h(48.)
            .min_w(0.)
            .grow(1.)
            .px(4.)
            .gap(10.)
            .center_y()
            .disabled(!s.ready())
            .child(icon(glyph, 18.).color(k.c.icon_muted))
            .child(
                label(&entry.name, k.ty.ui_medium, k.c.text_base)
                    .truncate()
                    .min_w(0.)
                    .grow(1.),
            )
            .on_press(move |s: &mut State| s.request(json!({"op":op, "path":path})));
        rows = rows.child(
            row().h(48.).center_y().w_full().child(open).child(
                action("Действия", &icons::OUTLINE_DOTS, k)
                    .key(format!("manage-{index}"))
                    .label(format!("Действия: {}", entry.name))
                    .disabled(!s.ready())
                    .on_press(move |s: &mut State| {
                        s.files.name = TextEdit::new(&s.files.list.items[index].name);
                        s.notice.clear();
                        s.page = Page::Manage(index);
                    }),
            ),
        );
    }
    if matches == 0 {
        let mut empty = col().w_full().center().pt(32.).gap(12.).child(label(
            if query.is_empty() {
                "Папка пуста"
            } else {
                "Нет совпадений"
            },
            k.ty.body,
            k.c.text_muted,
        ));
        if query.is_empty() {
            empty = empty.child(
                button("Новый файл", false, k)
                    .disabled(!s.ready())
                    .on_press(State::start_file),
            );
        }
        rows = rows.child(empty);
    }
    let mut body = col()
        .grow(1.)
        .min_h(0.)
        .w_full()
        .px(14.)
        .pb(8.)
        .gap(6.)
        .child(pathbar(s, k))
        .child(filter)
        .child(rows);
    let end = list.offset + list.items.len();
    if list.total > list.items.len() {
        body = body.child(
            row()
                .center_y()
                .w_full()
                .justify_between()
                .child(
                    action("Предыдущие", &icons::ARROW_LEFT, k)
                        .disabled(!s.ready() || list.offset == 0)
                        .on_press(|s: &mut State| {
                            s.request(json!({"op":"files", "path":s.files.list.path,
                    "offset":s.files.list.offset.saturating_sub(s.files.list.page_size)}))
                        }),
                )
                .child(label(
                    format!("{}–{} / {}", list.offset + 1, end, list.total),
                    k.ty.ui,
                    k.c.text_muted,
                ))
                .child(
                    action("Следующие", &icons::CHEVRON_RIGHT, k)
                        .disabled(!s.ready() || end >= list.total)
                        .on_press(move |s: &mut State| {
                            s.request(json!({"op":"files", "path":s.files.list.path, "offset":end}))
                        }),
                ),
        );
    }
    if list.skipped > 0 {
        body = body.child(
            label(
                format!("Скрыто ссылок и неподдерживаемых имён: {}", list.skipped),
                k.ty.small,
                k.c.text_muted,
            )
            .w_full()
            .wrap(),
        );
    }
    body
}

pub(crate) fn manage(s: &State, k: &Kit) -> El {
    let f = &s.files;
    let mut page = col()
        .w_full()
        .grow(1.)
        .min_h(0.)
        .padding(16.)
        .gap(14.)
        .scroll(ScrollSpec::default());
    let selected = match s.page {
        Page::Delete(i) => {
            let item = &f.list.items[i];
            let path = f.path(&item.name);
            let subject = if item.folder {
                "пустую папку"
            } else {
                "файл"
            };
            return page.child(label(format!("Удалить {subject} «{}»?", item.name), k.ty.body_medium, k.c.text_base).w_full().wrap())
                .child(label("Это действие нельзя отменить.", k.ty.ui, k.c.text_muted))
                .child(button("Отмена", false, k).disabled(!s.ready()).on_press(State::navigate_back))
                .child(button("Удалить навсегда", true, k).disabled(!s.ready()).on_press(move |s: &mut State| {
                    s.request(json!({"op":"remove", "path":path, "folder":s.files.list.items[i].folder, "offset":s.files.list.offset}));
                }));
        }
        Page::Manage(i) => Some((i, &f.list.items[i])),
        _ => None,
    };
    let folder = selected.is_none_or(|(_, entry)| entry.folder);
    let title = if folder {
        "Имя папки"
    } else {
        "Имя файла"
    };
    let submit = if selected.is_some() {
        "Переименовать"
    } else {
        "Создать"
    };
    let same = selected.is_some_and(|(_, item)| item.name == f.name.text);
    page = page
        .child(field(
            title,
            &f.name,
            if folder { "src" } else { "main.ts" },
            |s| &mut s.files.name,
            k,
        ))
        .child(
            button(submit, true, k)
                .disabled(!s.ready() || same || !component(&f.name.text))
                .on_press(State::apply_name),
        );
    if let Some((i, entry)) = selected {
        let path = f.path(&entry.name);
        page = page
            .child(
                button("Копировать путь", false, k)
                    .on_press(move |_: &mut State, tx: &mut Tx| tx.copy(path.clone())),
            )
            .child(button("Удалить", false, k).disabled(!s.ready()).on_press(
                move |s: &mut State| {
                    s.notice.clear();
                    s.page = Page::Delete(i);
                },
            ));
    }
    page
}

pub(crate) fn editor(s: &State, k: &Kit, new: bool, compact: bool) -> El {
    let f = &s.files;
    let mut page = col().grow(1.).min_h(0.).w_full().px(12.).pb(10.).gap(8.);
    if new {
        let name = if compact {
            text_input(&f.name, k.ty.body)
                .key("Имя файла")
                .label("Имя файла")
                .single_line()
                .w_full()
                .h(38.)
                .px(8.)
                .py(8.)
                .fill(k.c.layer_01)
                .color(k.c.text_base)
                .radius(8.)
                .placeholder("main.ts", k.c.text_muted)
                .on_edit(|s: &mut State| &mut s.files.name)
        } else {
            field("Имя файла", &f.name, "main.ts", |s| &mut s.files.name, k)
        };
        page = page.child(name.disabled(!s.ready()));
    }
    let lang = lang_for_path(&f.name.text);
    let tokens = Highlighter::builtin().highlight(lang, &f.document.text);
    let input = text_input(&f.document, k.ty.mono)
        .key("document")
        .label("Текст файла")
        .grow(1.)
        .min_h(0.)
        .w_full()
        .padding(12.)
        .radius(10.)
        .border(1., k.c.border_base)
        .fill(k.c.layer_01)
        .color(k.c.text_base)
        .spans(SyntaxTheme::from_kit(k).spans(&tokens, 0))
        .disabled(!s.ready())
        .autocorrect(false)
        .return_inserts_newline(true)
        .on_edit(|s: &mut State| &mut s.files.document);
    let save = button("Сохранить", true, k)
        .disabled(
            !s.ready()
                || !component(&f.name.text)
                || (!new && !f.dirty(false))
                || f.document.text.len() > 128 * 1024,
        )
        .on_press(State::save);
    let status = format!(
        "{} · {} / 128 КБ",
        lang.unwrap_or("UTF-8"),
        f.document.text.len().div_ceil(1024)
    );
    page.child(input).child(
        row()
            .w_full()
            .gap(6.)
            .center_y()
            .child(
                label(status, k.ty.small, k.c.text_muted)
                    .min_w(0.)
                    .grow(1.)
                    .truncate(),
            )
            .child(save),
    )
}

pub(crate) fn review(s: &State, k: &Kit, width: f32) -> El {
    let diff = DiffView::new(|s: &State| &s.files.diff, |s: &mut State| &mut s.files.diff)
        .fold_row(FoldRow::LineInfo)
        .touch_select_code(true)
        .labels(|label| {
            Some(match label {
                DiffLabel::List => "Изменения".into(),
                DiffLabel::ExpandFile => "Развернуть файл".into(),
                DiffLabel::CollapseFile => "Свернуть файл".into(),
                DiffLabel::UnchangedLines(n) | DiffLabel::UnmodifiedLines(n) => {
                    format!("Без изменений: {n}")
                }
                DiffLabel::ShowAllLines(n) | DiffLabel::ShowHiddenLines(n) => {
                    format!("Показать строки: {n}")
                }
                DiffLabel::ShowMoreLinesAbove(n) => format!("Ещё строк сверху: {n}"),
                DiffLabel::ShowMoreLinesBelow(n) => format!("Ещё строк снизу: {n}"),
                DiffLabel::NoNewlineAtEndOfFile => "Нет перевода строки в конце файла".into(),
                DiffLabel::NoChanges => "Нет изменений".into(),
                _ => return None,
            })
        })
        .build(s, k);
    let mut footer = row().w_full().center_y().padding(12.).gap(8.).child(
        button("В редактор", false, k)
            .disabled(!s.ready())
            .on_press(State::navigate_back),
    );
    if width >= 540. || s.files.diff.mode() == DiffMode::Split {
        footer = footer.child(action("Режим сравнения", &icons::SPLIT, k).on_press(
            |s: &mut State| {
                let mode = if s.files.diff.mode() == DiffMode::Split {
                    DiffMode::Unified
                } else {
                    DiffMode::Split
                };
                s.files.diff.set_mode(mode);
            },
        ));
    }
    col().w_full().grow(1.).min_h(0.).child(diff).child(
        footer.child(rune::el().grow(1.).min_w(0.)).child(
            button("Сохранить", true, k)
                .disabled(!s.ready() || !component(&s.files.name.text))
                .on_press(State::save),
        ),
    )
}
