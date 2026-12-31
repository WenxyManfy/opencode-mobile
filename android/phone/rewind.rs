// Reuse the existing action and timeout. Never bring back a dismissed toast, or
// change a different tab's toast in response to a late session event.
fn android_rewind_result(s: &mut App, data: &Value, sid: &str) {
    use crate::status_toast::{self, DesktopToastAction, ToastAction};

    let revert = &data["revert"];
    let Some(boundary) = revert["messageID"].as_str() else { return };
    let Some(files) = revert["files"].as_array() else { return };
    let Some(mut updated) = s.toast.stack.entries().iter().rev().find_map(|row| {
        let opencode_ui::toast::Shown::Status(entry) = &row.options else { return None };
        let Some(ToastAction::Custom(DesktopToastAction::UndoRewind(undo))) = &entry.action else {
            return None;
        };
        if undo.session != sid || undo.server != s.rewind_server() || entry.description.is_some() {
            return None;
        }
        s.rewind().android_matches_rewind(undo, boundary).then(|| entry.as_ref().clone())
    }) else { return };

    // An empty list can also mean no usable Git snapshot. Only report what
    // the service recorded, never that every file was successfully restored.
    updated.description = match (opencode_i18n::locale().id(), files.len()) {
        ("ru", 0) => Some("Список файлов пуст. Проверьте правки на диске.".to_owned()),
        ("ru", n) => Some(format!("Файлов в откате: {n}")),
        ("en", 0) => Some("No files listed. Check your changes on disk.".to_owned()),
        ("en", n) => Some(format!("Files in this rewind: {n}")),
        _ => None,
    };
    let previous = updated.title.clone();
    updated.title = match (opencode_i18n::locale().id(), files.is_empty()) {
        ("ru", true) => "История чата изменена".to_owned(),
        ("en", true) => "Conversation rewound".to_owned(),
        _ => opencode_i18n::t!("session.rewind.toast.title").to_owned(),
    };
    if updated.title == previous && updated.description.is_none() { return; }
    status_toast::update_id(s, updated.id, updated, Some(status_toast::DURATION));
}
