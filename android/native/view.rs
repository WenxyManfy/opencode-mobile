use crate::{Page, Phase, State};
use rune::{
    Color, Cx, El, Icon, ScrollSpec, TextEdit, TextStyle, Tx, col, el, icon, row, text, text_input,
};
use rune_kit_core::{Kit, Markdown, MarkdownStyle};
use rune_theme_opencode::{icons, kit};
use serde_json::json;

include!(concat!(env!("OUT_DIR"), "/wordmark.rs"));

fn logo(k: &Kit) -> El {
    let scale = 160.0 / 234.0;
    let ink = k.c.text_base.alpha(if k.dark { 0.36 } else { 0.30 });
    let shade = k.c.text_base.alpha(if k.dark { 0.14 } else { 0.11 });
    el().role("img")
        .label("OpenCode")
        .size(160., 42. * scale)
        .children(RECTS.iter().map(|&(x, y, w, h, weak)| {
            el().absolute(x * scale, y * scale)
                .size(w * scale, h * scale)
                .fill(if weak { shade } else { ink })
        }))
}

pub(crate) fn label(value: impl Into<String>, style: TextStyle, color: Color) -> El {
    text(value.into()).font(style).color(color)
}

pub(crate) fn action(name: &'static str, glyph: &'static Icon, k: &Kit) -> El {
    el().key(name)
        .label(name)
        .focusable(true)
        .size(44., 44.)
        .center()
        .radius(9.)
        .child(icon(glyph, 20.).color(k.c.icon_base))
}

pub(crate) fn button(name: &'static str, primary: bool, k: &Kit) -> El {
    let (bg, fg) = if primary {
        (k.c.bg_inverse, k.c.text_inverse)
    } else {
        (k.c.layer_02, k.c.text_base)
    };
    el().key(name)
        .label(name)
        .focusable(true)
        .px(14.)
        .min_h(44.)
        .radius(9.)
        .fill(bg)
        .center()
        .child(label(name, k.ty.body_medium, fg))
}

pub(crate) fn field<F>(
    name: &'static str,
    value: &TextEdit,
    hint: &'static str,
    edit: F,
    k: &Kit,
) -> El
where
    F: 'static + Fn(&mut State) -> &mut TextEdit,
{
    col()
        .w_full()
        .gap(6.)
        .child(label(name, k.ty.ui_medium, k.c.text_muted))
        .child(
            text_input(value, k.ty.body)
                .key(name)
                .label(name)
                .single_line()
                .w_full()
                .h(46.)
                .px(12.)
                .py(12.)
                .fill(k.c.layer_01)
                .radius(8.)
                .border(1., k.c.border_base)
                .color(k.c.text_base)
                .placeholder(hint, k.c.text_faint)
                .on_edit(edit),
        )
}

