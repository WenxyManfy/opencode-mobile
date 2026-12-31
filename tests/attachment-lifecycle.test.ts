import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { mobileAttachments } from "../scripts/mobile-attachments"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

function sources() {
  const base = "upstream/opencode/packages/desktop"
  const files = new Map<string, string>()
  mobileAttachments((file, change) => files.set(file, change(readFileSync(join(base, file), "utf8"))))
  return files
}

const handlesPath = "features/composer-input/src/attachments/handles.rs"
const transferPath = "features/composer-input/src/attachments/transfer.rs"

test("Android document event gates precede landing, registration and HTTP, and arm a deadline", () => {
  const files = sources()
  const handles = files.get(handlesPath)!
  const transfer = files.get(transferPath)!
  const before = (text: string, guard: string, action: string) => {
    expect(text.indexOf(guard)).toBeGreaterThan(-1)
    expect(text.indexOf(action)).toBeGreaterThan(text.indexOf(guard))
  }
  expect(handles).toContain("std::thread::Builder::new().name(\"ocm-saf-read\".into())")
  expect(handles).toContain("let _lease = lease;")
  expect(handles).toContain("if let Some(w) = &wake { w(); }")
  expect(handles).toContain("let result = handle.read_inline().await;\n                    #[cfg(target_os = \"android\")]\n                    if !control.worker_progress() { break; }")
  const fallback = handles.slice(handles.indexOf("let (fallback_mime, size, source)"), handles.indexOf("guard.mark_attempt_done(fallback_attempt)"))
  before(fallback, "if !control.worker_live() { break; }", "guard.send(Copied::BeginUpload")
  before(fallback, "stop = control.flag()", "execute_upload(server")
  before(transfer, "let read_changed = expire_android_reads(host, tx)", "for copied in events")
  const inline = transfer.slice(transfer.indexOf("Copied::InlineReady"), transfer.indexOf("Copied::BeginUpload"))
  before(inline, "android_reads.take_read(read_id", "host.land_inline")
  const begin = transfer.slice(transfer.indexOf("Copied::BeginUpload"), transfer.indexOf("Copied::UploadUnavailable"))
  before(begin, "live_attempt(attempt", "uploads::Event::StartedWithAttempt")
  expect(transfer).toContain("stop.store(true, Ordering::Release)")
  expect(transfer).toContain("changed |= expire_android_reads(host, tx); sync_android_read_wake(host, tx)")
  const send = transfer.slice(transfer.indexOf("async fn send_body"), transfer.indexOf("pub(super) async fn execute_upload"))
  before(send, "if !android_read_gate(stop, control, false) { return Err(UploadError::Aborted); }", "server.upload_tagged")
  expect(send).toContain("android_read_gate(stop, control, n > moved)")
  expect(send).toContain("let result = server.upload_tagged_owned(tag, directory, name, body, total, &mut sent, &mut ownership.0)")
  const resolve = transfer.slice(transfer.indexOf("async fn resolve_handle_body"), transfer.indexOf("async fn resolve_web_file_body"))
  before(resolve, "let alive = || android_read_gate(stop, control, false)", "handle.read_range")
  expect(resolve).toContain("control: Option<&AndroidReadControl>")
  expect(resolve).toContain("let read = reader.read(&mut chunk);\n            if !android_read_gate(stop, control, false)")
  expect(transfer).toContain("resolve_handle_body(handle, &name, known_mime.is_some(), &stop, control.as_ref())")
  expect(transfer).toContain("send_body(server, &tag, directory, &name, attempt, &stop, control.as_ref(),")
  expect(transfer).toContain("android_reads.cancel_attempt(attempt)")
  expect(transfer).toContain("a.runner.pending_handles.settle_all(&cancelled.reads)")
  expect(transfer).toContain("tx.wake_at_key(ANDROID_READ_WAKE_KEY")
})

