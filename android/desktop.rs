//! Android entry for the same App, AppSpec, scheduler, views and plugins as Desktop.
use super::{
    App, appearance, glyph_masks, init_features, launch, plugin_host, rune_app, spec, storage,
};
use rune::AppSpec;
use rune_core::android_ffi::{JNIEnv, jobject, jstring};
use std::collections::BTreeSet;
use std::sync::{Mutex, atomic::{AtomicU64, Ordering}};

mod project_zip;
mod import;

// The Android main thread receives events while Rune is suspended. Copy only the
// local preferences and the IDs affected by a muted parent, never chat content.
static NOTICES: Mutex<Option<(i32, BTreeSet<String>)>> = Mutex::new(None);
static NOTICE_GENERATION: AtomicU64 = AtomicU64::new(0);

fn sync_notices(s: &App, force: bool) {
    use opencode_feature_session_menu::preferences;
    let p = s.settings.notify;
    let mask = i32::from(p.agent) | (i32::from(p.errors) << 1)
        | (i32::from(p.permissions) << 2) | (i32::from(p.questions) << 3);
    let generation = preferences::current_generation();
    let stamp = (generation << 4) | mask as u64;
    if generation == 0 || (!force && NOTICE_GENERATION.load(Ordering::Relaxed) == stamp) { return; }
    let Ok(endpoint) = std::env::var("OPENCODE_SERVER_URL") else { return };
    let Some(mut muted) = preferences::android_muted(&endpoint) else { return };
    if !muted.is_empty() {
        let server = crate::servers::runtime::active(s);
        if server.is_sidecar() || server.as_str() == endpoint {
            for info in s.sessions.iter().filter(|i| i.parent.is_some()) {
                if muted.contains(s.root_of(&info.id)) { muted.insert(info.id.to_string()); }
            }
        }
    }
    *NOTICES.lock().unwrap_or_else(|e| e.into_inner()) = Some((mask, muted));
    NOTICE_GENERATION.store(stamp, Ordering::Relaxed);
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_ocmobile_app_preview_TaskMonitor_noticeMask(
    env: *mut JNIEnv, _monitor: jobject, session: jstring,
) -> i32 {
    if env.is_null() || session.is_null() { return 0; }
    // SAFETY: the VM passes a live JNIEnv and a local String reference. Copy the
    // bounded UTF-16 ID and release it before taking any Rust lock.
    let id = unsafe {
        let jni = &**env;
        let (Some(size), Some(get), Some(release)) = (jni.GetStringLength, jni.GetStringChars, jni.ReleaseStringChars) else { return 0 };
        let n = size(env, session);
        if !(5..=132).contains(&n) { return 0; }
        let data = get(env, session, std::ptr::null_mut());
        if data.is_null() { return 0; }
        let copy = String::from_utf16(std::slice::from_raw_parts(data, n as usize));
        release(env, session, data);
        let Ok(id) = copy else { return 0 };
        id
    };
    let state = NOTICES.lock().unwrap_or_else(|e| e.into_inner());
    match state.as_ref() {
        None => -1,
        Some((_, muted)) if muted.contains(&id) => 0,
        Some((mask, _)) => *mask,
    }
}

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
            sync_notices(s, true);
            storage::presented();
            s.launch.inbox_wake = Some(wake);
            s.workspace_panes.browser.host.set_message_waker(browser);
            launch::ready(s, tx)
        });
    })
    .on_open_url(|s, url, tx| {
        if let Some(id) = url.strip_prefix("ocmobile://session/")
            && id.starts_with("ses_") && (5..=132).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            let product = launch::product();
            crate::deep_links::open(s, &format!("{}://session/{id}", product.scheme()), tx);
        }
    })
    .on_focus(|s, focused, tx| {
        sync_notices(s, true);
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
        sync_notices(&rt.state, false);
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
