use crate::bridge::PtyEvent;
use crate::view::{action, button, label};
use crate::{Page, State};
use rune::{
    Color, El, Key, KeyEvent, ScrollSpec, Span, TextEdit, TextStyle, Tx, col, icon, row, text_input,
};
use rune_kit_core::Kit;
use rune_theme_opencode::icons;
use serde_json::json;
use std::num::NonZeroU16;

include!(concat!(env!("OUT_DIR"), "/ansi.rs"));

const FONT: TextStyle = TextStyle::new(13., 400.).mono().lh(19.);
const SCROLLBACK: usize = 350;

#[derive(Default)]
enum Status {
    #[default]
    Idle,
    Opening,
    Running(String),
    Closing,
    Exited(String),
}

pub(crate) struct Terminal {
    status: Status,
    pub(crate) input: TextEdit,
    parser: vt100::Parser,
    history: String,
}

fn parser(rows: u16, cols: u16) -> vt100::Parser {
    vt100::Parser::new(
        NonZeroU16::new(rows).unwrap(),
        NonZeroU16::new(cols).unwrap(),
        SCROLLBACK,
    )
}

impl Default for Terminal {
    fn default() -> Self {
        Self {
            status: Status::Idle,
            input: TextEdit::default(),
            parser: parser(24, 46),
            history: String::new(),
        }
    }
}

impl Terminal {
    pub(crate) fn running(&self) -> bool {
        matches!(self.status, Status::Running(_))
    }

    pub(crate) fn receive(&mut self, event: PtyEvent, text: String) -> usize {
        match event {
            PtyEvent::Open => self.status = Status::Running(text),
            PtyEvent::Data => {
                self.parser.process(text.as_bytes());
                return text.encode_utf16().count();
            }
            PtyEvent::Exit => {
                self.status = Status::Exited(text);
                self.input = TextEdit::default();
            }
        }
        0
    }

    pub(crate) fn update_history(&mut self) {
        let screen = self.parser.screen_mut();
        let (rows, cols) = screen.size();
        self.history.clear();
        let mut offset = screen.scrollback_len();
        while offset > 0 {
            screen.set_scrollback(offset);
            let take = offset.min(rows.get() as usize);
            for line in screen.rows(0, cols.get()).take(take) {
                self.history.push_str(&line);
                self.history.push('\n');
            }
            offset -= take;
        }
        screen.set_scrollback(0);
    }

    pub(crate) fn copy(&self) -> String {
        format!("{}{}", self.history, self.parser.screen().contents())
    }
}

impl State {
    pub(crate) fn show_terminal(&mut self) {
        self.page = Page::Terminal;
        self.notice.clear();
        if matches!(self.terminal.status, Status::Idle) {
            self.start_shell();
        }
    }

    fn start_shell(&mut self) {
        let (rows, cols) = self.terminal.parser.screen().size();
        self.terminal = Terminal {
            status: Status::Opening,
            parser: parser(rows.get(), cols.get()),
            ..Terminal::default()
        };
        self.write(json!({"op":"term-open", "cols":cols, "rows":rows}));
    }

    fn resize_shell(&mut self, [_, _, width, height]: [f32; 4]) {
        let cols = NonZeroU16::new((width / 7.85).floor().clamp(16., 240.) as u16).unwrap();
        let rows =
            NonZeroU16::new((height / FONT.line_height).floor().clamp(2., 100.) as u16).unwrap();
        let t = &mut self.terminal;
        if (rows, cols) == t.parser.screen().size() {
            return;
        }
        t.parser.set_size(rows, cols);
        t.update_history();
        if self.bridge.is_some() && (t.running() || matches!(t.status, Status::Opening)) {
            self.write(json!({"op":"term-resize", "rows":rows, "cols":cols}));
        }
    }

