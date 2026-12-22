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
        for key in ["Модель", "Файлы", "Новая сессия", "composer", "send"] {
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
    assert!(matches!(receive(), Event::Files { .. }));
    drop(bridge.input);
    assert!(matches!(
        bridge.output.recv_timeout(Duration::from_secs(10)),
        Ok(Event::Offline(_))
    ));
}
