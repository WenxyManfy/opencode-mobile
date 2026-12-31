//! Explicit Android project ZIP preparation and one-shot local preview handoff.
//! The Rust picker never chooses or writes a destination. The private Android
//! Activity consumes a bounded immutable packet, displays its manifest and
//! obtains new user confirmation before starting its separate local-only SAF.
use super::project_export::{self, Error, Exclusion, Prepared};
use super::project_export_handoff::{Handoff, HandoffLease, Packet, valid_token};
use crate::App;
use opencode_feature_projects::{ProjectsHost, remote_picker::{self, ZipTicket}};
use rune::Tx;
use rune_core::android_ffi::{JNIEnv, jboolean, jbyteArray, jobject, jstring};
use std::fmt::Write as _;
use std::path::Path;
use std::sync::Mutex;
use std::time::Instant;

const MARKER: &str = "https://preview.opencodemobile.invalid/project-zip/";
static HANDOFF: Mutex<Handoff<ZipTicket>> = Mutex::new(Handoff::new());

impl HandoffLease for ZipTicket {
    fn current(&self) -> bool { still_embedded(self) }
    fn finish(&self) { ZipTicket::finish(self); }
}

fn wording(ru: &'static str, en: &'static str) -> &'static str {
    if opencode_i18n::locale().id() == "ru" { ru } else { en }
}

fn message(error: &Error) -> &'static str {
    match error {
        Error::Selection => wording("Выберите отдельный локальный проект.", "Choose one direct local project folder."),
        Error::Storage => wording("Не удалось прочитать проект. ZIP не подготовлен.", "Could not read the project; no ZIP was prepared."),
        Error::Changed => wording("Проект изменился при чтении. Подготовьте ZIP заново.", "Project changed during reading. Prepare the ZIP again."),
        Error::Size => wording("Исходный ZIP больше 32 МиБ. Файл не создан.", "Source ZIP exceeds 32 MiB. No file was created."),
        Error::Count => wording("Слишком много файлов для ZIP. Файл не создан.", "Too many entries for the bounded ZIP. No file was created."),
        Error::UnsafeArchive => wording("Имена файлов несовместимы с безопасным импортом ZIP.", "File names are not compatible with safe ZIP import."),
        Error::Empty => wording("Нет подходящих исходных файлов.", "No eligible source files."),
    }
}

fn reason(reason: Exclusion) -> &'static str {
    match reason {
        Exclusion::Hidden => "hidden",
        Exclusion::CredentialOrConfig => "credentialOrConfig",
        Exclusion::Generated => "generated",
        Exclusion::UnsupportedType => "unsupportedType",
        Exclusion::Link => "link",
        Exclusion::UnsafeName => "unsafeName",
        Exclusion::EmptyDirectory => "emptyDirectory",
    }
}

fn register(prepared: Prepared, ticket: ZipTicket) -> Option<String> {
    let manifest = serde_json::json!({
        "version": 1,
        "project": prepared.project(),
        "archiveBytes": prepared.archive().len(),
        "included": prepared.included().iter().map(|file| serde_json::json!({
            "path": file.path, "bytes": file.bytes
        })).collect::<Vec<_>>(),
        "excluded": prepared.excluded().iter().map(|file| serde_json::json!({
            "path": file.path, "reason": reason(file.reason)
        })).collect::<Vec<_>>()
    });
    let packet = Packet::new(serde_json::to_vec(&manifest).ok()?, prepared.archive().to_vec())?;
    // The marker is a random, short-lived capability. Never record the token,
    // paths or data in logs, intents (except the token), or a persistent file.
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).ok()?;
    let mut token = String::with_capacity(32);
    for value in random { write!(token, "{value:02x}").ok()?; }
    if HANDOFF.lock().ok()?.publish(token.clone(), packet, ticket, Instant::now()) {
        Some(token)
    } else { None }
}

fn release(token: &str) {
    if let Ok(mut handoff) = HANDOFF.lock() { handoff.release(token); }
}

fn take(token: &str) -> Option<Packet> {
    HANDOFF.lock().ok()?.take(token, Instant::now())
}

fn still_embedded(ticket: &ZipTicket) -> bool {
    // The private Activity can pause Rune polling. Do not rely on the picker
    // generation alone: reject a new embedded endpoint or profile at claim/save.
    ticket.current_for_context(
        std::env::var("HOME").ok().as_deref(),
        std::env::var("OPENCODE_SERVER_URL").ok().as_deref(),
    )
}

/// Starts only from the user's Prepare ZIP action on the verified picker row.
pub(crate) fn pick(s: &mut App, tx: &mut Tx) {
    if let Ok(mut handoff) = HANDOFF.lock() { handoff.reap(Instant::now()); }
    let Some(target) = remote_picker::project_zip_target(s) else { return };
    let Some(open) = ProjectsHost::remote_picker_mut(s).open_mut() else { return };
    let Some(ticket) = open.begin_project_export(target) else {
        open.project_export_error(wording("Предыдущая подготовка ZIP ещё завершается.", "Previous ZIP preparation is still finishing."));
        tx.instant();
        return;
    };
    tx.instant();
    let deliver = s.deliverer();
    crate::plugin_host::tasks::run_foreground(move || {
        let result = if still_embedded(&ticket) {
            project_export::prepare(Path::new(ticket.target().home()), Path::new(ticket.target().folder()))
        } else { Err(Error::Selection) };
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| finish(s, ticket, result, tx)));
    });
}