test("Android SAF batch lifecycle cancels stalled and late reads without blocking other drafts or leaking worker slots", async () => {
  const files = sources()
  const handles = files.get(handlesPath)!
  const transfer = files.get(transferPath)!
  const p1 = handles.indexOf("#[derive(Clone, Copy, Debug, PartialEq, Eq)]\npub enum PendingHandlePhase")
  const p2 = handles.indexOf("/// Normalizes a picked handle", p1)
  const b1 = handles.lastIndexOf("#[cfg(target_os = \"android\")]\npub(super) mod android_reads {")
  const c1 = transfer.lastIndexOf("fn cancel_android_batch(")
  const c2 = transfer.indexOf("#[cfg(target_os = \"android\")]\nfn expire_android_reads", c1)
  for (const index of [p1, p2, b1, c1, c2]) expect(index).toBeGreaterThan(-1)
  const book = handles.slice(b1).replace("#[cfg(target_os = \"android\")]\n", "")
  const cleanup = transfer.slice(c1, c2).replace("fn cancel_android_batch(", "pub(super) fn cancel_android_batch(")
  const uploads = readFileSync("upstream/opencode/packages/desktop/features/composer-input/src/attachments/uploads.rs", "utf8")
  const dir = mkdtempSync(join(scratch, "ocm-saf-lifecycle-"))
  try {
    const harness = join(dir, "lifecycle.rs")
    const binary = join(dir, process.platform === "win32" ? "lifecycle.exe" : "lifecycle")
    await Bun.write(harness, [
      "extern crate self as rune;\npub mod machine {",
      "pub type Attempt=u64; #[derive(Default)] pub struct Seq(u64); impl Seq { pub fn next(&mut self)->Attempt { self.0+=1; self.0 } }",
      "pub struct Effects<T>(Vec<T>); impl<T> Effects<T> { pub fn none()->Self { Self(Vec::new()) } pub fn one(v:T)->Self { Self(vec![v]) } pub fn extend(&mut self,v:impl IntoIterator<Item=T>) {self.0.extend(v)} pub fn is_empty(&self)->bool { self.0.is_empty() } }",
      "impl<T> IntoIterator for Effects<T> { type Item=T; type IntoIter=std::vec::IntoIter<T>; fn into_iter(self)->Self::IntoIter {self.0.into_iter()} } }",
      "use machine::{Attempt,Seq}; use std::time::{Instant,Duration}; use std::sync::atomic::Ordering; type ServerKey=String;",
      handles.slice(p1, p2),
      "mod handles {\n" + book + "\n}",
      "mod uploads {\n" + uploads + "\n}",
      "use handles::android_reads::{Book,Control,Lease,DEADLINE,gate_at};",
      "struct Runner { pending_handles:PendingHandles, android_reads:Book, seq:Seq }",
      "struct Host { runner:Runner, uploads:uploads::Uploads, aborted:Vec<Attempt>, landed:Vec<Attempt> }",
      "trait AttachmentsHost { fn attach_mut(&mut self)->&mut Host; } impl AttachmentsHost for Host {fn attach_mut(&mut self)->&mut Host {self}}",
      "mod transfer { use super::*; fn cancel_upload_core(host:&mut dyn AttachmentsHost,id:&str) { let a=host.attach_mut(); for e in uploads::step(&mut a.runner.seq,&mut a.uploads,uploads::Event::Cancelled{id}) { if let uploads::Effect::Abort(aid)=e {a.aborted.push(aid);} } } " + cleanup + "\n}",
      "fn started(h:&mut Host, id:&str, attempt:Attempt) { let fx=uploads::step(&mut h.runner.seq,&mut h.uploads,uploads::Event::StartedWithAttempt{attempt,id,name:id,mime:\"text/plain\",size:10}); assert!(!fx.is_empty()); }",
      "fn inline(h:&mut Host,id:Attempt, now:Instant) { if !h.runner.android_reads.take_read(id,now) || !h.runner.pending_handles.settle(id) { return; } h.landed.push(id); }",
      "fn main() {",
      "let t=Instant::now(); let stuck=Lease::acquire().unwrap(); let second=Lease::acquire().unwrap(); assert!(Lease::acquire().is_none());",
      "let late=Control::new(t); let flag=late.flag(); assert!(gate_at(&flag,Some(&late),t+Duration::from_secs(119),false)); assert!(!flag.load(Ordering::Acquire)); let mut http_starts=0; if gate_at(&flag,Some(&late),t+Duration::from_secs(121),true) {http_starts+=1;} assert_eq!(http_starts,0); assert!(flag.load(Ordering::Acquire));",
      "let progressing=Control::new(t); let pflag=progressing.flag(); assert!(gate_at(&pflag,Some(&progressing),t+Duration::from_secs(90),true)); assert!(gate_at(&pflag,Some(&progressing),t+Duration::from_secs(180),true)); assert!(gate_at(&pflag,Some(&progressing),t+Duration::from_secs(290),true)); assert!(!pflag.load(Ordering::Acquire)); assert!(gate_at(&pflag,Some(&progressing),t+Duration::from_secs(400),false)); assert!(!gate_at(&pflag,Some(&progressing),t+Duration::from_secs(411),false)); assert!(pflag.load(Ordering::Acquire));",
      "let mut h=Host { runner:Runner {pending_handles:PendingHandles::default(),android_reads:Book::default(),seq:Seq::default()},uploads:uploads::Uploads::default(),aborted:vec![],landed:vec![] };",
      "let a=Control::new(t); let b=Control::new(t+Duration::from_secs(30));",
      "h.runner.android_reads.register(a.clone(),vec![(1,Some(11)),(2,Some(12))]); h.runner.android_reads.register(b.clone(),vec![(3,Some(13))]);",
      "for (id,server,draft) in [(1,\"local\",\"a\"),(2,\"local\",\"a\"),(3,\"remote\",\"b\")] { h.runner.pending_handles.queue(id,server.to_owned(),Some(draft.into()),\"file\".into(),PendingHandlePhase::Queued); }",
      "started(&mut h,\"queued-a\",12); started(&mut h,\"upload-b\",13); assert_eq!(h.runner.android_reads.next_wait(t),Some(DEADLINE));",
      "let due=t+DEADLINE; let mut expired=h.runner.android_reads.expire(due); assert_eq!(expired.len(),1); transfer::cancel_android_batch(&mut h,expired.pop().unwrap());",
      "assert!(a.flag().load(Ordering::Acquire)); assert!(!b.flag().load(Ordering::Acquire)); assert!(!h.runner.pending_handles.has_for(&\"local\".into(),Some(\"a\"))); assert!(h.runner.pending_handles.has_for(&\"remote\".into(),Some(\"b\"))); assert_eq!(h.uploads.list().iter().map(|u|u.attempt).collect::<Vec<_>>(),vec![13]); assert_eq!(h.aborted,vec![12]);",
      "inline(&mut h,1,due); assert!(h.landed.is_empty()); assert_ne!(h.runner.android_reads.live_attempt(11,due),Some(true)); assert!(uploads::step(&mut h.runner.seq,&mut h.uploads,uploads::Event::Succeeded{attempt:12}).is_empty());",
      "let _=uploads::step(&mut h.runner.seq,&mut h.uploads,uploads::Event::Progress{attempt:13,loaded:5,total:10,now:1.0});",
      "let cancelled=h.runner.android_reads.cancel_attempt(13).unwrap(); transfer::cancel_android_batch(&mut h,cancelled); assert!(b.flag().load(Ordering::Acquire)); assert!(!h.runner.pending_handles.has_any()); assert!(h.uploads.is_empty()); assert!(uploads::step(&mut h.runner.seq,&mut h.uploads,uploads::Event::Succeeded{attempt:13}).is_empty());",
      "assert!(Lease::acquire().is_none()); drop(second); let next=Lease::acquire().unwrap(); assert!(Lease::acquire().is_none());",
      "let c=Control::new(due); h.runner.android_reads.register(c.clone(), vec![(4,Some(14))]); h.runner.pending_handles.queue(4,\"local\".into(),Some(\"a\".into()),\"new\".into(),PendingHandlePhase::Reading);",
      "inline(&mut h,4,due); inline(&mut h,4,due); assert_eq!(h.landed,vec![4]); assert!(!h.runner.pending_handles.has_any()); assert!(h.runner.android_reads.next_wait(due).is_none()); assert!(!c.flag().load(Ordering::Acquire));",
      "let d=Control::new(due); h.runner.android_reads.register(d.clone(),vec![(5,Some(15))]); h.runner.pending_handles.queue(5,\"local\".into(),Some(\"c\".into()),\"fallback\".into(),PendingHandlePhase::Uploading); assert_eq!(h.runner.android_reads.live_attempt(15,due),Some(true)); started(&mut h,\"fallback\",15); let fx=uploads::step(&mut h.runner.seq,&mut h.uploads,uploads::Event::Succeeded{attempt:15}).into_iter().collect::<Vec<_>>(); assert_eq!(fx,vec![uploads::Effect::Resolve(15)]); h.runner.android_reads.discard(&[5]); h.runner.pending_handles.settle(5); assert!(h.uploads.is_empty()); assert!(!h.runner.pending_handles.has_any()); assert!(!d.flag().load(Ordering::Acquire));",
      "drop(next); drop(stuck); assert!(Lease::acquire().is_some()); }",
    ].join("\n"))
    run(["rustc", "+" + versions.rust, "--edition=2024", harness, "-o", binary])
    expect(run([binary])).toBe("")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)

test("Android SAF failure messages compile as Rust and preserve both locales", async () => {
  const files = sources()
  const cases = [
    {
      file: handlesPath,
      fn: "busy",
      ru: "Чтение документов занято. Попробуйте позже или перезапустите приложение.",
      en: "Document readers are busy. Try again later or restart the app.",
    },
    {
      file: transferPath,
      fn: "timeout",
      ru: "Чтение документов заняло слишком много времени. Выберите файлы снова.",
      en: "Reading documents timed out. Select the files again.",
    },
  ]
  const dir = mkdtempSync(join(scratch, "ocm-saf-locales-"))
  try {
    const harness = join(dir, "locales.rs")
    const binary = join(dir, process.platform === "win32" ? "locales.exe" : "locales")
    const functions = []
    const assertions = []
    for (const { file, fn, ru, en } of cases) {
      // Compile the actual generated Rust expression, replacing only the locale lookup.
      const source = files.get(file)!
      const matches = Array.from(source.matchAll(/let detail = if opencode_i18n::locale\(\)\.id\(\) == "ru" \{\n[^\n]+\n\s+\} else \{ "[^\n]+" \};/g))
        .filter((match) => match[0].includes(en))
      expect(matches).toHaveLength(1)
      const detail = matches[0][0].replace("opencode_i18n::locale().id()", "locale")
      functions.push("fn " + fn + "(locale: &str) -> &'static str { " + detail + " detail }")
      for (const [locale, text] of [["ru", ru], ["en", en]]) {
        // Expected bytes are independent of Rust's string-escape syntax.
        assertions.push("assert_eq!(" + fn + "(\"" + locale + "\").as_bytes(), &[" +
          Array.from(Buffer.from(text, "utf8")).join(",") + "]);")
      }
    }
    await Bun.write(harness, [...functions, "fn main() {", ...assertions, "}"].join("\n"))
    run(["rustc", "+" + versions.rust, "--edition=2024", harness, "-o", binary])
    expect(run([binary])).toBe("")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