fn header(s: &State, k: &Kit, wide: bool) -> El {
    let title = match s.page {
        Page::Chat => &s.session.title,
        Page::Sessions => "Сессии",
        Page::Provider => "Подключение модели",
        Page::Files => "Файлы",
        Page::Terminal => "Терминал",
        Page::Manage(_) => "Свойства",
        Page::Folder => "Новая папка",
        Page::Delete(_) => "Удаление",
        Page::Discard { .. } => "Несохранённые изменения",
        Page::Editor { new: true } => "Новый файл",
        Page::Editor { new: false } => &s.files.name.text,
        Page::Review { .. } => "Изменения",
    };
    let mut bar = row().w_full().px(4.).h(52.).center_y();
    if s.page != Page::Chat {
        bar = bar.child(
            action("Назад", &icons::ARROW_LEFT, k)
                .disabled(!s.ready())
                .on_press(State::navigate_back),
        );
    } else if !wide {
        bar = bar.child(
            action("Сессии", &icons::SIDEBAR, k)
                .disabled(!s.ready())
                .on_press(|s: &mut State| s.page = Page::Sessions),
        );
    }
    bar = bar.child(
        label(title, k.ty.body_medium, k.c.text_base)
            .pl(6.)
            .grow(1.)
            .min_w(0.)
            .truncate(),
    );
    if s.page == Page::Chat {
        bar = bar
            .child(
                action(
                    "Терминал",
                    if s.terminal.running() {
                        &icons::TERMINAL_ACTIVE
                    } else {
                        &icons::TERMINAL
                    },
                    k,
                )
                .disabled(!s.ready())
                .on_press(State::show_terminal),
            )
            .child(
                action("Файлы", &icons::FOLDER, k)
                    .disabled(!s.ready())
                    .on_press(|s: &mut State| s.request(json!({"op":"files"}))),
            )
            .child(
                action("Модель", &icons::SERVER, k)
                    .disabled(!s.ready())
                    .on_press(|s: &mut State| s.page = Page::Provider),
            );
    }
    if s.page == Page::Files {
        bar = crate::files::toolbar(bar, s, k);
    }
    if s.page == Page::Terminal {
        bar = crate::terminal::toolbar(bar, s, k);
    }
    if matches!(s.page, Page::Editor { .. }) {
        bar = bar.child(
            action("Посмотреть изменения", &icons::REVIEW, k)
                .disabled(!s.ready() || !s.files.can_review())
                .on_press(State::review),
        );
    }
    if !wide && (s.page == Page::Chat || s.page == Page::Sessions) {
        bar = bar.child(
            action("Новая сессия", &icons::NEW_SESSION, k)
                .disabled(!s.ready())
                .on_press(|s: &mut State| s.request(json!({"op":"new"}))),
        );
    }
    bar
}

fn sessions(s: &State, k: &Kit, wide: bool) -> El {
    let mut panel = col().h_full().min_h(0.).px(10.).gap(6.).fill(k.c.layer_01);
    if wide {
        panel = panel.w(244.).child(
            row()
                .w_full()
                .center_y()
                .h(52.)
                .pl(10.)
                .child(label("OpenCode", k.ty.body_medium, k.c.text_base).grow(1.))
                .child(
                    action("Новая сессия", &icons::NEW_SESSION, k)
                        .disabled(!s.ready())
                        .on_press(|s: &mut State| s.request(json!({"op":"new"}))),
                ),
        );
    } else {
        panel = panel.w_full();
    }
    panel
        .child(
            row()
                .center_y()
                .gap(8.)
                .px(10.)
                .py(8.)
                .child(icon(&icons::FOLDER, 16.).color(k.c.icon_muted))
                .child(label("Workspace", k.ty.ui_medium, k.c.text_muted)),
        )
        .child(
            col()
                .key("history")
                .grow(1.)
                .min_h(0.)
                .w_full()
                .scroll(ScrollSpec::default())
                .gap(3.)
                .children(s.session.sessions.iter().map(|session| {
                    let id = session.id.clone();
                    let item = row()
                        .key(format!("session-{id}"))
                        .h(46.)
                        .w_full()
                        .center_y()
                        .radius(8.)
                        .px(12.)
                        .disabled(!s.ready())
                        .child(
                            label(&session.title, k.ty.ui, k.c.text_base)
                                .truncate()
                                .grow(1.)
                                .min_w(0.),
                        )
                        .on_press(move |s: &mut State| s.request(json!({"op":"open","id":id})));
                    if session.id == s.session.id {
                        item.fill(k.c.layer_03)
                    } else {
                        item
                    }
                })),
        )
        .child(
            label(
                format!("OpenCode {}  ·  Bun {}", s.session.version, s.session.bun),
                k.ty.small,
                k.c.text_muted,
            )
            .padding(12.),
        )
}

