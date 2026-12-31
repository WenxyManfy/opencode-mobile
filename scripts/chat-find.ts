// Android's narrow More menu gets a touch route to Desktop's existing session Find.
// All edits apply to the generated Desktop copy, never the pinned upstream tree.
function edit(source: string, label: string, edits: [string, string][]) {
  let src = source.replaceAll("\r\n", "\n")
  for (const [before, after] of edits) {
    if (src.split(before).length !== 2) throw Error("Review chat Find " + label + ": " + before.slice(0, 100))
    src = src.replace(before, () => after)
  }
  return src
}

const scope = `
// Only route identity, never query text or transcript content, is captured by the More row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatFindScope {
    pub server: String,
    pub session: String,
    pub tab_uid: String,
    pub route_key: String,
    pub source_id: u64,
}
`

export function chatFindHost(source: string) {
  if (source.includes("fn chat_find_scope(")) throw Error("Chat Find host already adapted")
  const viewImport = "use crate::session::NarrowView;"
  const tabAnchor = "    /// Currently active tab UID, if any."
  return edit(source, "host", [
    [viewImport, viewImport + "\n" + scope],
    [tabAnchor, `    /// A snapshot of the exact visible local chat's Find action, or none.
    fn chat_find_scope(&self) -> Option<ChatFindScope> { None }

    /// The host revalidates the snapshot before opening its existing Find.
    fn open_chat_find(&mut self, _opened: &ChatFindScope, _tx: &mut Tx) {}

` + tabAnchor],
  ])
}

const appMethods = `
    fn chat_find_scope(&self) -> Option<opencode_feature_narrow::host::ChatFindScope> {
        use opencode_feature_narrow::{MoreDrawer, Presence, TabsDrawer};
        if !self.narrow() || self.window.is_settings() || App::settings_open(self)
            || self.opening.is_some() || !self.live() { return None; }
        let narrow = self.narrow_state();
        if !matches!(narrow.more, MoreDrawer::Menu) || narrow.more_presence != Presence::Shown
            || narrow.tabs != TabsDrawer::Closed || narrow.tabs_presence != Presence::Gone {
            return None;
        }
        let Route::Session { server, id } = &*self.route else { return None; };
        // Require the checked-out, desired and routed peer to be precisely the embedded
        // server, not a remote alias or a server switch which has not settled.
        if !server.is_sidecar() || server != active(self)
            || server != &crate::servers::runtime::desired(self) || id.is_empty()
            || App::active_session_id(self) != Some(id.as_str()) { return None; }
        // current_tab_str resolves the root tab when a real child session is routed.
        let uid = self.current_tab_str()?;
        if uid.is_empty() || !self.tabs.iter().any(|tab| tab.uid_str() == uid
            && !tab.is_draft() && &tab.server == server && self.tab_in_strip(tab)) { return None; }
        let mut route_key = String::new();
        self.write_route_key(&mut route_key);
        Some(opencode_feature_narrow::host::ChatFindScope {
            server: server.as_str().to_owned(), session: id.clone(), tab_uid: uid.to_owned(),
            route_key, source_id: session_view::TimelineHost::transcript_source_id(self),
        })
    }

    fn open_chat_find(&mut self, opened: &opencode_feature_narrow::host::ChatFindScope, tx: &mut Tx) {
        if self.chat_find_scope().as_ref() != Some(opened) { return; }
        // Existing Find reveals the conversation, closes More and the picker, opens
        // on the current transcript store/session, and focuses the find input.
        self.open_find(tx);
    }
`

export function chatFindApp(source: string) {
  if (source.includes("fn chat_find_scope(")) throw Error("Chat Find app already adapted")
  const anchor = "impl NarrowHost for App {"
  return edit(source, "app", [[anchor, anchor + "\n" + appMethods]])
}

const menuOps = `    fn wire_chat_find(&self, el: El, opened: crate::host::ChatFindScope) -> El;
`
const menuCallback = `
    fn wire_chat_find(&self, el: El, opened: crate::host::ChatFindScope) -> El {
        el.on_press(move |s: &mut H, tx: &mut Tx| s.open_chat_find(&opened, tx))
    }
`
const menuRow = `
    if let Some(opened) = s.chat_find_scope() {
        let find_label = t!("rune.command.session.find");
        list = list.child(ops.wire_chat_find(row().key("narrow-more-chat-find")
            .role("button").label_static(find_label).focusable(true).w_full().min_h(44.0)
            .py(4.0).pl(12.0).pr(8.0).gap(8.0).center_y().radius(4.0).hover(p.hover)
            .child(icon(&ic::MAGNIFYING_GLASS, 16.0).color(p.icon_muted))
            .child(text(find_label).font(MENU).color(p.text).wrap().grow(1.0).shrink().min_w(0.0)),
            opened));
    }
`

export function chatFindMenu(source: string) {
  if (source.includes("fn wire_chat_find(")) throw Error("Chat Find menu already adapted")
  // Runs after the existing HTML preview/public text-reader adaptations for this same
  // file; their rows survive, and their independently scoped actions remain unchanged.
  const ops = "trait MoreOps {\n"
  const impl = "impl<H: NarrowHost + 'static> MoreOps for H {"
  const list = "    let mut list = col().w_full().gap(2.0).padding(2.0);"
  return edit(source, "menu", [
    [ops, ops + menuOps],
    [impl, impl + "\n" + menuCallback],
    [list, list + "\n" + menuRow],
  ])
}
