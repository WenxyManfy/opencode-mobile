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
mod project_export;
mod project_export_handoff;
pub(crate) mod export;

// The Android main thread receives events while Rune is suspended. Copy only the
// local preferences and the IDs affected by a muted parent, never chat content.
static NOTICES: Mutex<Option<(i32, BTreeSet<String>)>> = Mutex::new(None);
static NOTICE_GENERATION: AtomicU64 = AtomicU64::new(0);

// Only publish whether the visibly selected server is our embedded handle.
// Kotlin never receives URLs, credentials, draft text, server ids or session ids.
static RECOVERY_LOCAL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static RECOVERY_REQUEST: AtomicU64 = AtomicU64::new(0);
static RECOVERY_APPROVED: AtomicU64 = AtomicU64::new(0);
static RECOVERY_DISPATCH: Mutex<Option<Box<dyn Fn(u64) + Send>>> = Mutex::new(None);

fn recovery_local(s: &App) -> bool {
    s.kernel.slots.get(&crate::restore::RESTORE).hydrated() && s.live()
        && s.live_server_ref().is_some_and(|server| server.android_embedded())
}
fn publish_recovery_scope(s: &App) {
    let local = recovery_local(s);
    RECOVERY_LOCAL.store(local, Ordering::Release);
    if !local { RECOVERY_APPROVED.store(0, Ordering::Release); }
}
fn install_recovery_scope(s: &App) {
    let deliver = s.deliverer();
    if let Ok(mut dispatch) = RECOVERY_DISPATCH.lock() {
        *dispatch = Some(Box::new(move |request| {
            deliver(Box::new(move |s: &mut App, _| {
                if RECOVERY_REQUEST.load(Ordering::Acquire) != request { return; }
                publish_recovery_scope(s);
                if RECOVERY_LOCAL.load(Ordering::Acquire) {
                    RECOVERY_APPROVED.store(request, Ordering::Release);
                }
            }));
        }));
    }
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_ocmobile_app_preview_DesktopActivity_localRecoveryScope(
    _env: *mut JNIEnv, _activity: jobject, request: i64,
) -> i32 {
    if !RECOVERY_LOCAL.load(Ordering::Acquire) || request < 0 { return -1; }
    if request == 0 { return 1; } // visibility hint only; never authorizes recovery.
    let request = request as u64;
    let previous = RECOVERY_REQUEST.fetch_max(request, Ordering::AcqRel);
    if previous > request { return -1; }
    if previous < request {
        let Ok(dispatch) = RECOVERY_DISPATCH.lock() else { return -1 };
        let Some(dispatch) = dispatch.as_ref() else { return -1 };
        dispatch(request);
    }
    i32::from(RECOVERY_APPROVED.load(Ordering::Acquire) == request)
}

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

// Rune buffers cold Android shares before its first frame. Keep a second, bounded
// in-memory queue until Desktop's persisted drafts have been hydrated; a later restore
// must never replace a newly shared prompt or let us overwrite the user's open draft.
const SHARE_MAX_BYTES: usize = 16 * 1024;
const SHARE_MAX_LINES: usize = 200;
const SHARE_CAPACITY: usize = 4;
const SHARE_WAIT: std::time::Duration = std::time::Duration::from_secs(120);
struct PendingShare {
    text: String,
    deadline: std::time::Instant,
}
static SHARE_DRAFTS: Mutex<std::collections::VecDeque<PendingShare>> =
    Mutex::new(std::collections::VecDeque::new());

fn shared_text(content: rune::SharedContent) -> Option<String> {
    if content.mime.as_deref() != Some("text/plain") || !content.files.is_empty()
        || content.html.is_some() || content.subject.is_some() { return None; }
    let text = content.text?;
    if text.trim().is_empty() || text.len() > SHARE_MAX_BYTES || text.contains('\0')
        || text.bytes().filter(|&b| b == b'\n').count() >= SHARE_MAX_LINES { return None; }
    Some(text)
}

#[cfg(test)]
mod share_draft_tests {
    use super::*;
    fn plain(text: impl Into<String>) -> rune::SharedContent {
        rune::SharedContent::new().with_mime("text/plain").with_text(text)
    }

    #[test]
    fn text_validation_preserves_plain_text_and_rejects_other_payloads() {
        let prompt = "  !example\nПривет  ";
        assert_eq!(shared_text(plain(prompt)).as_deref(), Some(prompt));
        assert!(shared_text(plain(" ")).is_none());
        assert!(shared_text(plain("\0hidden")).is_none());
        assert!(shared_text(plain("x".repeat(SHARE_MAX_BYTES))).is_some());
        assert!(shared_text(plain("й".repeat(SHARE_MAX_BYTES / 2 + 1))).is_none());
        assert!(shared_text(plain("\na".repeat(SHARE_MAX_LINES))).is_none());
        assert!(shared_text(rune::SharedContent::new().with_text("no MIME")).is_none());
        assert!(shared_text(plain("x").with_html("<b>x</b>")).is_none());
        assert!(shared_text(plain("x").with_subject("subject")).is_none());
    }
}

fn share_error(s: &mut App) {
    let (title, detail) = if opencode_i18n::locale().id() == "ru" {
        ("Не удалось открыть черновик", "Поделитесь текстом ещё раз после запуска OpenCode.")
    } else {
        ("Could not open draft", "Share the text again after OpenCode starts.")
    };
    crate::status_toast::fail(s, title, detail);
}

fn receive_share(s: &mut App, content: rune::SharedContent, tx: &mut rune::Tx) {
    let Some(text) = shared_text(content) else { return };
    let accepted = {
        let mut pending = SHARE_DRAFTS.lock().unwrap_or_else(|e| e.into_inner());
        if pending.len() >= SHARE_CAPACITY { false } else {
            pending.push_back(PendingShare { text, deadline: std::time::Instant::now() + SHARE_WAIT });
            true
        }
    };
    if !accepted { share_error(s); }
    tx.instant();
}

fn poll_share(s: &mut App, now: f64, tx: &mut rune::Tx) -> bool {
    use opencode_kit::servers::ServerKey;
    let (pending, expired) = {
        let mut queue = SHARE_DRAFTS.lock().unwrap_or_else(|e| e.into_inner());
        let before = queue.len();
        let clock = std::time::Instant::now();
        queue.retain(|share| share.deadline > clock);
        (!queue.is_empty(), queue.len() != before)
    };
    if expired { share_error(s); }
    if !pending { return expired; }
    if !s.kernel.slots.get(&crate::restore::RESTORE).hydrated() || !s.live() {
        tx.wake_at(now + 0.5);
        return expired;
    }
    // A warm app may have checked out another server or listed its embedded
    // loopback endpoint under an explicit key. Match the actual embedded handle.
    let embedded = |key: &ServerKey| crate::servers::runtime::live_server_for_key(s, key)
        .is_some_and(|server| server.android_embedded());
    let active = crate::servers::runtime::active(s).clone();
    let local = if embedded(&active) { Some(active) } else {
        s.checkout.keys().into_iter().find(embedded)
    };
    let Some(local) = local else {
        tx.wake_at(now + 0.5);
        return expired;
    };
    // Always use the app-owned local Workspace, not a path or remote URL supplied
    // by the external app or the last active tab. The local service creates Workspace.
    let workspace = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .map(|home| home.join("projects/Workspace"));
    let Some(directory) = workspace.filter(|path| path.is_absolute() && path.is_dir() && path.canonicalize().ok().as_ref() == Some(path))
        .and_then(|path| path.into_os_string().into_string().ok()) else {
        tx.wake_at(now + 0.5);
        return expired;
    };
    let Some(share) = SHARE_DRAFTS.lock().unwrap_or_else(|e| e.into_inner()).pop_front() else { return expired };
    s.close_project_switcher(false);
    s.project_state.home_menu_open = false;
    // Select a newly allocated draft tab through Desktop's normal tab switch, which
    // parks the previous composer and checks out the selected server. Unlike new_draft_tab,
    // this path does not apply the user's default destination (including async worktree
    // restores), so a share always targets this explicit private Workspace.
    let id = crate::shell::tabs::draft_id();
    let tab = crate::shell::tabs::Tab::draft(id.clone(), directory.clone()).on(local.clone());
    s.tabs.push(tab);
    s.select_tab(&id, tx);
    let valid_draft = crate::servers::runtime::active(s) == &local
        && matches!(&*s.route, crate::Route::Draft(open) if open == &id)
        && s.tabs.iter().any(|tab| tab.is_draft() && tab.id == id && tab.server == local && tab.directory == directory)
        && s.draft_dir() == directory.as_str()
        && !s.draft_creates() && !s.draft_has_content(&id);
    if valid_draft && s.composer.text.is_empty() {
        *s.composer = rune::TextEdit::new(share.text);
        s.composer.focused = false;
        s.save_tabs();
        tx.instant();
        tx.settle();
    } else {
        share_error(s);
    }
    // Subsequent shares get their own non-overwriting draft through the same gate.
    if !SHARE_DRAFTS.lock().unwrap_or_else(|e| e.into_inner()).is_empty() { tx.wake_at(now + 0.05); }
    true
}

fn poll_android(s: &mut App, now: f64, tx: &mut rune::Tx) -> bool {
    let changed = crate::poll(s, now, tx);
    let shared = poll_share(s, now, tx);
    publish_recovery_scope(s);
    shared || changed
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
        poll: Some(poll_android),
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
            install_recovery_scope(s);
            storage::presented();
            s.launch.inbox_wake = Some(wake);
            s.workspace_panes.browser.host.set_message_waker(browser);
            launch::ready(s, tx)
        });
    })
    .on_share(receive_share)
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
        publish_recovery_scope(&rt.state);
        sync_notices(&rt.state, false);
        appearance::confirm_renderer_frame(rt.state.active_renderer(), rt.render_tier());
        crate::shell::perf::on_frame_drawn(rt);
        crate::view::pose::on_frame_drawn(&rt.state);
    })
    .on_close(|s, _| {
        RECOVERY_LOCAL.store(false, Ordering::Release);
        RECOVERY_APPROVED.store(0, Ordering::Release);
        if let Ok(mut dispatch) = RECOVERY_DISPATCH.lock() { *dispatch = None; }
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