fn chat(s: &State, k: &Kit, width: f32, compact: bool) -> El {
    let margin = ((width - 740.) / 2.).max(12.);
    let mut area = col().w_full().grow(1.).min_h(0.).px(margin).pb(12.).gap(8.);
    if compact && s.session.messages.is_empty() {
        area = area.child(el().grow(1.).min_h(0.));
    } else if s.session.messages.is_empty() {
        area = area.child(
            col()
                .w_full()
                .grow(1.)
                .center()
                .gap(14.)
                .child(logo(k))
                .child(
                    row()
                        .center_y()
                        .gap(6.)
                        .child(icon(&icons::FOLDER, 16.).color(k.c.icon_muted))
                        .child(label("Workspace", k.ty.ui, k.c.text_muted)),
                ),
        );
    } else {
        let messages = col()
            .key("messages")
            .w_full()
            .grow(1.)
            .min_h(0.)
            .px(4.)
            .py(14.)
            .gap(18.)
            .scroll(ScrollSpec::stick_bottom())
            .children(s.session.messages.iter().enumerate().map(|(i, m)| {
                if m.role == "user" {
                    label(&m.text, k.ty.body, k.c.text_base)
                        .selectable(true)
                        .wrap()
                        .w_full()
                        .key(format!("msg-{i}"))
                        .padding(14.)
                        .fill(k.c.layer_02)
                        .radius(12.)
                } else {
                    let available = (width - 2. * margin - 8.).max(80.);
                    let style = MarkdownStyle::from_kit(k)
                        .body_font(k.ty.body)
                        .inline_code_font(1., 530.)
                        .inline_code_pad(4.)
                        .code_block(k.c.layer_01, k.c.border_base)
                        .code_block_font(k.ty.mono)
                        .quote(k.c.border_base, 0.5, 8., k.c.text_muted)
                        .text_width(available);
                    let dark = k.dark;
                    let body = Markdown::new(&m.text)
                        .key(format!("answer-{i}"))
                        .selectable(true)
                        .streaming(s.generating() && i + 1 == s.session.messages.len())
                        .wrap_anywhere(true)
                        .scroll_wide(true)
                        .wrap_code(available < 560.)
                        .code_frame_key((i, dark))
                        .code_frame(move |card, frame| {
                            let k = kit(dark);
                            let code = frame.source.to_owned();
                            col()
                                .w_full()
                                .key(format!("code-{i}-{}", frame.index))
                                .child(
                                    row()
                                        .center_y()
                                        .w_full()
                                        .pl(10.)
                                        .child(
                                            label(
                                                frame.language.unwrap_or("Код"),
                                                k.ty.small,
                                                k.c.text_muted,
                                            )
                                            .truncate()
                                            .grow(1.)
                                            .min_w(0.),
                                        )
                                        .child(
                                            action("Копировать код", &icons::COPY, k)
                                                .key(format!("code-copy-{i}-{}", frame.index))
                                                .on_press(move |_: &mut State, tx: &mut Tx| {
                                                    tx.copy(code.clone())
                                                }),
                                        ),
                                )
                                .child(card)
                        })
                        .render(&style);
                    col()
                        .key(format!("msg-{i}"))
                        .w_full()
                        .gap(6.)
                        .child(body)
                        .child(
                            action("Копировать", &icons::COPY, k)
                                .key(format!("copy-{i}"))
                                .on_press(move |s: &mut State, tx: &mut Tx| {
                                    if let Some(m) = s.session.messages.get(i) {
                                        tx.copy(m.text.clone());
                                    }
                                }),
                        )
                }
            }));
        area = area.child(messages);
    }
    if let Phase::Permission { text, .. } = &s.phase {
        area = area.child(
            col()
                .w_full()
                .padding(12.)
                .radius(12.)
                .border(1., k.c.border_strong)
                .gap(8.)
                .child(
                    label(
                        format!("Разрешить изменение?\n{text}"),
                        k.ty.body,
                        k.c.text_base,
                    )
                    .wrap()
                    .w_full(),
                )
                .child(
                    row()
                        .gap(8.)
                        .child(
                            button("Отклонить", false, k).on_press(|s: &mut State| s.reply(false)),
                        )
                        .child(
                            button("Разрешить раз", true, k)
                                .on_press(|s: &mut State| s.reply(true)),
                        ),
                ),
        );
    }
    let provider = if s.session.model.is_empty() {
        "Выбрать модель"
    } else {
        s.session.model.as_str()
    };
    let submit = if s.generating() {
        action("Остановить", &icons::STOP, k)
            .fill(k.c.layer_03)
            .on_press(|s: &mut State| s.write(json!({"op":"stop"})))
    } else {
        let enabled = s.ready() && (!s.draft.text.trim().is_empty() || s.session.model.is_empty());
        el().key("send")
            .label("Отправить")
            .size(40., 40.)
            .radius(10.)
            .center()
            .disabled(!enabled)
            .fill(if enabled {
                k.c.bg_inverse
            } else {
                k.c.layer_03
            })
            .child(icon(&icons::ARROW_UP, 22.).color(if enabled {
                k.c.text_inverse
            } else {
                k.c.text_muted
            }))
            .on_press(State::send)
    };
    let field = text_input(&s.draft, k.ty.body)
        .key("composer")
        .label("Запрос")
        .padding(6.)
        .color(k.c.text_base)
        .placeholder("Спросите о проекте…", k.c.text_muted)
        .on_edit(|s: &mut State| &mut s.draft)
        .on_submit(State::send);
    if compact {
        return area.child(
            row()
                .w_full()
                .center_y()
                .padding(5.)
                .gap(6.)
                .fill(k.c.layer_01)
                .border(1., k.c.border_base)
                .radius(12.)
                .child(field.grow(1.).min_w(0.).h(44.))
                .child(submit),
        );
    }
    area.child(
        col()
            .w_full()
            .padding(9.)
            .gap(6.)
            .fill(k.c.layer_01)
            .border(1., k.c.border_base)
            .radius(15.)
            .child(field.w_full().h(56.))
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(6.)
                    .child(
                        row()
                            .h(44.)
                            .px(6.)
                            .center_y()
                            .gap(4.)
                            .disabled(!s.ready())
                            .child(label(
                                if s.plan { "Plan" } else { "Build" },
                                k.ty.ui_medium,
                                k.c.text_base,
                            ))
                            .child(icon(&icons::CHEVRON_DOWN, 14.).color(k.c.icon_muted))
                            .on_press(|s: &mut State| s.plan = !s.plan),
                    )
                    .child(
                        label(provider, k.ty.ui, k.c.text_muted)
                            .grow(1.)
                            .min_w(0.)
                            .truncate()
                            .py(10.)
                            .disabled(!s.ready())
                            .on_press(|s: &mut State| s.page = Page::Provider),
                    )
                    .child(submit),
            ),
    )
}

