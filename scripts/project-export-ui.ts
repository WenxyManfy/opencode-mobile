import { readFileSync } from "node:fs"

type Adapt = (path: string, change: (source: string) => string) => void
const model = "features/projects/src/remote_picker/mod.rs"
const host = "features/projects/src/host.rs"
const app = "apps/desktop/src/workspace/projects.rs"
const view = "features/projects/src/remote_picker/view.rs"
const stateSource = () => readFileSync(new URL("../android/phone/project_export_state.rs", import.meta.url), "utf8").replaceAll("\r\n", "\n")

function exact(source: string, before: string, after: string, count = 1): string {
  if (source.split(before).length !== count + 1)
    throw Error("Review Android project ZIP adapter: " + before.slice(0, 100))
  return source.replaceAll(before, () => after)
}

// Compose AFTER the existing documents adapter. That adapter always starts at
// pinned upstream, so a separate write would lose import/SAF and picker fixes.
export function projectExportDocuments(adapt: Adapt): Adapt {
  return (path, change) => {
    if (![model, host, app].includes(path)) return adapt(path, change)
    adapt(path, (source) => {
      let src = change(source)
      if (path === host) {
        const anchor = "    fn import_project_zip(&mut self, _tx: &mut Tx) {}"
        return exact(src, anchor, anchor + `
    #[cfg(target_os = "android")]
    fn export_project_zip(&mut self, _tx: &mut Tx) {}
    #[cfg(target_os = "android")]
    fn reap_project_zip(&mut self) {}`)
      }
      if (path === app) {
        const anchor = "    fn import_project_zip(&mut self, tx: &mut Tx) { crate::android::import_zip(self, tx); }"
        return exact(src, anchor, anchor + `
    #[cfg(target_os = "android")]
    fn export_project_zip(&mut self, tx: &mut Tx) { crate::android::export::pick(self, tx); }
    #[cfg(target_os = "android")]
    fn reap_project_zip(&mut self) { crate::android::export::reap_unclaimed(); }`)
      }

      src = exact(src, "    zip: Archive,", `    zip: Archive,
    #[cfg(target_os = "android")]
    project_export: project_export_state::ZipExportState,`)
      src = exact(src, "        zip: Archive::Ready,", `        zip: Archive::Ready,
        #[cfg(target_os = "android")]
        project_export: project_export_state::ZipExportState::default(),`, 2)
      src = exact(src, "if !self.local_zip() || self.importing_zip() { return None; }",
        "if !self.local_zip() || self.importing_zip() || self.project_export.busy() { return None; }")
      src = exact(src, "fn sync_input(&mut self, dir: &str) {", `fn sync_input(&mut self, dir: &str) {
        #[cfg(target_os = "android")]
        self.project_export.invalidate();`)
      const typed = `pub fn typed(host: &mut dyn ProjectsHost, tx: &mut Tx) {
    let job = {
        let Some(o) = host.remote_picker_mut().open_mut() else { return };`
      src = exact(src, typed, typed + `
        #[cfg(target_os = "android")]
        o.project_export.invalidate();`)
      const poll = "pub fn poll(host: &mut dyn ProjectsHost, tx: &mut Tx) -> bool {"
      src = exact(src, poll, poll + `
    #[cfg(target_os = "android")]
    {
        // Reap only an unclaimed, expired/stale packet during the existing
        // picker poll. Never schedule frames or expire a claimed writer.
        host.reap_project_zip();
        let target = project_zip_target(host);
        // Tracked Slot::get_mut increments the version even without mutation.
        // Unchanged polls must remain read-only.
        let needs = host.remote_picker().open()
            .is_some_and(|o| o.project_export.needs_reconcile(target.as_ref()));
        if needs && let Some(o) = host.remote_picker_mut().open_mut() {
            let released = o.project_export.reconcile_released();
            let moved = o.project_export.invalidate_if_target(target.as_ref());
            if released || moved { tx.instant(); }
        }
    }`)
      return src + '\n#[cfg(target_os = "android")]\nmod project_export_state {\n' + stateSource() + '\n}\n' + `
#[cfg(target_os = "android")]
pub use project_export_state::{ZipTarget, ZipTicket};

/// The currently loaded, direct child of the embedded project's root; not
/// a typed suggestion, legacy folder, remote server, or arbitrary path.
#[cfg(target_os = "android")]
pub fn project_zip_target(host: &dyn ProjectsHost) -> Option<ZipTarget> {
    let open = host.remote_picker().open()?;
    let conn = open.conn.as_ref()?;
    let live = host.live_server()?;
    if !host.is_live() || open.server != host.active_server() || !open.server.is_sidecar()
        || !conn.android_embedded() || !live.android_embedded() || conn.base != live.base {
        return None;
    }
    let tree = open.tree.result()?;
    let selected = open.pickable()?;
    if selected != tree { return None; }
    ZipTarget::from_embedded(&live.base, &std::env::var("OPENCODE_SERVER_URL").ok()?,
        &std::env::var("HOME").ok()?, &selected, true)
}

#[cfg(target_os = "android")]
impl Open {
    pub fn project_export_busy(&self) -> bool { self.project_export.busy() }
    pub fn zip_export_error(&self) -> Option<&'static str> { self.project_export.error() }
    pub fn project_export_error(&mut self, error: &'static str) { self.project_export.set_error(error); }

    pub fn begin_project_export(&mut self, target: ZipTarget) -> Option<ZipTicket> {
        if self.importing_zip() || self.project_export.busy() { return None; }
        let ticket = self.project_export.begin(target)?;
        self.suggest = Suggest::Closed;
        self.input.focused = false;
        Some(ticket)
    }
    pub fn end_project_export(&mut self, ticket: &ZipTicket, current: Option<&ZipTarget>, error: Option<&'static str>) -> bool {
        self.project_export.complete(ticket, current, error)
    }
    pub fn can_settle_project_export(&self, ticket: &ZipTicket) -> bool {
        self.project_export.can_settle_preview(ticket)
    }
    pub fn has_project_export_ticket(&self, ticket: &ZipTicket) -> bool {
        self.project_export.has_pending_ticket(ticket)
    }
    pub fn settle_project_export(&mut self, ticket: &ZipTicket) -> bool {
        self.project_export.settle_preview(ticket)
    }
}
`
    })
  }
}

