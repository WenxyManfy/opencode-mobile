type Adapt = (path: string, change: (src: string) => string) => void
type Edit = [string | RegExp, string]

function apply(path: string, src: string, edits: Edit[]) {
  for (const [before, after] of edits) {
    const next = src.replace(before, after)
    if (next === src) throw Error(`Review Android touch fixes: ${path} (${before})`)
    src = next
  }
  return src
}

// Pass the returned adapter to phoneLayout. Each file is written (or restored) only once.
export function touchFixes(adapt: Adapt): Adapt {
  function patch(path: string, edits: Edit[]) {
    adapt(path, (src) => apply(path, src, edits))
  }

  // A write can already be Running while permission is pending. Only the input path is
  // speculative; keep completed calls, reported files and script changes authoritative.
  patch("crates/session-view/src/activity/label.rs", [
    [
      "let mut counts = Counts::default();",
      "use opencode_kit::model::ToolStatus;\n    $&\n    let mut requested = Vec::new();\n    let mut pending_patch = false;",
    ],
    [
      "counts.record_summary(t.name, sum, rule, script_steps);",
      `if rule.mode == Mode::Edit && sum.files().is_empty() && *t.status != ToolStatus::Completed {
            if matches!(t.status, ToolStatus::Pending | ToolStatus::Running) {
                if let Some(path) = sum.input.path() { requested.push(path); }
                else if matches!(t.name, "patch" | "apply_patch") { pending_patch = true; }
            }
            continue;
        }
        $&`,
    ],
    [
      "let edits = |m: Mode| m == Mode::Edit && !counts.files.is_empty();",
      `let pending_edit = (pending_patch || !requested.is_empty()) && counts.files.is_empty() && !counts.has_mode(Mode::Edit);
    if pending_edit {
        for path in requested { counts.add_file(path); }
    }
    let edits = |m: Mode| m == Mode::Edit && (pending_edit || !counts.files.is_empty());`,
    ],
    [
      "let files = &counts.files;",
      `let verb = if pending_edit { format!("{}:", t!("ui.message.pending")) } else { mode_verb(mode).to_owned() };
    $&`,
    ],
    [
      "let edit_clauses = || -> Vec<Clause> {",
      `$&
        if pending_edit && files.is_empty() {
            return vec![clause("pending-patch", None, t!("ui.tool.patch").to_owned())];
        }`,
    ],
    ["let edit = (!files.is_empty()).then(edit_clauses);", "let edit = (pending_edit || !files.is_empty()).then(edit_clauses);"],
    [
      'cars.push(car("edit", mode_verb(Mode::Edit), Vec::new(), clauses));',
      'cars.push(car("edit", if pending_edit { &verb } else { mode_verb(Mode::Edit) }, Vec::new(), clauses));',
    ],
    ["Some(Activity { verb: mode_verb(mode).to_owned(),", "Some(Activity { verb,"],
  ])

  // adjustNothing leaves the SurfaceView full height. Insets::new has already deducted
  // bottom safe-area padding; the Windows 240 pt content floor would lose IME clearance.
  patch("apps/desktop/src/shell/view/safe_area.rs", [
    ['if cfg!(target_arch = "wasm32")', 'if cfg!(any(target_arch = "wasm32", target_os = "android"))'],
  ])

  const terminal = "features/terminal-surface/src"
  // Keep the measured mount per tab. A pane too short for the strip must not retain an
  // invisible Ctrl latch, and a late tap must not send a key after switching panes.
  patch(`${terminal}/retained.rs`, [
    ["pub(crate) vis_rows: Cell<u16>,", "$&\n    pub(crate) wide_touch_bar: Cell<bool>,"],
    ["self.vis_rows.set(0);", "$&\n        self.wide_touch_bar.set(false);"],
  ])
  // Narrow renders the active (or first) workspace tab, independent of side-pane focus.
  patch(`${terminal}/side_ops.rs`, [[/^fn ws_active_matches\(/m, "pub(crate) $&"]])
  patch(`${terminal}/touch_keys.rs`, [
    ["const STRIP_H: f32 = 53.0;", "pub(crate) $&"],
    [
      "opencode_ui::style::touch_controls() && host.narrow_terminal_active()",
      `active_for(host, None)
}

pub(crate) fn wide_ime(host: &dyn TerminalSurfaceHost) -> bool {
    use opencode_ui::style;
    cfg!(target_os = "android") && style::touch_controls() && !style::narrow()
        && (style::keyboard_inset() > 0.0 || style::keyboard_resizes_viewport())
        && host.terminal_untracked().is_screen_focused() && !host.is_window_blurred()
        && host.allows_terminal_input() && host.is_checked_out_server_routed()
}

fn active_for(host: &dyn TerminalSurfaceHost, target: Option<(&str, &str)>) -> bool {
    if host.narrow_terminal_active() {
        return opencode_ui::style::touch_controls() && target.is_none_or(|(wk, id)| {
            ops::active_terminal_workspace_key(host).as_deref() == Some(wk)
                && crate::side_ops::ws_active_matches(host, wk, id)
        });
    }
    if !wide_ime(host) { return false; }
    let Some((wk, id)) = crate::side_ops::terminal_focus(host) else { return false };
    target.is_none_or(|pair| pair == (wk.as_str(), id.as_str()))
        && host.side_tab_visible(&crate::panel_key(&id))
        && ops::terminal_tab_untracked(host, &wk, &id).is_some_and(|tab| tab.retained.wide_touch_bar.get())`,
    ],
    [/(fn press_key\([^]*?)!is_bar_active\(host\)/, "$1!active_for(host, Some((wk, tab_id)))"],
  ])
  // The terminal plugin caches its outer view, including the touch bar, by this stamp.
  patch(`${terminal}/rename.rs`, [
    ["pane.ctrl_latch.visual_tag().hash(h);", "$&\n    crate::touch_keys::wide_ime(host).hash(h);"],
  ])
  patch(`${terminal}/grid/mod.rs`, [
    [
      "let layout = compute_pane_layout(s, pane_size, env_scale);",
      `let mut layout = compute_pane_layout(s, pane_size, env_scale);
    let keys = !narrow && shown && focused && crate::touch_keys::wide_ime(s)
        && pane_size.1 >= crate::touch_keys::STRIP_H + layout.cell_h
        && crate::side_ops::terminal_focus(s).is_some_and(|(wk, id)| wk == ws_key && tab_id == Some(id.as_str()));
    if keys {
        let size = (pane_size.0, pane_size.1 - crate::touch_keys::STRIP_H);
        layout = compute_pane_layout(s, size, env_scale);
    }`,
    ],
    [
      "pane_shell(p, viewport, find_bar, failure, bell)",
      `let keys = keys && failure.is_none() && tab_id == Some(tab.id.as_str());
            tab.retained.wide_touch_bar.set(keys);
            let pane = $&;
            if keys { pane.child(crate::touch_keys::bar(s, p, ws_key, &tab.id)) } else { pane }`,
    ],
  ])

  // Change only visual placement. permission/mod.rs keeps perm-options for open_at,
  // the second tap and focus restoration. Let Rune flip the menu if space is tight.
  return (path, change) => {
    if (path !== "crates/opencode-ui/src/popup/view.rs") return adapt(path, change)
    adapt(path, (src) =>
      apply(path, change(src), [
        [
          "let menu = inner::apply_card_shift(menu, shown.menu.card, at_point);",
          `$&
    let anchor = if placed.anchor == "perm-options" && s.max_width().is_some_and(|w| w < 512.0) {
        "permission-card"
    } else { placed.anchor };`,
        ],
        ["menu,\n        placed.anchor,", "menu,\n        anchor,"],
      ]),
    )
  }
}