fn provider(s: &State, k: &Kit) -> El {
    let mut form=col().key("provider").grow(1.).min_h(0.).w_full().padding(18.).gap(14.).scroll(ScrollSpec::default())
        .child(label("OpenAI-совместимый API",k.ty.body_medium,k.c.text_base))
        .child(field("Базовый URL",&s.address,"https://api.openai.com/v1",|s|&mut s.address,k))
        .child(field("Модель",&s.model,"Идентификатор модели",|s|&mut s.model,k))
        .child(field("Ключ API",&s.key,"Ключ провайдера",|s|&mut s.key,k))
        .child(row().w_full().h(46.).center_y().justify_between()
            .child(label("Протокол",k.ty.ui,k.c.text_muted))
            .child(button(if s.responses {"Responses"} else {"Chat Completions"},false,k).on_press(|s:&mut State|s.responses=!s.responses)))
        .child(label("Ключ хранится в памяти до отключения или завершения процесса. Запросы и контекст проекта получит указанный провайдер.",k.ty.ui,k.c.text_muted).w_full().wrap())
        .child(button("Применить",true,k).w_full().disabled(!s.ready() || s.key.text.is_empty() || s.model.text.trim().is_empty())
            .on_press(|s:&mut State| {
                s.request(json!({"op":"connect","model":s.model.text,"url":s.address.text,"key":s.key.text,"responses":s.responses}));
                s.key.clear();
            }));
    if !s.session.model.is_empty() {
        form = form.child(
            button("Отключить", false, k)
                .w_full()
                .disabled(!s.ready())
                .on_press(|s: &mut State| {
                    s.key.clear();
                    s.request(json!({"op":"disconnect"}));
                }),
        );
    }
    form
}

