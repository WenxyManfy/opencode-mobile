// Reuse the upstream list, nesting, actions, focus and scrolling. Only its container changes.
pub fn layer<H: NarrowHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    use opencode_ui::palette::Elevate as _;
    use rune::{Align, Side, col, el};
    if !crate::narrow(s) {
        return Vec::new();
    }
    let n = s.narrow_state();
    let tabs = matches!(n.tabs_presence, Presence::Shown);
    if !tabs && !matches!(n.more_presence, Presence::Shown) {
        return Vec::new();
    }
    let [w, h] = cx.layout_size("zoom").unwrap_or([360.0, 720.0]);
    let [top, right, bottom, left] = opencode_ui::style::safe_area();
    let available = (w - right - left - 16.0).max(1.0);
    let (key, anchor, width, content) = if tabs {
        (
            crate::tabs::SHEET,
            "narrow-tabs-trigger",
            308.0_f32,
            crate::tabs::drawer_for_height(s, p, h),
        )
    } else {
        (
            crate::session::MORE_SHEET,
            "narrow-view-more",
            282.0_f32,
            crate::session::more_for_height(s, p, h),
        )
    };
    let side = if s.chrome().bottom {
        Side::Top
    } else {
        Side::Bottom
    };
    let dismiss = el()
        .key("oc-android-popover-outside")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .focusable(false)
        .a11y_hidden()
        .on_press(move |s: &mut H, tx: &mut Tx| {
            tx.instant();
            if tabs {
                dismiss_tabs_dyn(s, tx)
            } else {
                dismiss_more_dyn(s, tx)
            }
        });
    let room = h - top - bottom.max(opencode_ui::style::keyboard_inset()) - 16.0;
    let popup = col()
        .key(key)
        .role("menu")
        .w(width.min(available))
        .max_h(room.clamp(1.0, 480.0))
        .padding(5.0)
        .radius(8.0)
        .fill(p.layer1)
        .elevate(p.floating)
        .no_window_drag()
        .motion(rune::Spring::NONE)
        .instant_changes()
        .on_press(|_: &mut H| {})
        .child(content)
        .anchored_fit(anchor, side, Align::End, 5.0)
        .anchored_round()
        .anchored_in("oc-android-popover-outside");
    vec![dismiss, popup]
}
