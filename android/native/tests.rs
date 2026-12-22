use super::*;
use rune::{Env, Runtime};
use std::{sync::mpsc, time::Duration};

fn screen(size: (f32, f32), dark: bool) -> Runtime<State> {
    let mut spec = app_spec();
    spec.setup = None;
    let mut rt = App::new(spec).headless_runtime(size, Env::new(dark, 2.0));
    rt.set_touch_controls(true);
    rt.set_safe_area([28.0, 0.0, 24.0, 0.0]);
    rt.update(|s, _| {
        s.phase = Phase::Ready;
        s.session.title = "Новая сессия".into()
    });
    rt.frame(0.0);
    rt
}

#[test]
fn mobile_controls_and_keyboard() {
    for (width, height) in [(320., 640.), (390., 844.), (860., 385.), (1000., 780.)] {
        let mut rt = screen((width, height), width == 390.);
        for key in [
            "Модель",
            "Файлы",
            "Терминал",
            "Новая сессия",
            "composer",
            "send",
        ] {
            let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
            assert!(
                x > 0. && x < width && y > 27. && y < height - 23.,
                "{key}: {x},{y} at {width}x{height}"
            );
        }
        assert_eq!(rt.find("Сессии").is_some(), width < 768. || height < 500.);
        rt.set_keyboard_inset(180.);
        rt.frame(0.02);
        let pos = rt.find("send").unwrap();
        assert!(
            pos.1 + 20. <= height - 180.,
            "send {pos:?} overlaps keyboard: {width}x{height} inset {}",
            rt.keyboard_inset()
        );
        rt.set_keyboard_inset(0.);
        rt.frame(0.02);
        rt.click("Модель");
        rt.frame(0.02);
        assert!(rt.state.page == Page::Provider);
        assert!(rt.state.key.is_secure());
        rt.click("Назад");
        rt.frame(0.02);
        assert!(rt.state.page == Page::Chat);
    }
}

#[test]
fn sdk_over_child_pipes() {
    // The test wrapper supplies a private scratch directory, never the user's OpenCode home.
    let Some(folder) = std::env::var_os("OCM_TEST_HOME") else {
        return;
    };
    assert_eq!(Some(folder), std::env::var_os("OCM_HOME"));
    let (notify, signal) = mpsc::channel();
    let bridge = Bridge::start(std::sync::Arc::new(move || {
        let _ = notify.send(());
    }));
    let receive = || {
        signal
            .recv_timeout(Duration::from_secs(18))
            .expect("no event from SDK");
        let e = bridge.output.try_recv().unwrap();
        if let Event::Offline(reason) | Event::Error { text: reason } = &e {
            panic!("{reason}");
        }
        e
    };
    let Event::State(first) = receive() else {
        panic!("no initial state")
    };
    assert_eq!(first.sessions.len(), 1);
    bridge.input.send(json!({"op":"new"})).unwrap();
    let Event::State(second) = receive() else {
        panic!("no new session")
    };
    assert_ne!(first.id, second.id);
    assert_eq!(second.sessions.len(), 2);
    bridge.input.send(json!({"op":"files"})).unwrap();
    assert!(matches!(receive(), Event::Files(_)));
    let send = |req| bridge.input.send(req).unwrap();
    send(json!({"op":"mkdir", "path":"src"}));
    let Event::Files(list) = receive() else {
        panic!("missing folder")
    };
    assert!(list.items[0].folder);
    assert_eq!(list.items[0].name, "src");
    send(json!({"op":"term-open", "rows":20, "cols":80}));
    assert!(matches!(
        receive(),
        Event::Pty {
            event: bridge::PtyEvent::Open,
            ..
        }
    ));
    let mut vt = terminal::Terminal::default();
    send(json!({"op":"term-resize", "rows":24,"cols":46}));
    send(json!({"op":"term-input", "text":"cd src\r"}));
    let command = if cfg!(windows) {
        "echo mobile>created.txt\rset OCM_TEST=mobile\recho %OCM_TEST%-ok\r"
    } else {
        "echo mobile >created.txt\rOCM_TEST=mobile\recho $OCM_TEST-ok\r"
    };
    send(json!({"op":"term-input", "text":command}));
    for _ in 0..100 {
        let Event::Pty { event, text } = receive() else {
            panic!("unexpected event during PTY test")
        };
        if let bridge::PtyEvent::Exit = event {
            panic!("{text}")
        }
        vt.receive(event, text);
        if vt.copy().contains("mobile-ok") {
            break;
        }
    }
    assert!(
        vt.copy().contains("mobile-ok"),
        "missing command output: {}",
        vt.copy()
    );
    send(json!({"op":"term-close"}));
    while !matches!(
        receive(),
        Event::Pty {
            event: bridge::PtyEvent::Exit,
            ..
        }
    ) {}
    send(json!({"op":"read", "path":"src/created.txt"}));
    let Event::File { text, revision, .. } = receive() else {
        panic!("missing shell file")
    };
    assert_eq!(text.trim(), "mobile");
    send(
        json!({"op":"save", "id":"edit", "path":"src/created.txt", "revision":revision, "text":"Android"}),
    );
    assert!(matches!(receive(), Event::File { saved: true, .. }));
    drop(bridge.input);
    assert!(matches!(
        bridge.output.recv_timeout(Duration::from_secs(10)),
        Ok(Event::Offline(_))
    ));
}

