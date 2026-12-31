import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { mobileAttachments } from "../scripts/mobile-attachments"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

function generated() {
  const files = new Map<string, string>()
  mobileAttachments((file, change) =>
    files.set(file, change(readFileSync(join("upstream/opencode/packages/desktop", file), "utf8"))))
  return files
}

test("only an exact embedded acknowledged upload carries a cleanup capability to draft handoff", () => {
  const files = generated()
  const upload = files.get("crates/opencode-kit/src/client/upload.rs")!
  const transfer = files.get("features/composer-input/src/attachments/transfer.rs")!
  const mod = files.get("features/composer-input/src/attachments/mod.rs")!
  const before = (source: string, a: string, b: string) => {
    expect(source.indexOf(a)).toBeGreaterThan(-1)
    expect(source.indexOf(b)).toBeGreaterThan(source.indexOf(a))
  }
  expect(mod).toContain("Done(Attempt, Result<transfer::UploadedAttachment, Option<Failed>>)")
  expect(upload).toContain('let embedded = self.is_local() && std::env::var("OPENCODE_SERVER_URL").as_deref() == Ok(self.base.as_str());')
  expect(upload).toContain("if embedded && ownership.is_some() && size <= owned_upload::MAX_OWNED_BYTES")
  expect(upload).toContain("match owned_upload::reserve(&tmp, &id, &name)")
  expect(upload).toContain("None => (message_id(), None)")
  expect(upload).toContain('let req = self.dress(agent.post(self.endpoint_url(&path)), &[], timeout);')
  expect(upload).toContain('"/api/experimental/fs/write?location%5Bdirectory%5D={}&path={}"')
  before(upload, 'let written = v["data"]["path"].as_str()', "if written == target && let (Some(reservation), Some(slot), Some(fingerprint))")
  before(upload, "if written == target && let (Some(reservation), Some(slot), Some(fingerprint))", "*slot = reservation.confirm(&written, size, fingerprint)")
  expect(upload).toContain('PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))')
  expect(upload).toContain("custom_flags(0x20000 | 0x800)")
  expect(upload).toContain("read(true).write(true).create_new(true).mode(0o600)")
  expect(upload).toContain("let entry = create_entry(&access).ok()?;")
  expect(upload).toContain("same_entry(&self.access(), &self.file(), &self.entry, false)")
  expect(upload).toContain("metadata.ctime(), metadata.ctime_nsec()")
  expect(upload).toContain("fingerprint: reservation.as_ref().map(|_| owned_upload::Fingerprint::new())")
  expect(upload).toContain("fingerprint.push(&buf[..n]);")
  expect(upload).toContain("fingerprint.matches(&self.entry, size)")
  expect(upload).toContain("stamp(&self.entry).as_ref() != Some(&snapshot)")
  const cleanup = upload.slice(upload.indexOf("Some(Box::new(move || {"), upload.indexOf("if fs::remove_file(&access).is_ok()"))
  expect(cleanup).not.toContain("fingerprint")
  expect(cleanup).not.toContain(".read(")
  expect(upload).toContain("a.device == b.device && a.inode == b.inode")
  expect(upload).toContain("(directory || (a.links == 1 && b.links == 1))")
  expect(upload).toContain("fs::canonicalize(access).is_ok_and(|path| path == expected)")
  expect(upload).not.toContain("remove_dir_all")
  const send = transfer.slice(transfer.indexOf("async fn send_body"), transfer.indexOf("pub(super) async fn execute_upload"))
  before(send, "let result = server.upload_tagged_owned", "if !android_read_gate(stop, control, false) { return Err(UploadError::Aborted); }\n    result")
  expect(transfer).toContain("finish_upload(name, final_mime, copied, ownership)")
  const land = transfer.slice(transfer.indexOf("uploads::Effect::Resolve(attempt) =>"), transfer.indexOf("uploads::Effect::Reject(attempt, why) =>"))
  before(land, "if host.active_server() != run.server", "r.ownership.keep()")
  expect(land).toContain("r.ownership.keep();\n                        host.on_attachment_replaced")
  expect(land).toContain("r.ownership.keep();\n                    host.land_upload(&run.server, run.draft.as_deref(), r.attachment);")
})

