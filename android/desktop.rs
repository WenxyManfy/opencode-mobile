//! Android entry for the same App, AppSpec, scheduler, views and plugins as Desktop.
use super::{
    App, appearance, glyph_masks, init_features, launch, plugin_host, rune_app, spec, storage,
};
use rune::AppSpec;

mod project_zip;
mod import;

pub(crate) fn import_zip(s: &mut App, tx: &mut rune::Tx) {
    import::pick(s, tx);
}

pub(crate) fn intercepts_back(s: &App) -> bool {
    super::keys::covers_input(s)
        || s.settings_open()
        || *s.route != super::Route::Home
        || s.nav.index() > 0
}

pub(crate) fn back(s: &mut App, event: rune::BackGestureEvent, tx: &mut rune::Tx) -> bool {
    if event != rune::BackGestureEvent::Committed {
        return true;
    }
    let esc = rune::KeyEvent {
        key: rune::Key::Escape,
        mods: Default::default(),
    };
    // Match Desktop's dismiss order for menus and model pickers before page navigation.
    if super::keys::field_overlay_key(s, &esc, tx) || super::escape::key(s, &esc, tx) {
        return true;
    }
    if s.narrow_view() != super::narrow::CONVERSATION
        && let Some(id) = s.active_session_id().map(str::to_owned)
    {
        s.select_narrow_view(&id, super::narrow::CONVERSATION, tx);
    } else if !s.navigate(false, tx) {
        s.open_home(tx);
    }
    true
}

fn start() {
    if std::env::var_os("OPENCODE_SERVER_URL").is_none() {
        return;
    }
    init_features();
    storage::start();
    storage::claimed();
    glyph_masks::start();
    launch::defer();
    let monitor = crate::shell::perf::WindowHandle::new();
    let observations = monitor.clone();
    let app = rune_app(AppSpec {
        families: appearance::launch_families(),
        ..spec(App::new)
    })
    .init_send(App::prewarm_initial, move |(window, boot)| {
        let mut app = App::new_in_prewarmed(window, boot);
        crate::shell::perf::install(&mut app, monitor);
        app
    });
    let mut ready = Some(app.handle());
    app.on_ready(move |_| {
        let Some(handle) = ready.take() else { return };
        let wake = launch::inbox_waker(handle.clone());
        let browser = launch::browser_waker(handle.clone());
        handle.update_if(move |s, tx| {
            s.hydrate_deferred_launch();
            storage::presented();
            s.launch.inbox_wake = Some(wake);
            s.workspace_panes.browser.host.set_message_waker(browser);
            launch::ready(s, tx)
        });
    })
    .on_focus(|s, focused, tx| {
        s.window.focused = focused;
        if focused {
            crate::notifications::seen_routed(s);
        } else {
            crate::popup::dismiss_rune_fallback(s, tx);
        }
        crate::incoming::on_focus(s, focused, tx);
    })
    .on_frame_observation_when(observations.gate(), move |ev| observations.observe(ev))
    .on_frame_drawn(|rt| {
        appearance::confirm_renderer_frame(rt.state.active_renderer(), rt.render_tier());
        crate::shell::perf::on_frame_drawn(rt);
        crate::view::pose::on_frame_drawn(&rt.state);
    })
    .on_close(|s, _| {
        plugin_host::on_app_before_quit(Some(s));
        s.workspace_panes.browser.host.shutdown_sidecar();
        plugin_host::native::browser::history::flush_on_quit(s);
        plugin_host::dispose_window(s, opencode_plugin_spec::DisposeReason::Quit);
        plugin_host::aux_windows::close_all(s);
        plugin_host::native::embeds::close_all(s);
        s.kernel.scheduler.clone().run_close(s);
        s.save_on_close();
    })
    .on_rest(App::rest)
    .run();
}

rune::android_main!(start);