#[test]
fn file_manager_navigation_and_discard() {
    let mut rt = screen((360., 740.), false);
    let (input, commands) = mpsc::channel();
    let (events, output) = mpsc::channel();
    rt.update(|s, _| s.bridge = Some(Bridge { input, output }));
    rt.click("Файлы");
    rt.frame(0.01);
    assert_eq!(commands.try_recv().unwrap()["op"], "files");
    events
        .send(Event::Files(bridge::Listing {
            items: vec![bridge::Entry {
                name: "src".into(),
                folder: true,
            }],
            total: 1,
            ..Default::default()
        }))
        .unwrap();
    rt.frame(0.02);
    rt.click("open-0");
    rt.frame(0.02);
    assert_eq!(
        commands.try_recv().unwrap(),
        json!({"op":"files","path":"src"})
    );
    events
        .send(Event::Files(bridge::Listing {
            path: "src".into(),
            ..Default::default()
        }))
        .unwrap();
    rt.frame(0.02);
    rt.click("Создать файл");
    rt.frame(0.02);
    rt.update(|s, _| {
        s.files.name = TextEdit::new("a.ts");
        s.files.document = TextEdit::new("const key = 'Файл'");
    });
    rt.frame(0.02);
    rt.click("Посмотреть изменения");
    rt.frame(0.02);
    assert!(matches!(rt.state.page, Page::Review { new: true }));
    assert!(rt.find("diff").is_some());
    assert_eq!(rt.state.files.diff.files()[0].path(), "src/a.ts");
    assert!(rt.back_gesture(rune::BackGestureEvent::Cancelled));
    assert!(matches!(rt.state.page, Page::Review { new: true }));
    assert!(rt.back_gesture(rune::BackGestureEvent::Committed));
    rt.frame(0.02);
    assert!(matches!(rt.state.page, Page::Editor { new: true }));
    assert!(rt.back_gesture(rune::BackGestureEvent::Committed));
    rt.frame(0.02);
    assert!(matches!(rt.state.page, Page::Discard { new: true }));
    rt.click("Продолжить редактирование");
    rt.frame(0.02);
    rt.click("Сохранить");
    rt.frame(0.02);
    let save = commands.try_recv().unwrap();
    assert_eq!(save["path"], "src/a.ts");
    assert_eq!(save["text"], "const key = 'Файл'");
    events
        .send(Event::Error {
            text: "Занято".into(),
        })
        .unwrap();
    rt.frame(0.02);
    assert!(matches!(rt.state.page, Page::Editor { new: true }));
    assert_eq!(rt.state.files.document.text, "const key = 'Файл'");
    rt.click("Назад");
    rt.frame(0.02);
    rt.click("Закрыть без сохранения");
    rt.frame(0.02);
    rt.click("Назад");
    rt.frame(0.02);
    assert_eq!(
        commands.try_recv().unwrap(),
        json!({"op":"files", "path":""})
    );
}

#[test]
fn terminal_and_markdown_on_small_screens() {
    for (width, height, inset) in [(320., 640., 240.), (390., 844., 315.), (840., 390., 140.)] {
        let mut rt = screen((width, height), true);
        let (input, commands) = mpsc::channel();
        let (events, output) = mpsc::channel();
        rt.update(|s, _| {
            s.bridge = Some(Bridge { input, output });
            s.session.messages.push(Message {
                role: "assistant".into(),
                text: "**Пример**\n\n```ts\nconst a = 42\n```".into(),
            });
        });
        rt.frame(0.02);
        assert!(rt.find("code-copy-0-0").is_some());
        rt.click("Терминал");
        rt.frame(0.02);
        assert_eq!(commands.try_recv().unwrap()["op"], "term-open");
        events
            .send(Event::Pty {
                event: bridge::PtyEvent::Open,
                text: "sh".into(),
            })
            .unwrap();
        rt.set_keyboard_inset(inset);
        rt.frame(0.02);
        rt.frame(0.02);
        for key in ["terminal-input", "key-Ctrl+C", "key-⌫", "Выполнить"] {
            let (x, y) = rt.find(key).unwrap();
            assert!(
                x > 0. && x < width && y + 20. <= height - inset,
                "{width} {key} at {x} {y}"
            );
        }
        rt.update(|s, _| s.terminal.input = TextEdit::new("echo hello"));
        rt.frame(0.02);
        rt.click("Выполнить");
        rt.frame(0.02);
        rt.click("key-Ctrl+C");
        rt.frame(0.02);
        let sent: Vec<_> = commands
            .try_iter()
            .filter(|v| v["op"] == "term-input")
            .map(|v| v["text"].clone())
            .collect();
        assert_eq!(sent, ["echo hello\r", "\x03"]);
        rt.click("Назад");
        rt.frame(0.02);
        assert!(rt.state.page == Page::Chat && rt.state.terminal.running());
    }
}

#[test]
fn terminal_interprets_ansi_and_bounds_history() {
    let mut vt = terminal::Terminal::default();
    vt.receive(
        bridge::PtyEvent::Data,
        "\x1b[31mold\x1b[0m\r\x1b[KПривет 🌎".into(),
    );
    assert_eq!(vt.copy(), "Привет 🌎");
    vt.receive(
        bridge::PtyEvent::Data,
        (0..450).map(|i| format!("\r\nrow {i}")).collect(),
    );
    vt.update_history();
    let text = vt.copy();
    assert!(!text.contains("Привет"));
    assert!(text.contains("row 120\n"));
    assert!(text.ends_with("row 449"));
    assert!(text.lines().count() <= 374);
}