    fn terminal_key(&mut self, key: &str, tx: &mut Tx) {
        if !self.terminal.running() {
            return;
        }
        let input = &mut self.terminal.input;
        let mut data = String::new();
        if key == "\r" || key == "\t" {
            if input.text.len() > 8191 || input.text.chars().any(char::is_control) {
                self.notice = "Введите одну строку до 8191 байта без управляющих символов.".into();
                return;
            }
            data.push_str(&input.text);
            *input = TextEdit::default();
        } else if key == "\x03" {
            *input = TextEdit::default();
        }
        data.push_str(key);
        self.notice.clear();
        self.write(json!({"op":"term-input", "text":data}));
        tx.scroll_to_bottom("terminal-output");
        tx.focus("terminal-input", false);
    }

    fn submit_command(&mut self, tx: &mut Tx) {
        self.terminal_key("\r", tx);
    }

    fn shell_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let input = &self.terminal.input;
        let code = match event.key {
            Key::Up => "\x1b[A",
            Key::Down => "\x1b[B",
            Key::Left if input.text.is_empty() => "\x1b[D",
            Key::Right if input.text.is_empty() => "\x1b[C",
            Key::Backspace if input.text.is_empty() => "\x7f",
            Key::Tab if !event.mods.shift => "\t",
            Key::Command('c') if input.selected().is_empty() => "\x03",
            Key::Command('d') => "\x04",
            Key::Command('l') => "\x0c",
            _ => return false,
        };
        self.terminal_key(code, tx);
        true
    }
}

fn color(value: vt100::Color, fallback: Color, dark: bool) -> Color {
    match value {
        vt100::Color::Default => fallback,
        vt100::Color::Rgb(r, g, b) => Color::srgb_u8(r, g, b),
        vt100::Color::Idx(i @ 0..=15) => {
            let (r, g, b) = if dark { DARK } else { LIGHT }[i as usize];
            Color::srgb_u8(r, g, b)
        }
        vt100::Color::Idx(i @ 16..=231) => {
            let x = i - 16;
            let ramp = |n: u8| if n == 0 { 0 } else { 55 + n * 40 };
            Color::srgb_u8(ramp(x / 36), ramp(x / 6 % 6), ramp(x % 6))
        }
        vt100::Color::Idx(i) => {
            let gray = 8 + (i - 232) * 10;
            Color::srgb_u8(gray, gray, gray)
        }
    }
}

// Draw one selectable string. Adjacent cells with the same attributes share a Rune span.
fn display(t: &Terminal, k: &Kit) -> (String, Vec<Span>) {
    let screen = t.parser.screen();
    let (rows, cols) = screen.size();
    let cursor = screen.cursor_position();
    let show_cursor = t.running() && !screen.hide_cursor();
    let mut text = t.history.clone();
    let mut spans: Vec<Span> = vec![];
    for r in 0..rows.get() {
        if r > 0 {
            text.push('\n')
        }
        let end = (0..cols.get()).rev().find(|&c| {
            let cell = screen.cell(r, c).unwrap();
            cell.has_contents()
                || cell.bgcolor() != vt100::Color::Default
                || cell.inverse()
                || (show_cursor && cursor == (r, c))
        });
        let Some(end) = end else { continue };
        for c in 0..=end {
            let cell = screen.cell(r, c).unwrap();
            if cell.is_wide_continuation() {
                continue;
            }
            let start = text.len();
            text.push_str(if cell.has_contents() {
                cell.contents()
            } else {
                " "
            });
            let mut fg = color(cell.fgcolor(), k.c.text_base, k.dark);
            let mut bg = color(cell.bgcolor(), k.c.bg_base, k.dark);
            if cell.inverse() ^ (show_cursor && cursor == (r, c)) {
                std::mem::swap(&mut fg, &mut bg)
            }
            if cell.dim() {
                fg = fg.alpha(0.7)
            }
            let mut span = Span::new(start, text.len()).color(fg);
            span.bg = (bg != k.c.bg_base).then_some(bg);
            span.italic = cell.italic();
            span.underline = cell.underline().then_some(fg);
            if cell.bold() {
                span = span.bold()
            }
            if let Some(last) = spans.last_mut()
                && last.end == span.start
                && last.color == span.color
                && last.bg == span.bg
                && last.weight == span.weight
                && last.italic == span.italic
                && last.underline == span.underline
            {
                last.end = span.end;
            } else {
                spans.push(span);
            }
        }
    }
    (text, spans)
}