test("acknowledged ownership cleans stale local copies but never ambiguous, altered, linked or handed-off files", async () => {
  const files = generated()
  const upload = files.get("crates/opencode-kit/src/client/upload.rs")!
  const transfer = files.get("features/composer-input/src/attachments/transfer.rs")!
  const moduleAt = upload.indexOf("mod owned_upload {")
  expect(moduleAt).toBeGreaterThan(-1)
  let module = upload.slice(moduleAt)
  if (process.platform === "win32") {
    // Exercise the real reservation/ack/cleanup logic using Windows handle identities and the
    // resolved path as an adapter for Android's /proc/self/fd. The production descriptor anchor
    // and no-follow flags are separately asserted above.
    module = module.replace("use std::os::fd::AsRawFd;", "use std::os::windows::io::AsRawHandle;")
      .replace("use std::os::unix::fs::{MetadataExt, OpenOptionsExt};", "use std::os::windows::fs::OpenOptionsExt;")
    const from = module.indexOf("    fn path_id(")
    const to = module.indexOf("    fn same_entry(", from)
    expect(from).toBeGreaterThan(-1)
    expect(to).toBeGreaterThan(from)
    const windows = [
      "    #[repr(C)] struct WinTime { low: u32, high: u32 }",
      "    #[repr(C)] struct WinInfo { attrs: u32, created: WinTime, access: WinTime, written: WinTime, volume: u32, size_high: u32, size_low: u32, links: u32, index_high: u32, index_low: u32 }",
      '    #[link(name = "kernel32")] unsafe extern "system" { fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut WinInfo) -> i32; }',
      "    fn handle_id(handle: &File, _: &Metadata) -> Option<Identity> {",
      "        let mut info = std::mem::MaybeUninit::<WinInfo>::uninit();",
      "        if unsafe { GetFileInformationByHandle(handle.as_raw_handle(), info.as_mut_ptr()) } == 0 { return None; }",
      "        let info = unsafe { info.assume_init() };",
      "        Some(Identity { device: u64::from(info.volume), inode: (u64::from(info.index_high) << 32) | u64::from(info.index_low), links: u64::from(info.links) })",
      "    }",
      "    fn path_id(path: &Path, meta: &Metadata) -> Option<Identity> { let file = open_entry(path).ok()?; handle_id(&file, meta) }",
      "    fn open_entry(path: &Path) -> std::io::Result<File> { OpenOptions::new().read(true).share_mode(7).custom_flags(0x02000000 | 0x00200000).open(path) }",
      "    fn create_entry(path: &Path) -> std::io::Result<File> { OpenOptions::new().read(true).write(true).create_new(true).share_mode(7).custom_flags(0x02000000 | 0x00200000).open(path) }",
      // Windows metadata exposes modified time, but no Unix ctime; the Android ctime guard is asserted above.
      "    fn change_stamp(_: &Metadata) -> (i64, i64) { (0, 0) }",
      "    fn anchor(_: &File, expected: &Path) -> PathBuf { expected.to_owned() }",
      "",
    ].join("\n")
    module = module.slice(0, from) + windows + module.slice(to)
  }
  const progressAt = upload.indexOf("struct Progress<'a>")
  const progressEnd = upload.indexOf('\n#[cfg(target_os = "android")]\n\nfn document_name', progressAt)
  expect(progressAt).toBeGreaterThan(-1)
  expect(progressEnd).toBeGreaterThan(progressAt)
  const progress = upload.slice(progressAt, progressEnd).replaceAll('#[cfg(target_os = "android")]', "")
  const ownershipAt = transfer.indexOf("#[derive(Default)]\nstruct UploadOwnership")
  const ownershipEnd = transfer.indexOf('#[cfg(target_os = "android")]\nstruct SizedDocument', ownershipAt)
  expect(ownershipAt).toBeGreaterThan(-1)
  expect(ownershipEnd).toBeGreaterThan(ownershipAt)
  const ownership = transfer.slice(ownershipAt, ownershipEnd)
  const finishAt = transfer.indexOf("fn finish_upload(")
  const finishEnd = transfer.indexOf("#[allow(clippy::too_many_arguments)]", finishAt)
  const finish = transfer.slice(finishAt, finishEnd)
  const errors = upload.slice(upload.indexOf("#[derive(Clone, Debug, PartialEq, Eq)]"), upload.indexOf("impl Server {"))
  const dir = mkdtempSync(join(scratch, "ocm-upload-ownership-"))
  try {
    const harness = join(dir, "owned.rs")
    const binary = join(dir, process.platform === "win32" ? "owned.exe" : "owned")
    await Bun.write(harness, [
      "use std::fs; use std::io::Read; use std::path::{Path, PathBuf};",
      module,
      progress,
      errors,
      "fn fingerprint(bytes: &[u8]) -> owned_upload::Fingerprint { let mut body=std::io::Cursor::new(bytes); let mut report=|_: u64| true; let mut reader=Progress { body: &mut body, sent: 0, report: &mut report, stopped: false, fingerprint: Some(owned_upload::Fingerprint::new()) }; let mut chunk=[0u8;1237]; while reader.read(&mut chunk).unwrap() != 0 {} assert_eq!(reader.sent,bytes.len() as u64); reader.fingerprint.unwrap() }",
      "struct PathAttachment { name: String, mime: String, path: String, mentions: Vec<()> }",
      "#[derive(Debug)] enum FailKind { Unauthorized(u16), Redirected(u16), Other }",
      "#[derive(Debug)] struct Failed { error: String, kind: FailKind }",
      ownership,
      finish,
      "fn reserve(home: &Path, id: &str) -> (owned_upload::Reservation, PathBuf) { let r = owned_upload::reserve(home.to_str().unwrap(),id,\"note.txt\").unwrap(); let p=home.join(\"uploads\").join(id).join(\"note.txt\"); assert_eq!(fs::metadata(&p).unwrap().len(),0); (r,p) }",
      "fn stage(home: &Path,id: &str) -> (owned_upload::Reservation,PathBuf) { let (r,p)=reserve(home,id); fs::write(&p,b\"bytes\").unwrap(); (r,p) }",
      "fn acknowledged(r: owned_upload::Reservation, p: &Path) -> UploadedAttachment { let s=p.to_str().unwrap().to_owned(); let token=r.confirm(&s,5,fingerprint(b\"bytes\")); assert!(token.is_some()); finish_upload(\"name\".into(),\"text/plain\".into(),Ok(s),UploadOwnership(token)).unwrap() }",
      "fn main() { let home=fs::canonicalize(std::env::args_os().nth(1).unwrap()).unwrap(); let other=home.join(\"outside.txt\"); fs::write(&other,b\"keep\").unwrap();",
      // The exact successful result may be stored in a draft/history and never has a delete capability again.
      "let (r,p)=stage(&home,\"success\"); let mut successful=acknowledged(r,&p); successful.ownership.keep(); drop(successful); assert_eq!(fs::read(&p).unwrap(),b\"bytes\"); assert!(owned_upload::reserve(home.to_str().unwrap(),\"success\",\"note.txt\").is_none()); drop(finish_upload(\"n\".into(),\"m\".into(),Ok(p.to_str().unwrap().into()),UploadOwnership::default())); assert!(p.is_file());",
      // Worker acknowledges, but stale completion or lost UI receiver drops the owned result.
      "let (r,p)=stage(&home,\"stale\"); drop(acknowledged(r,&p)); assert!(!p.exists()); assert!(!p.parent().unwrap().exists());",
      "let (r,p)=stage(&home,\"lost-ui\"); let (sender,receiver)=std::sync::mpsc::channel(); drop(receiver); sender.send(acknowledged(r,&p)).ok(); assert!(!p.exists());",
      // Cancellation after a confirmed ACK arms cleanup even if the worker's deadline wins.
      "let (r,p)=stage(&home,\"cancel-after-ack\"); let owner=r.confirm(p.to_str().unwrap(),5,fingerprint(b\"bytes\")); assert!(owner.is_some()); assert!(finish_upload(\"n\".into(),\"m\".into(),Err(UploadError::Aborted),UploadOwnership(owner)).is_err()); assert!(!p.exists());",
      // The exact same inode with different same-length bytes before ACK is unverified.
      "let (r,p)=stage(&home,\"edited-before-ack\"); fs::write(&p,b\"other\").unwrap(); assert!(r.confirm(p.to_str().unwrap(),5,fingerprint(b\"bytes\")).is_none()); assert_eq!(fs::read(&p).unwrap(),b\"other\");",
      // Real HTTP Progress chunks differ from bounded file verification chunks.
      "let (r,p)=reserve(&home,\"many-chunks\"); let bytes=(0..60_009).map(|i| (i%251) as u8).collect::<Vec<_>>(); fs::write(&p,&bytes).unwrap(); r.confirm(p.to_str().unwrap(),bytes.len() as u64,fingerprint(&bytes)).expect(\"same streamed bytes\")(); assert!(!p.exists());",
      "let (r,p)=reserve(&home,\"empty\"); r.confirm(p.to_str().unwrap(),0,fingerprint(b\"\")).expect(\"exact empty ACK\")(); assert!(!p.exists());",
      // An absent HTTP ACK is not a deletion authorization: late server commit is possible.
      "let (r,p)=reserve(&home,\"lost-http\"); drop(r); fs::write(&p,b\"late\").unwrap(); assert_eq!(fs::read(&p).unwrap(),b\"late\");",
      "let (r,p)=stage(&home,\"wrong-path\"); assert!(r.confirm(other.to_str().unwrap(),5,fingerprint(b\"bytes\")).is_none()); assert!(p.is_file());",
      "let (r,p)=stage(&home,\"wrong-length\"); assert!(r.confirm(p.to_str().unwrap(),7,fingerprint(b\"bytes\")).is_none()); assert!(p.is_file());",
      // The owned directory may contain other entries; cleanup is never recursive.
      "let (r,p)=stage(&home,\"sibling\"); let another=p.with_file_name(\"do-not-remove.txt\"); fs::write(&another,b\"keep\").unwrap(); drop(acknowledged(r,&p)); assert!(!p.exists()); assert_eq!(fs::read(&another).unwrap(),b\"keep\");",
      // A same-length replacement BEFORE the ACK is not the original reserved file.
      "let (r,p)=stage(&home,\"replaced-before-ack\"); let prior=p.with_file_name(\"prior.txt\"); fs::rename(&p,&prior).expect(\"replace before ACK\"); fs::write(&p,b\"other\").unwrap(); if let Some(cleanup)=r.confirm(p.to_str().unwrap(),5,fingerprint(b\"bytes\")) { cleanup(); } assert_eq!(fs::read(&p).unwrap(),b\"other\"); assert_eq!(fs::read(&prior).unwrap(),b\"bytes\");",
      // A hard link or replacement is not the acknowledged single-link artifact.
      "let (r,p)=stage(&home,\"linked\"); let alias=home.join(\"hardlink\"); fs::hard_link(&p,&alias).expect(\"create hardlink\"); assert!(r.confirm(p.to_str().unwrap(),5,fingerprint(b\"bytes\")).is_none()); assert!(p.is_file()); assert!(alias.is_file());",
      "let (r,p)=stage(&home,\"linked-late\"); let done=acknowledged(r,&p); let alias=home.join(\"hardlink-late\"); fs::hard_link(&p,&alias).expect(\"create hardlink\"); drop(done); assert!(p.is_file()); assert!(alias.is_file());",
      "let (r,p)=stage(&home,\"replaced\"); let done=acknowledged(r,&p); let prior=p.with_file_name(\"prior.txt\"); fs::rename(&p,&prior).expect(\"replace acknowledged file\"); fs::write(&p,b\"other\").unwrap(); drop(done); assert_eq!(fs::read(&p).unwrap(),b\"other\"); assert_eq!(fs::read(&prior).unwrap(),b\"bytes\");",
      "let (r,p)=stage(&home,\"edited\"); let done=acknowledged(r,&p); fs::write(&p,b\"different\").expect(\"edit acknowledged file\"); drop(done); assert_eq!(fs::read(&p).unwrap(),b\"different\");",
      "let (r,p)=stage(&home,\"renamed-dir\"); let done=acknowledged(r,&p); let old=p.parent().unwrap().to_owned(); let moved=old.with_file_name(\"kept-dir\"); match fs::rename(&old,&moved) { Ok(()) => { fs::create_dir(&old).unwrap(); fs::write(&p,b\"other\").unwrap(); drop(done); assert_eq!(fs::read(&p).unwrap(),b\"other\"); assert_eq!(fs::read(moved.join(\"note.txt\")).unwrap(),b\"bytes\"); }, Err(error) if cfg!(windows) && error.kind() == std::io::ErrorKind::PermissionDenied => { assert!(!moved.exists()); drop(done); assert!(!p.exists()); }, Err(error) => panic!(\"directory rename: {error}\") }",
      // Invalid components and shared URI-like paths cannot create ownership.
      "assert!(owned_upload::reserve(home.to_str().unwrap(),\"../escape\",\"note.txt\").is_none()); assert!(owned_upload::reserve(home.to_str().unwrap(),\"id\",\"../outside.txt\").is_none()); assert!(owned_upload::reserve(\"content://provider/document\",\"id\",\"note.txt\").is_none());",
      "assert_eq!(fs::read(other).unwrap(),b\"keep\"); }",
    ].join("\n"))
    run(["rustc", "+" + versions.rust, "--edition=2024", harness, "-o", binary])
    expect(run([binary, dir])).toBe("")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
