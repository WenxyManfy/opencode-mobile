// Rune's Android document picker returns content streams. Path-only dialogs are unsupported there.
// Keep the Desktop menus, jobs and success/error handling. Only adapt the platform I/O boundaries.
type Adapt = (path: string, change: (source: string) => string) => void

/** Android portable session JSON must fit the same limit on export and restore. */
const portableJsonMiB = 32
const portableJsonBytes = `${portableJsonMiB} * 1024 * 1024`

export function documents(adapt: Adapt) {
  // Use the built-in OpenCode directory browser for the local server too.
  adapt("features/projects/src/remote_picker/mod.rs", (src) =>
    src
      .replace(
        'let local = !cfg!(target_arch = "wasm32")',
        'let local = !cfg!(any(target_arch = "wasm32", target_os = "android"))',
      )
      .replace(
        "pub struct Open {",
        `$&
    #[cfg(target_os = "android")]
    zip: Archive,`,
      )
      .replaceAll(
        "Open {\n        server:",
        `Open {
        #[cfg(target_os = "android")]
        zip: Archive::Ready,
        server:`,
      )
      .replace("input.focused = true;", 'input.focused = !cfg!(target_os = "android");')
      .replace("self.input.focused = true;", 'self.input.focused = !cfg!(target_os = "android");')
      .replace(
        "fn sync_input(&mut self, dir: &str) {",
        `$&
        #[cfg(target_os = "android")]
        if matches!(self.zip, Archive::Failed(_)) { self.zip = Archive::Ready; }`,
      )
      .replace(
        "if start.is_empty() {",
        `#[cfg(target_os = "android")]
        let start = if o.local_zip() {
            std::env::var("HOME").map(|home| {
                o.home = home.clone();
                format!("{home}/projects")
            }).unwrap_or(start)
        } else { start };
        $&`,
      )
      .replace(
        "impl Open {",
        `#[cfg(target_os = "android")]
enum Archive { Ready, Importing(std::sync::Arc<()>), Failed(&'static str) }

#[cfg(target_os = "android")]
impl Open {
    pub fn local_zip(&self) -> bool {
        self.conn.as_ref().is_some_and(|s| std::env::var("OPENCODE_SERVER_URL").is_ok_and(|url|
            s.base.trim_end_matches('/') == url.trim_end_matches('/')))
    }

    pub fn importing_zip(&self) -> bool { matches!(self.zip, Archive::Importing(_)) }

    pub fn zip_error(&self) -> Option<&'static str> {
        match &self.zip { Archive::Failed(msg) => Some(*msg), _ => None }
    }

    pub fn begin_zip(&mut self) -> Option<std::sync::Arc<()>> {
        if !self.local_zip() || self.importing_zip() { return None; }
        let token = std::sync::Arc::new(());
        self.zip = Archive::Importing(token.clone());
        self.suggest = Suggest::Closed;
        self.input.focused = false;
        Some(token)
    }

    pub fn end_zip(&mut self, token: &std::sync::Arc<()>, error: Option<&'static str>) -> bool {
        if !matches!(&self.zip, Archive::Importing(t) if std::sync::Arc::ptr_eq(t, token)) { return false; }
        self.zip = error.map_or(Archive::Ready, Archive::Failed);
        self.local_zip()
    }
}

$&`,
      ),
  )

  adapt("features/projects/src/host.rs", (src) =>
    src
      .replace(
        "pub trait ProjectsHost: opencode_kernel::AppEnv + opencode_kernel::AppOverlays {",
        `$&
    #[cfg(target_os = "android")]
    fn import_project_zip(&mut self, _tx: &mut Tx) {}`,
      )
      .replace(
        "pub type FileDialogDone =",
        `#[cfg(target_os = "android")]
pub type FileDialogDone = Box<dyn FnOnce(&mut dyn ProjectsHost, Result<Option<serde_json::Value>, String>, &mut Tx) + Send>;
#[cfg(not(target_os = "android"))]
pub type FileDialogDone =`,
      ),
  )
  adapt("apps/desktop/src/workspace/projects.rs", (src) => {
    for (const before of [
      "    fn before_open_project_dialog(&mut self) -> bool {",
      "    tx.open_file(options, move |s: &mut App, result, tx| {",
    ]) {
      if (src.split(before).length !== 2) throw Error(`Review Desktop portable JSON picker: ${before}`)
    }
    return src
      .replace(
        "    fn before_open_project_dialog(&mut self) -> bool {",
        `    #[cfg(target_os = "android")]
    fn import_project_zip(&mut self, tx: &mut Tx) { crate::android::import_zip(self, tx); }

$&`,
      )
      .replace(
        "    tx.open_file(options, move |s: &mut App, result, tx| {",
        `    #[cfg(target_os = "android")]
    tx.pick_file(options, move |s: &mut App, result, tx| {
        use std::io::Read;
        let handle = match result {
            Ok(Some(handle)) => handle,
            Ok(None) => return on_done(s, Ok(None), tx),
            Err(e) => return on_done(s, Err(e.to_string()), tx),
        };
        let deliver = s.deliverer();
        crate::plugin_host::tasks::run_foreground(move || {
            const LIMIT: u64 = ${portableJsonBytes};
            let mut bytes = Vec::new();
            let parsed = handle.reader().and_then(|r| r.take(LIMIT + 1).read_to_end(&mut bytes))
                .map_err(|e| e.to_string()).and_then(|n| {
                    if n as u64 > LIMIT { return Err("JSON > ${portableJsonMiB} MiB".to_owned()); }
                    serde_json::from_slice(&bytes).map(Some).map_err(|e| e.to_string())
                });
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| on_done(s, parsed, tx)));
        });
    });
    #[cfg(not(target_os = "android"))]
$&`,
      )
  })
  adapt("features/projects/src/import.rs", (src) => {
    // 2.7.0 split the native-only Path import from PathBuf. Keep the event and
    // effect payloads aligned with the SAF picker without dropping the host path.
    const changes: [string, string][] = [
      [
        `#[cfg(not(target_arch = "wasm32"))]
use std::path::Path;
use std::path::PathBuf;`,
        `#[cfg(not(target_os = "android"))]
use std::path::PathBuf as ImportFile;
#[cfg(target_os = "android")]
type ImportFile = serde_json::Value;`,
      ],
      ["file: Option<PathBuf>", "file: Option<ImportFile>"],
      ["file: PathBuf", "file: ImportFile"],
      ["target, &file, token", "target, file, token"],
      ["path: &Path,", "path: ImportFile,"],
      [
        "    let parsed = std::fs::read_to_string(path)",
        `    #[cfg(target_os = "android")]
    let parsed: Result<Value, String> = Ok(path);
    #[cfg(not(target_os = "android"))]
$&`,
      ],
    ]
    // A changed import or payload anchor must fail preparation rather than
    // leaving a partially adapted Rust module for the full native build.
    for (const [before, after] of changes) {
      if (src.split(before).length !== 2) throw Error(`Review Desktop JSON import adapter: ${before}`)
      src = src.replace(before, after)
    }
    return src
  })

  adapt("features/session-menu/src/host.rs", (src) =>
    src.replace(
      "pub type SaveFileDone =",
      `#[cfg(target_os = "android")]
pub type SaveFileDone = Box<dyn FnOnce(&mut dyn SessionMenuHost, Result<Option<rune::FileHandle>, String>, &mut Tx) + Send>;
#[cfg(not(target_os = "android"))]
pub type SaveFileDone =`,
    ),
  )
  adapt("apps/desktop/src/session/menu.rs", (src) =>
    src.replace(
      `#[cfg(not(target_arch = "wasm32"))]
        tx.save_file(options,`,
      `#[cfg(target_os = "android")]
        tx.pick_save_file(options, move |s: &mut App, answer, tx| {
            on_done(s, answer.map_err(|e| e.0), tx);
        });
        #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
        tx.save_file(options,`,
    ),
  )
  adapt("features/session-menu/src/export.rs", (src) => {
    const save = `#[cfg(not(target_arch = "wasm32"))]
fn save(host: &mut dyn SessionMenuHost, tx: &mut Tx, target: ExportTarget, name: String, text: String, format: ExportFormat) {`
    for (const before of [
      save,
      "let saved_name = path",
      "let result = std::fs::write(&path, text);",
      'Err(e) => failed(h, &job, format!("{}: {e}", path.display())),',
    ]) {
      if (src.split(before).length !== 2) throw Error(`Review Desktop portable JSON export: ${before}`)
    }
    return src
      .replace(
        save,
        `$&
    // A JSON file larger than the Android importer limit is not a portable backup.
    // Check UTF-8 bytes before offering the SAF destination; Markdown is for reading.
    #[cfg(target_os = "android")]
    if format == ExportFormat::Json && text.len() > ${portableJsonBytes} {
        let reason = if opencode_i18n::locale().id() == "ru" {
            "JSON превышает ${portableJsonMiB} МиБ и не может быть импортирован на Android. Файл не создан. Markdown предназначен только для чтения."
        } else {
            "JSON exceeds ${portableJsonMiB} MiB and cannot be imported on Android. No file was created. Markdown is for reading only."
        };
        return failed(host, &target, reason.to_owned());
    }`,
      )
      .replace(
        "let saved_name = path",
        `#[cfg(target_os = "android")]
                let saved_name = if path.name().is_empty() { name } else { path.name().to_owned() };
                #[cfg(not(target_os = "android"))]
                let saved_name = path`,
      )
      .replace(
        "let result = std::fs::write(&path, text);",
        `#[cfg(target_os = "android")]
                    let result = path.write_bytes(text.as_bytes());
                    #[cfg(not(target_os = "android"))]
                    let result = std::fs::write(&path, text);`,
      )
      .replace(
        'Err(e) => failed(h, &job, format!("{}: {e}", path.display())),',
        `#[cfg(target_os = "android")]
                        Err(e) => failed(h, &job, format!("{saved_name}: {e}")),
                        #[cfg(not(target_os = "android"))]
                        $&`,
      )
  })

  // Tool results, attachments and images share the same stream writer and error reporter.
  adapt(
    "crates/session-view/src/host.rs",
    (src) =>
      src.replace(
        "            tx.save_file(options, move |s: &mut Self, answer, _| match answer {",
        `            #[cfg(target_os = "android")]
            crate::host::save_document::<Self>(options, raw, tx);
            #[cfg(not(target_os = "android"))]
$&`,
      ) +
      `
#[cfg(target_os = "android")]
pub(crate) fn save_document<S: TimelineHost>(options: rune::FileDialogOptions, bytes: impl AsRef<[u8]> + Send + 'static, tx: &mut Tx) {
    tx.pick_save_file(options, move |s: &mut S, answer, _| match answer {
        Ok(Some(file)) => {
            let report = s.output_save_reporter();
            if let Err(e) = rune::task::spawn("save-document", move || {
                if let Err(e) = file.write_bytes(bytes.as_ref()) { report(e.to_string()); }
            }) { s.output_save_failed(e.to_string()); }
        }
        Err(e) => s.output_save_failed(e.to_string()),
        Ok(None) => {}
    });
}
`,
  )
  for (const path of ["timeline/attachments.rs", "images/menu.rs"]) {
    adapt("crates/session-view/src/" + path, (src) =>
      src.replace(
        "tx.save_file(options, move |_: &mut S, answer, _| {",
        `#[cfg(target_os = "android")]
        crate::host::save_document::<S>(options, bytes, tx);
        #[cfg(not(target_os = "android"))]
        $&`,
      ),
    )
  }
}