fn finish(s: &mut App, ticket: ZipTicket, result: Result<Prepared, Error>, tx: &mut Tx) {
    // Re-check the active connection, loaded selection and picker identity
    // BEFORE registering bytes or launching any preview. Never launch stale.
    let current = remote_picker::project_zip_target(s);
    let error = result.as_ref().err().map(message);
    let accepted = ProjectsHost::remote_picker_mut(s).open_mut()
        .is_some_and(|open| open.end_project_export(&ticket, current.as_ref(), error));
    if !accepted { return; }
    tx.instant();
    let Ok(prepared) = result else { return };
    let lease = ticket.clone();
    let Some(token) = register(prepared, ticket) else {
        lease.finish();
        crate::status_toast::say(s, "ZIP", wording("Не удалось подготовить предпросмотр ZIP.", "Could not prepare the ZIP preview."));
        return;
    };
    let failed_token = token.clone();
    if tx.open_url_redacted_then::<App>(&format!("{MARKER}{token}"), move |s, result, tx| {
        if result.is_err() {
            release(&failed_token);
            crate::status_toast::say(s, "ZIP", wording("Не удалось открыть предпросмотр ZIP.", "Could not open the ZIP preview."));
            tx.instant();
        }
    }).is_err() {
        release(&token);
        crate::status_toast::say(s, "ZIP", wording("Не удалось открыть предпросмотр ZIP.", "Could not open the ZIP preview."));
    }
}

#[allow(unsafe_code)]
unsafe fn token_from_jni(env: *mut JNIEnv, value: jstring) -> Option<String> {
    if env.is_null() || value.is_null() { return None; }
    // SAFETY: invoked by the VM with a live local Java String; copy just the
    // fixed 32 ASCII hex characters, release before accessing shared state.
    unsafe {
        let jni = &**env;
        let size = jni.GetStringLength?;
        let get = jni.GetStringChars?;
        let release_chars = jni.ReleaseStringChars?;
        if size(env, value) != 32 { return None; }
        let chars = get(env, value, std::ptr::null_mut());
        if chars.is_null() { return None; }
        let slice = std::slice::from_raw_parts(chars, 32);
        let token = String::from_utf16(slice).ok();
        release_chars(env, value, chars);
        token.filter(|token| valid_token(token))
    }
}

#[allow(unsafe_code)]
unsafe fn packet_bytes(env: *mut JNIEnv, packet: &Packet) -> Option<jbyteArray> {
    // SAFETY: called by JNI; NewByteArray and SetByteArrayRegion copy at most
    // 40 MiB plus a fixed header, with checked bounds and exception state.
    unsafe {
        let jni = &**env;
        let new = jni.NewByteArray?;
        let set = jni.SetByteArrayRegion?;
        let has_exception = jni.ExceptionCheck?;
        let array = new(env, i32::try_from(packet.len()).ok()?);
        if array.is_null() || has_exception(env) != 0 { return None; }
        let header = packet.header();
        let mut offset = 0i32;
        for bytes in [&header[..], packet.manifest(), packet.archive()] {
            let len = i32::try_from(bytes.len()).ok()?;
            set(env, array, offset, len, bytes.as_ptr().cast());
            if has_exception(env) != 0 { return None; }
            offset = offset.checked_add(len)?;
        }
        Some(array)
    }
}

/// One-shot claim on the same Android process; no Archive passed via an Intent.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_ocmobile_app_preview_ProjectZipExportActivity_takeProjectZip(
    env: *mut JNIEnv, _activity: jobject, token: jstring,
) -> jbyteArray {
    // SAFETY: parameters are supplied by the VM.
    let Some(token) = (unsafe { token_from_jni(env, token) }) else { return std::ptr::null_mut(); };
    let Some(packet) = take(&token) else { return std::ptr::null_mut(); };
    // Mark consumed before copying; a duplicate callback cannot get the bytes.
    // SAFETY: the JNI environment is valid and Packet bounded by construction.
    if let Some(array) = unsafe { packet_bytes(env, &packet) } {
        array
    } else {
        release(&token);
        std::ptr::null_mut()
    }
}

/// Check the still-live picker generation before opening a destination and again
/// immediately before its first byte is written. A duplicate/stale Activity
/// cannot authorize the destination write solely by retaining archive bytes.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_ocmobile_app_preview_ProjectZipExportActivity_canSaveProjectZip(
    env: *mut JNIEnv, _activity: jobject, token: jstring,
) -> jboolean {
    // SAFETY: token copied from the VM, no JNI data retained.
    let Some(token) = (unsafe { token_from_jni(env, token) }) else { return 0; };
    u8::from(HANDOFF.lock().is_ok_and(|handoff| handoff.can_save(&token)))
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_ocmobile_app_preview_ProjectZipExportActivity_releaseProjectZip(
    env: *mut JNIEnv, _activity: jobject, token: jstring,
) {
    // SAFETY: bounded token read from the VM; mismatched/stale tokens do nothing.
    if let Some(token) = unsafe { token_from_jni(env, token) } { release(&token); }
}