// Compose AFTER phone layout, touch fixes and locale transforms. In particular,
// keep the existing ZIP import panel/action, recent list, and narrow footer.
export function projectExportLayout(adapt: Adapt): Adapt {
  return (path, change) => {
    if (path !== view) return adapt(path, change)
    adapt(path, (source) => {
      let src = change(source)
      src = exact(src, "    ImportZip,", "    ImportZip,\n    ExportProjectZip,")
      const action = "        PickerAction::ImportZip => s.import_project_zip(tx),"
      src = exact(src, action, action + "\n        PickerAction::ExportProjectZip => s.export_project_zip(tx),")
      src = exact(src, "let busy = o.importing_zip();", "let busy = o.importing_zip() || o.project_export_busy();")
      const error = `if let Some(error) = o.zip_error() {
        body = body.child(text(error).key("directory-picker-zip-error").font(UI).color(p.text).wrap());
    }`
      return exact(src, error, error + `
    if super::project_zip_target(host).is_some() {
        let russian = opencode_i18n::locale().id() == "ru";
        let busy = o.project_export_busy();
        let label = if busy {
            if russian { "Подготовка ZIP…" } else { "Preparing ZIP…" }
        } else if russian { "Подготовить ZIP проекта" } else { "Prepare project ZIP" };
        let prepare = button(label, ButtonVariant::Neutral).disabled(busy || o.importing_zip());
        let prepare = ops.wire_action_btn(prepare, PickerAction::ExportProjectZip).build(k)
            .key("directory-picker-project-zip-export").label(label).min_h(44.0).focus_default(p);
        body = body.child(prepare);
    }
    if let Some(error) = o.zip_export_error() {
        body = body.child(text(error).key("directory-picker-project-zip-error").font(UI).color(p.text).wrap());
    }`)
    })
  }
}
