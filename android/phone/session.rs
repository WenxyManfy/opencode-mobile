// Replace the second row of mobile tabs and the separate project bar with one compact toolbar.
// Keep Desktop's real panel IDs and enter hooks: files, terminals and context remain full-width.
fn tabs<H: NarrowHost + 'static>(
    s: &H,
    p: &Pal,
    id: &str,
    shown: &str,
    chrome: NarrowChrome,
    all: &[NarrowView],
) -> El {
    let mut bar = row()
        .key("narrow-view-tabs")
        .role("tablist")
        .focus_group()
        .label_static(t!("session.view.select"))
        .w_full()
        .h(38.0)
        .min_h(38.0)
        .center_y()
        .px(6.0)
        .gap(2.0)
        .border_sides(
            if chrome.bottom {
                [1.0, 0.0, 0.0, 0.0]
            } else {
                [0.0, 0.0, 1.0, 0.0]
            },
            p.border,
        )
        .child(
            row()
                .key("narrow-location")
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .clip_soft(0.0)
                .center_y()
                .children(
                    s.location_trigger(p, id)
                        // The project picker stays a separate Tab stop; arrows move only among session tabs.
                        .map(|t| t.focus_group_item(false).h(32.0).shrink().min_w(0.0)),
                ),
        );
    let button = |key: &str, label: &str, selected: bool, face: El| {
        let base = row()
            .key(key.to_owned())
            .role("tab")
            .label(label.to_owned())
            .help(label.to_owned())
            .focusable(true)
            .focus_selected(selected)
            .controls(if selected { "narrow-view-panel" } else { "" })
            .size(32.0, 30.0)
            .radius(6.0)
            .center()
            .hover(p.hover)
            .child(face);
        if selected { base.fill(p.pressed) } else { base }
    };
    let active = shown == CONVERSATION;
    let chat =
        icon(&opencode_ui::style::SESSION, 16.0).color(if active { p.icon } else { p.icon_muted });
    let session = id.to_owned();
    bar = bar.child(
        button(
            "narrow-view-session",
            t!("session.tab.session"),
            active,
            chat,
        )
        .on_press(move |s: &mut H, tx: &mut Tx| {
            crate::select_narrow_view(s, &session, CONVERSATION, tx)
        }),
    );
    let mut selected = active;
    for v in all.iter().filter(|v| v.kind == Kind::Tab) {
        let (session, view) = (id.to_owned(), v.id.clone());
        let chosen = shown == v.id;
        selected |= chosen;
        let face = icon(&v.icon, 16.0).color(if chosen { p.icon } else { p.icon_muted });
        let label: &str = if v.id == "review:changes" { t!("ui.sessionReview.title.git") } else { &v.title };
        bar = bar.child(
            button(&format!("narrow-view-{}", v.id), label, chosen, face)
                .on_press(move |s: &mut H, tx: &mut Tx| enter(s, &session, &view, tx)),
        );
    }
    if all.iter().any(|v| v.kind != Kind::Tab) || s.has_more_views() {
        let open = s.narrow_state().more.is_open();
        let face = text("•••")
            .font(TAB)
            .color(if selected { p.muted } else { p.text });
        bar = bar.child(
            button(
                "narrow-view-more",
                t!("session.tab.more"),
                !selected,
                face,
            )
            // Focusing the overflow trigger must not open it until Enter, Space or a tap.
            .no_focus_follows()
            .expanded(open)
            .on_press(|s: &mut H, tx: &mut Tx| crate::more_drawer(s, MoreEvent::Open, tx)),
        );
    }
    bar
}