pub fn screen(s: &State, cx: &mut Cx<State>) -> El {
    let k = kit(cx.system_dark());
    let [top, right, bottom, left] = cx.safe_area();
    let width = cx.window_width() - left - right;
    let compact = cx.window_height() - top - bottom.max(cx.keyboard_inset()) < 290.;
    let wide = width >= 768. && cx.window_height() >= 500. && s.page == Page::Chat;
    let mut canvas = row()
        .w_full()
        .h_full()
        .pt(top)
        .pb(bottom.max(cx.keyboard_inset()))
        .pl(left)
        .pr(right)
        .fill(k.c.bg_base);
    if let Phase::Offline(reason) = &s.phase {
        return canvas.center().child(
            col()
                .center()
                .gap(16.)
                .padding(18.)
                .child(logo(k))
                .child(label(reason, k.ty.body, k.c.text_muted).wrap())
                .child(button("Повторить", true, k).on_press(|s: &mut State| {
                    if let Some(w) = s.wake.clone() {
                        s.start(w)
                    }
                })),
        );
    }
    if matches!(s.phase, Phase::Starting) {
        return canvas
            .center()
            .child(col().center().gap(18.).child(logo(k)).child(label(
                "Запуск локального ядра…",
                k.ty.ui,
                k.c.text_muted,
            )));
    }
    if wide {
        canvas = canvas.child(sessions(s, k, true));
    }
    if s.page != Page::Chat {
        canvas = canvas.on_back_gesture(|s: &mut State, event, _| {
            if event == rune::BackGestureEvent::Committed && s.ready() {
                s.navigate_back();
            }
            true
        });
    }
    let mut body = col().h_full().grow(1.).min_w(0.).child(header(s, k, wide));
    if !s.notice.is_empty() {
        body = body.child(
            label(&s.notice, k.ty.ui, k.c.text_muted)
                .w_full()
                .px(16.)
                .py(5.)
                .wrap(),
        );
    }
    let content = match s.page {
        Page::Chat => chat(s, k, if wide { width - 244. } else { width }, compact),
        Page::Sessions => col()
            .w_full()
            .grow(1.)
            .min_h(0.)
            .child(sessions(s, k, false)),
        Page::Provider => provider(s, k),
        Page::Files => crate::files::view(s, k),
        Page::Folder | Page::Manage(_) | Page::Delete(_) => crate::files::manage(s, k),
        Page::Editor { new } => crate::files::editor(s, k, new, compact),
        Page::Review { .. } => crate::files::review(s, k, width),
        Page::Terminal => crate::terminal::view(s, k, compact),
        Page::Discard { .. } => col()
            .w_full()
            .center()
            .grow(1.)
            .padding(14.)
            .gap(12.)
            .child(
                label(
                    "Закрыть файл без сохранения?",
                    k.ty.body_medium,
                    k.c.text_base,
                )
                .wrap(),
            )
            .child(button("Продолжить редактирование", true, k).on_press(State::navigate_back))
            .child(
                button("Закрыть без сохранения", false, k)
                    .on_press(|s: &mut State| s.page = Page::Files),
            ),
    };
    canvas.child(body.child(content))
}
