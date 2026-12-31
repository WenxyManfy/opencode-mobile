import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

// Run the actual Android completion handler with overlapping status messages.
// Only supply the fields used by that handler, without a window or a renderer.
test("a confirmed rewind updates its own live toast once, even behind a newer one", async () => {
  const tmp = mkdtempSync(join(scratch, "ocm-rewind-"))
  try {
    const handler = readFileSync("android/phone/rewind.rs", "utf8")
    await Bun.write(join(tmp, "rewind.rs"), `
#![allow(dead_code)]
#[derive(Clone)] struct Undo { session: &'static str, server: i32, attempt: i32 }
#[derive(Clone)] struct Entry { id: u64, title: String, description: Option<String>, action: Option<status_toast::ToastAction> }
mod status_toast {
    use super::*;
    #[derive(Clone)] pub enum ToastAction { Custom(DesktopToastAction) }
    #[derive(Clone)] pub enum DesktopToastAction { UndoRewind(Undo) }
    pub const DURATION: f64 = 5.0;
    pub fn update_id(s:&mut App, id:u64, entry:Entry, _:Option<f64>) { s.updates.push((id,entry.title)); }
}
mod opencode_ui { pub mod toast { pub enum Shown { Status(Box<super::super::Entry>), Uploads } } }
mod opencode_i18n {
    pub struct Locale;
    pub fn locale() -> Locale { Locale }
    impl Locale { pub fn id(&self) -> &'static str { if std::env::args().len()==1 { "ru" } else { "fr" } } }
    macro_rules! t { ("session.rewind.toast.title") => { "Restauré" }; }
    pub(crate) use t;
}
use opencode_ui::toast::Shown;
struct Row { options: Shown }
struct Stack(Vec<Row>);
impl Stack { fn entries(&self) -> &[Row] { &self.0 } }
struct Toast { stack: Stack }
impl Toast { fn current(&self) -> Option<&Entry> {
    self.stack.entries().iter().rev().find_map(|e| match &e.options { Shown::Status(x) => Some(x.as_ref()), _ => None })
} }
struct App { toast: Toast, updates: Vec<(u64,String)> }
impl App {
    fn rewind_server(&self) -> i32 { 1 }
    fn rewind(&self) -> &Self { self }
    fn android_matches_rewind(&self, undo:&Undo, boundary:&str) -> bool { undo.attempt == 7 && boundary == "m" }
}
struct Value;
impl std::ops::Index<&str> for Value { type Output = Self; fn index(&self,_:&str)->&Self { self } }
impl Value { fn as_str(&self)->Option<&str>{Some("m")} fn as_array(&self)->Option<&[u8]>{Some(&[1,2])} }
${handler}
fn main() {
    use status_toast::{DesktopToastAction::UndoRewind, ToastAction::Custom};
    let row = |id, server, session, attempt| Row { options: Shown::Status(Box::new(Entry {
        id, title:"...".into(), description:None, action:Some(Custom(UndoRewind(Undo { session, server, attempt }))),
    })) };
    let mut s=App { toast:Toast { stack:Stack(vec![row(12,1,"a",7),row(13,1,"a",6),row(14,2,"a",7),row(15,1,"b",7)]) }, updates:vec![] };
    android_rewind_result(&mut s,&Value,"a");
    s.toast.stack.0.remove(0); // dismissed, no longer eligible
    android_rewind_result(&mut s,&Value,"a");
    for (id,title) in s.updates { println!("{id} {title}"); }
}`)
    const exe = join(tmp, process.platform === "win32" ? "rewind.exe" : "rewind")
    run(["rustc", `+${versions.rust}`, "--edition=2024", "rewind.rs", "-o", exe], tmp)
    expect(run([exe], tmp)).toStartWith("12 ")
    expect(run([exe, "fr"], tmp)).toBe("12 Restauré")
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30_000)