pub(crate) fn toolbar(bar: El, s: &State, k: &Kit) -> El {
    let copy = action("Копировать вывод", &icons::COPY, k)
        .on_press(|s: &mut State, tx: &mut Tx| tx.copy(s.terminal.copy()));
    let stop = action("Завершить оболочку", &icons::STOP, k)
        .disabled(!s.terminal.running())
        .on_press(|s: &mut State| {
            s.terminal.status = Status::Closing;
            s.write(json!({"op":"term-close"}));
        });
    bar.child(copy).child(stop)
}

pub(crate) fn view(s: &State, k: &Kit, compact: bool) -> El {
    let t = &s.terminal;
    let status = match &t.status {
        Status::Idle | Status::Opening => "Запуск оболочки…".to_string(),
        Status::Running(name) => format!("{name}  ·  Локальный терминал"),
        Status::Closing => "Завершение…".to_string(),
        Status::Exited(text) => text.clone(),
    };
    let mut page = col().grow(1.).min_h(0.).w_full().px(12.).pb(8.).gap(6.);
    if !compact || matches!(t.status, Status::Exited(_)) {
        page = page.child(
            row()
                .w_full()
                .gap(8.)
                .center_y()
                .pb(6.)
                .child(icon(&icons::TERMINAL, 16.).color(k.c.icon_muted))
                .child(
                    label(status, k.ty.ui_medium, k.c.text_muted)
                        .min_w(0.)
                        .grow(1.)
                        .wrap(),
                ),
        );
    }
    let (text, spans) = display(t, k);
    let output = col()
        .key("terminal-output")
        .w_full()
        .grow(1.)
        .min_h(0.)
        .on_layout(State::resize_shell)
        .scroll(ScrollSpec::stick_bottom())
        .child(
            label(text, FONT, k.c.text_base)
                .key("terminal-screen")
                .spans(spans)
                .selectable(true)
                .w_full()
                .wrap(),
        );
    page = page.child(output);
    if matches!(t.status, Status::Exited(_)) {
        return page.child(
            button("Открыть терминал", true, k)
                .w_full()
                .on_press(State::start_shell),
        );
    }
    let mut keys = row().w_full().gap(3.);
    for (name, data) in [
        ("Ctrl+C", "\x03"),
        ("Tab", "\t"),
        ("Esc", "\x1b"),
        ("↑", "\x1b[A"),
        ("↓", "\x1b[B"),
        ("⌫", "\x7f"),
    ] {
        keys = keys.child(
            row()
                .key(format!("key-{name}"))
                .label(name)
                .min_w(0.)
                .grow(1.)
                .h(42.)
                .center()
                .radius(8.)
                .fill(k.c.layer_01)
                .disabled(!t.running())
                .child(label(name, k.ty.ui_medium, k.c.text_base))
                .on_press(move |s: &mut State, tx: &mut Tx| s.terminal_key(data, tx)),
        );
    }
    let input = text_input(&t.input, FONT)
        .key("terminal-input")
        .label("Команда")
        .single_line()
        .autocorrect(false)
        .placeholder("Введите команду…", k.c.text_muted)
        .color(k.c.text_base)
        .grow(1.)
        .min_w(0.)
        .h(46.)
        .px(12.)
        .py(13.)
        .disabled(!t.running())
        .on_edit(|s: &mut State| &mut s.terminal.input)
        .on_input_key(State::shell_key)
        .on_submit(State::submit_command);
    let send = action("Выполнить", &icons::ENTER, k)
        .disabled(!t.running())
        .on_press(State::submit_command);
    page.child(keys).child(
        row()
            .w_full()
            .center_y()
            .fill(k.c.layer_01)
            .border(1., k.c.border_base)
            .radius(10.)
            .child(input)
            .child(send),
    )
}

#[cfg(feature = "preview")]
pub(crate) fn example(s: &mut State) {
    s.page = Page::Terminal;
    s.terminal.receive(PtyEvent::Open, "sh".into());
    s.terminal.receive(PtyEvent::Data, "$ ls\r\n\x1b[34msrc\x1b[0m  README.md  package.json\r\n$ cat src/main.ts\r\nconsole.log('Привет, Android!')\r\n$ ".into());
}
