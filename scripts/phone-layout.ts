// Only the disposable Android copy changes. Keep the same Desktop views, actions and translations.
type Adapt = (path: string, change: (src: string) => string) => void

export function phoneLayout(adapt: Adapt) {
  // Fail the update if one part of a multi-line change no longer applies to the pinned Desktop.
  function patch(path: string, edits: [string | RegExp, string][]) {
    adapt(path, (src) => {
      for (const [before, after] of edits) {
        const next = src.replace(before, after)
        if (next === src) throw Error(`Review phone layout: ${path} (${before})`)
        src = next
      }
      return src
    })
  }

  // On narrow screens the fixed-width recommendation badge otherwise runs into the Connect button.
  patch("features/settings/src/pages/providers/view.rs", [
    ["popular_row(ops, p, id, name)", "popular_row(ops, p, id, name, !s.narrow_sm())"],
    [
      "fn popular_row(ops: &dyn ProvidersOps, p: &Pal, id: &str, name: &str)",
      "fn popular_row(ops: &dyn ProvidersOps, p: &Pal, id: &str, name: &str, phone: bool)",
    ],
    ["popular_row_frame(p, id, name, btn)", "popular_row_frame(p, id, name, btn, phone)"],
    ["name: &str, connect_btn: El)", "name: &str, connect_btn: El, phone: bool)"],
    [
      "let mut main = row().gap(8.0).center_y().child(text(name.to_owned()).font(NAME).color(p.text));",
      `let title = text(name.to_owned()).font(NAME).color(p.text);
    let mut main = if phone {
        col().w_full().items_start().gap(4.0).child(title.w_full().wrap())
    } else {
        row().gap(8.0).center_y().child(title)
    };`,
    ],
    ['text(t!("settings.providers.connected.empty")).font(NAME_REGULAR).color(p.muted)', "$&.wrap()"],
  ])

  patch("features/settings/src/pages/extensions.rs", [
    [/fn extensions_page_frame\(\s*p: &Pal,/, "$&\n    phone: bool,"],
    [/extensions_page_frame\(\s*p,/, "$&\n        !s.narrow_sm(),"],
    [
      /let heading = row\(\)[^;]*?text\(t!\("settings.extensions.availableAll"\)\)[^;]*?\.child\(link\);/,
      `let title = text(t!("settings.extensions.availableAll")).font(LINE).color(p.text);
    let heading = if phone {
        col().w_full().gap(4.0).child(title.wrap()).child(link)
    } else {
        row().w_full().min_h(24.0).gap(8.0).center_y().wrap()
            .child(title.grow(1.0).shrink().min_w(0.0)).child(link)
    };`,
    ],
    ['text(t!("settings.extensions.manageConfig")).font(LINE).color(p.muted)', "$&.wrap()"],
    [
      "row().gap(12.0).center_y().child(manage(p)).children(check_btn)",
      "if s.narrow_sm() { $& } else { col().w_full().gap(8.0).child(manage(p)).children(check_btn) }",
    ],
  ])
  patch("features/connect/src/view.rs", [
    ['text(opencode_i18n::t!("dialog.provider.description")).font(DESCRIPTION).color(p.muted)', "$&.wrap()"],
  ])
  patch("features/connect/src/unpaid.rs", [
    [
      "row().w_full().h(32.0).px(2.0).pb(8.0).center_y().child(",
      "row().w_full().min_h(32.0).px(2.0).pb(8.0).center_y().child(",
    ],
    ['text(t!("dialog.model.unpaid.addMore.title"))', "$&.w_full().wrap()"],
  ])

  // A second panel beside a 160 pt menu can leave only 150 pt for labels and keycaps. Attach
  // it below the main menu on phones, so all six categories and the original shortcuts remain.
  patch("crates/opencode-ui/src/popup/view.rs", [
    [
      "if let Some((o, sub)) = inner::first_standard_sub(shown.menu, shown.subs) {",
      `$&
            let phone = s.max_width().is_some_and(|w| w < 512.0);
            let anchor = if phone { "popup-menu".to_owned() } else { row_key(&sub.id) };`,
    ],
    [
      /&row_key\(&sub.id\),\s*Side::Right,\s*Align::Start,\s*0\.0,/,
      `&anchor,
                if phone { Side::Bottom } else { Side::Right },
                Align::Start,
                0.0,`,
    ],
  ])
  patch("crates/opencode-ui/src/popup/standard.rs", [
    [
      /\.label\(title.to_owned\(\)\)\s*\.h\(ROW_H\)/,
      ".label(title.to_owned())\n        .min_h(ROW_H).py(4.0)",
    ],
    ["p.standard.weak }).grow(1.0)", "$&.shrink().min_w(0.0).wrap()"],
  ])
  patch("apps/desktop/src/shell/menus/app_menu.rs", [
    [
      "Act::ToggleTerminal => s.active_session_id().is_some(),",
      "Act::NewWindow | Act::Minimize | Act::Maximize | Act::FullScreen => false,\n        $&",
    ],
  ])
}
