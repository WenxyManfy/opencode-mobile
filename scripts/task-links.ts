type Adapt = (path: string, change: (source: string) => string) => void

export function taskLinks(adapt: Adapt) {
  // Incoming Android notification links always refer to the embedded service. Keep
  // normal links in Markdown working for remote servers. Mark only the OS queue,
  // strip the marker before looking up the ID, and never probe other accounts.
  const base = "apps/desktop/src/workspace/system/deep_links/"
  adapt(base + "mod.rs", (src) =>
    src.replace(
      "changed |= open_session(s, session_id, tx);",
      'changed |= open_session(s, format!("android-local:{session_id}"), tx);',
    ),
  )
  adapt(base + "session.rs", (src) => {
    const changed = src
      .replace(
        "let own = ServerKey::sidecar();",
        `let local = session_id.starts_with("android-local:");
    let session_id = session_id.strip_prefix("android-local:").map(str::to_owned).unwrap_or(session_id);
    $&`,
      )
      .replace(
        "let candidates: Vec<Candidate> = keys",
        `if local {
        let endpoint = std::env::var("OPENCODE_SERVER_URL").ok();
        keys.retain(|(_, server)| Some(server.base.as_str()) == endpoint.as_deref());
    }
    $&`,
      )
      .replace(
        "s.open(&session_id, tx);\n            true",
        `s.open(&session_id, tx);
            s.select_narrow_view(&session_id, crate::narrow::CONVERSATION, tx);
            true`,
      )
    if (
      !changed.includes("let local =") ||
      !changed.includes("keys.retain") ||
      !changed.includes("s.select_narrow_view")
    )
      throw Error("Review mobile notification routing")
    return changed
  })
  // The local agent's alerts are delivered by AgentService even when Rune's
  // window is suspended. Do not double-post them as Desktop toasts on resume.
  adapt("features/notifications/src/lib.rs", (src) =>
    src.replace(
      "let n = actions::build_notification(note, server);",
      `if server == ServerKey::SIDECAR || std::env::var("OPENCODE_SERVER_URL").as_deref() == Ok(server) { return; }
        $&`,
    ),
  )
  // A newly created mobile profile asks Android for permission during a task.
  // Keep existing explicit Desktop preferences when upgrading a profile.
  adapt("crates/opencode-runtime/src/types.rs", (src) =>
    src.replace(
      "agent: false, permissions: true, questions: true, errors: false",
      "agent: true, permissions: true, questions: true, errors: true",
    ),
  )
  // Use the same, already-hydrated preferences as the Desktop menu. Reading the
  // storage database again here would miss pending edits and block rendering.
  adapt("features/session-menu/src/preferences.rs", (src) => {
    if (!src.includes("Kind::Muted => prefs.muted.iter().any(eq)"))
      throw Error("Review Desktop session notification preferences")
    return src + `
#[cfg(target_os = "android")]
pub fn android_muted(endpoint: &str) -> Option<std::collections::BTreeSet<String>> {
    PREFS.with_borrow(|state| {
        let prefs = match state {
            State::Waiting => return None,
            State::Booted { prefs, .. } | State::BootedDirty { prefs, .. } | State::Ready { prefs, .. } => prefs,
        };
        Some(prefs.muted.iter().filter_map(|key| {
            let (server, id) = key.split_once(SEP)?;
            (server == ServerKey::SIDECAR || server == endpoint).then(|| id.to_owned())
        }).collect())
    })
}
`
  })
}
