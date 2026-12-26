// Reuse the existing action and timeout. Never bring back a dismissed toast, or
// change a different tab's toast in response to a late session event.
fn android_rewind_result(s: &mut App, data: &Value, sid: &str) {
    use crate::status_toast::{self, DesktopToastAction, ToastAction};

    let Some(entry) = s.toast.current() else { return };
    let Some(ToastAction::Custom(DesktopToastAction::UndoRewind(undo))) = &entry.action else {
        return;
    };
    if undo.session != sid || undo.server != s.rewind_server() || entry.description.is_some() {
        return;
    }
    let revert = &data["revert"];
    let Some(boundary) = revert["messageID"].as_str() else { return };
    let Some(files) = revert["files"].as_array() else { return };
    if !s.rewind().android_matches_rewind(undo, boundary) {
        return;
    }

    // An empty list can also mean no usable Git snapshot. Only report what
    // the service recorded, never that every file was successfully restored.
    let detail = match (opencode_i18n::locale().id(), files.len()) {
        ("ru", 0) => "Список файлов пуст. Проверьте правки на диске.".to_owned(),
        ("ru", n) => format!("Файлов в откате: {n}"),
        ("en", 0) => "No files listed. Check your changes on disk.".to_owned(),
        ("en", n) => format!("Files in this rewind: {n}"),
        _ => return,
    };
    let mut updated = entry.clone();
    updated.title = match (opencode_i18n::locale().id(), files.is_empty()) {
        ("ru", true) => "История чата изменена".to_owned(),
        ("en", true) => "Conversation rewound".to_owned(),
        _ => opencode_i18n::t!("session.rewind.toast.title").to_owned(),
    };
    updated.description = Some(detail);
    status_toast::update_id(s, updated.id, updated, Some(status_toast::DURATION));
}
