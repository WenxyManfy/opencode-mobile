import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { documents } from "../scripts/documents"
import { phoneLayout } from "../scripts/phone-layout"
import { mobileLocale } from "../scripts/mobile-locale"
import { touchFixes } from "../scripts/touch-fixes"
import { projectExportDocuments, projectExportLayout } from "../scripts/project-export-ui"
import { projectZipMarker, wireProjectZipOpen } from "../scripts/project-export-saf"
import { wirePreviewOpen } from "../scripts/web-preview"
import { compiler, platform, run, scratch } from "../scripts/tools"
import { root } from "../scripts/native"
import versions from "../versions.json"

const base = join(root, "upstream/opencode/packages/desktop")
const model = "features/projects/src/remote_picker/mod.rs"
const view = "features/projects/src/remote_picker/view.rs"
const host = "features/projects/src/host.rs"
const app = "apps/desktop/src/workspace/projects.rs"
const read = (file: string) => readFileSync(join(root, file), "utf8")
const actual = (path: string) => readFileSync(join(base, path), "utf8")

test("project ZIP wraps the exact existing local picker without replacing import/narrow behavior", () => {
  const generated = new Map<string, string>()
  const capture = (path: string, change: (source: string) => string) => {
    if ([model, view, host, app].includes(path)) generated.set(path, change(actual(path)))
  }
  documents(projectExportDocuments(capture))
  phoneLayout(mobileLocale(touchFixes(projectExportLayout(capture))))
  const m = generated.get(model)!
  const v = generated.get(view)!
  expect(m).toContain("pub fn begin_zip")
  expect(m).toContain("self.zip = Archive::Importing(token.clone())")
  expect(m).toContain("!self.local_zip() || self.importing_zip() || self.project_export.busy()")
  expect(m.match(/project_export: project_export_state::ZipExportState::default\(\),/g)).toHaveLength(2)
  expect(m).toContain("open.server != host.active_server()")
  expect(m).toContain("!conn.android_embedded() || !live.android_embedded() || conn.base != live.base")
  expect(m).toContain("let tree = open.tree.result()?")
  expect(m).toContain("if selected != tree { return None; }")
  expect(m).toContain('std::env::var("OPENCODE_SERVER_URL").ok()?')
  expect(m).toContain("self.project_export.invalidate();")
  expect(m).toContain("o.project_export.invalidate();")
  expect(m).toContain("o.project_export.invalidate_if_target(target.as_ref())")
  expect(m).toContain("o.project_export.reconcile_released()")
  expect(m).toContain("host.reap_project_zip();")
  expect(generated.get(app)).toContain("crate::android::export::reap_unclaimed()")
  expect(m).toContain("let needs = host.remote_picker().open()")
  expect(m).toContain("o.project_export.needs_reconcile(target.as_ref())")
  expect(m).toContain("if needs && let Some(o) = host.remote_picker_mut().open_mut()")
  // The native split branch is not the remote picker poll. The actual existing
  // projects.home schedule bitwise-ORs home::poll, which calls Open.poll_fn.
  // Both generated constructors bind that pointer to our amended poll.
  expect(generated.get(app)).toContain('.schedule(crate::tick::stage::INGEST_SERVERS, "projects.home", |s, _, tx| {')
  expect(generated.get(app)).toContain("split::poll_projects(s, tx) | home::poll(s, tx)")
  expect(generated.get(app)).toContain("clean_dir, cmp_projects_at, home,")
  expect(actual("features/projects/src/lib.rs")).toContain("pub mod home;")
  expect(actual("features/projects/src/home.rs")).toContain("pub use polling::{list_view, poll, retry};")
  const actualPoll = actual("features/projects/src/home/polling.rs")
  expect(actualPoll).toContain("let picker_poll = host.remote_picker().open().map(|o| o.poll_fn);")
  expect(actualPoll).toContain("let closed = picker_poll.is_some_and(|poll_fn| poll_fn(host, tx));")
  expect(m.match(/poll_fn: poll,/g)).toHaveLength(2)
  expect(m).toContain("if released || moved { tx.instant(); }")
  expect(m).toContain("self.project_export.settle_preview(ticket)")
  expect(v).toContain("PickerAction::ImportZip => s.import_project_zip(tx)")
  expect(v).toContain("PickerAction::ExportProjectZip => s.export_project_zip(tx)")
  expect(v).toContain("o.importing_zip() || o.project_export_busy()")
  expect(v).toContain("Prepare project ZIP")
  expect(v).toContain("directory-picker-selection-scroll") // existing compact footer preserved
  expect(generated.get(host)).toContain("fn import_project_zip")
  expect(generated.get(host)).toContain("fn export_project_zip")
  expect(generated.get(app)).toContain("crate::android::import_zip(self, tx)")
  expect(generated.get(app)).toContain("crate::android::export::pick(self, tx)")
  expect(generated.get(app)).toContain("r.take(LIMIT + 1).read_to_end(&mut bytes)")
  const bridge = read("android/phone/export.rs")
  expect(bridge).toContain("fn current(&self) -> bool { still_embedded(&self.ticket) }")
  expect(bridge).toContain("let (result, retired) = {")
  expect(bridge).toContain("(result, handoff.drain_retired())")
  expect(bridge).toContain("};\n    for PreviewLease { ticket, notice } in retired { notice(ticket); }")
  expect(bridge).toContain("open.settle_project_export(ticket)")
  expect(bridge).toContain("if !ProjectsHost::remote_picker(s).open()\n        .is_some_and(|open| open.can_settle_project_export(ticket)) { return; }")
  expect(bridge).toContain("if !ProjectsHost::remote_picker(s).open()\n        .is_some_and(|open| open.has_project_export_ticket(&ticket)) { return; }")
  expect(bridge).toContain("deliver(Box::new(move |s: &mut App, tx: &mut Tx| settle_preview(s, &released, tx)))")
  expect(bridge).toContain("ticket.current_for_context(")
  expect(bridge).toContain('std::env::var("HOME").ok().as_deref()')
  expect(bridge).toContain('std::env::var("OPENCODE_SERVER_URL").ok().as_deref()')
  expect(bridge.indexOf("if !accepted { return; }")).toBeLessThan(bridge.indexOf("register(prepared, ticket, notice)"))
  expect(bridge).toContain("tx.open_url_redacted_then::<App>")
  expect(bridge).toContain(projectZipMarker)
  expect(bridge).not.toContain("pick_save_file")
  expect(() => documents(projectExportDocuments((path, change) => {
    if (path === model) change(actual(path).replace("fn sync_input(&mut self, dir: &str) {", "fn drift(&mut self, dir: &str) {"))
  }))).toThrow("Review Android project ZIP adapter")
})

test("private ZIP marker composes with existing preview and leaves generic Rune SAF untouched", () => {
  const original = read("upstream/rune/crates/rune/android/src/main/java/dev/rune/RuneView.kt").replaceAll("\r\n", "\n")
  const wired = wireProjectZipOpen(wirePreviewOpen(original))
  const genericSaf = (source: string) => source.slice(source.indexOf("fun startDocumentPick("), source.indexOf("fun startPhotoPick("))
  expect(genericSaf(wired)).toBe(genericSaf(original))
  expect(wired).toContain("dev.ocmobile.app.preview.WebPreviewActivity::class.java")
  expect(wired).toContain("dev.ocmobile.app.preview.ProjectZipExportActivity::class.java")
  expect(wired).toContain('Regex("[0-9a-f]{32}").matches(token)')
  expect(wired).toContain('putExtra("dev.ocmobile.project_zip_token", token)')
  expect(wired).toContain(projectZipMarker)
  expect(() => wireProjectZipOpen(wired)).toThrow("Review RuneView.openUrl")
  expect(() => wireProjectZipOpen(original.replace("fun openUrl(url: String): String? {", "fun missing() {")))
    .toThrow("Review RuneView.openUrl")
  const activity = read("android/kotlin/ProjectZipExportActivity.kt")
  expect(activity).toContain("ACTION_OPEN_DOCUMENT_TREE")
  expect(activity).not.toContain("ACTION_CREATE_DOCUMENT")
  expect(activity).toContain("Intent.EXTRA_LOCAL_ONLY, true")
  expect(activity).toContain("savedInstanceState != null")
  expect(activity).toContain("if (packet == null || !live())")
  expect(activity).toContain("consent.isChecked")
  expect(activity).toContain("phase != Phase.CHOOSING")
  expect(activity).toContain("!localTree(uri)")
  expect(activity).toContain("val parent = checkedParent(uri)")
  expect(activity.match(/DocumentsContract\.createDocument\(/g)).toHaveLength(1)
  expect(activity).toContain("publicPath(relativeParent) != parent.path || !live()")
  expect(activity).toContain("DocumentsContract.isChildDocument(contentResolver, parent.uri, child)")
  expect(activity).toContain("ProjectZipIO.childRelative(parent.id, id, displayName)")
  expect(activity).toContain("link.canonicalPath != expectedPath")
  expect(activity).toContain("Public storage overlaps app-private storage")
  expect(activity).toContain("resolved.path != lexical.path")
  expect(activity).toContain('val pfd = open("rw")')
  expect(activity).not.toContain('open("wt")')
  expect(activity).toContain("stream.flush(); stream.fd.sync()")
  expect(activity).toContain("stream.close()")
  expect(activity).not.toContain("takePersistableUriPermission")
  expect(activity).not.toContain("deleteDocument(")
  expect(activity).toContain("window.setDecorFitsSystemWindows(false)")
  expect(activity).toContain("WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()")
  expect(activity).toContain("scroll.requestApplyInsets()")
  expect(activity).toContain('close = button(words("Закрыть", "Close")) { leavePreview() }')
  expect(activity).toContain("override fun onBackPressed() { leavePreview() }")
  const leave = activity.slice(activity.indexOf("private fun leavePreview()"), activity.indexOf("override fun onDestroy()"))
  expect(leave).toContain("if (phase == Phase.WRITING || working.get())")
  expect(leave.indexOf("alive.set(false)")).toBeLessThan(leave.indexOf("release()"))
  expect(leave.indexOf("release()")).toBeLessThan(leave.indexOf("finish()"))
  expect(activity).toContain("if (!working.get()) release()")
  const xml = read("android/AndroidManifest.xml")
  const zip = xml.match(/<activity\b[^>]*android:name="\.ProjectZipExportActivity"[^>]*\/>/)?.[0]
  const web = xml.match(/<activity\b[^>]*android:name="\.WebPreviewActivity"[^>]*\/>/)?.[0]
  expect(zip).toContain('android:hardwareAccelerated="false"')
  expect(zip).toContain('android:exported="false"')
  expect(web).not.toContain('android:hardwareAccelerated="false"')
})

async function isolated<T>(task: (dir: string) => Promise<T>): Promise<T> {
  const temp = realpathSync(scratch)
  for (let parent = temp; ; parent = dirname(parent)) {
    if (existsSync(join(parent, ".git"))) throw Error("Use scratch outside checkouts")
    if (dirname(parent) === parent) break
  }
  const dir = mkdtempSync(join(temp, "ocm-project-export-ui-"))
  try {
    expect(realpathSync(dir)).toBe(dir)
    expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    return await task(dir)
  } finally {
    if (realpathSync(dir) !== dir || dirname(dir) !== temp || lstatSync(dir).isSymbolicLink())
      throw Error("Unexpected ZIP UI fixture scratch identity")
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

test("actual Rust generation lease and packet handoff reject stale/duplicate/context-loss claims", async () => {
  await isolated(async (dir) => {
    // Use the exact source modules without compiling Desktop, linking Android
    // or running anything against user projects.
    await Bun.write(join(dir, "lease.rs"),
      `#[path = r#"${join(root, "android/phone/project_export_state.rs")}"#] mod state;\n` +
      `#[path = r#"${join(root, "android/phone/project_export_handoff.rs")}"#] mod handoff;\n` + `
use std::time::Instant;
use state::{ZipExportState, ZipTarget, ZipTicket};
use handoff::{Handoff, HandoffLease, Packet};
impl HandoffLease for ZipTicket {
    fn current(&self) -> bool { self.is_current() }
    fn finish(&self) { ZipTicket::finish(self); }
}
fn packet() -> Packet { Packet::new(b"{}".to_vec(), b"PK fixture".to_vec()).unwrap() }

#[test]
fn same_target_release_reconciles_exact_tracked_view_and_ignores_late_callback() {
    let home = std::env::current_dir().unwrap().join("fixture-home");
    let folder = home.join("projects/demo");
    let base = "http://127.0.0.1:8123";
    let target = ZipTarget::from_embedded(base, base, home.to_str().unwrap(), folder.to_str().unwrap(), true).unwrap();
    let mut picker = ZipExportState::default();
    let mut handoff = Handoff::new();
    let now = Instant::now();
    let token = "a".repeat(32);
    let ticket = picker.begin(target.clone()).unwrap();
    assert!(picker.complete(&ticket, Some(&target), None));
    // Simulate the retained view: no rerender occurs from an atomic alone.
    let mut rendered_disabled = picker.busy();
    assert!(rendered_disabled);
    assert!(!picker.needs_reconcile(Some(&target))); // active same-target poll stays read-only
    assert!(!picker.can_settle_preview(&ticket));
    assert!(handoff.publish(token.clone(), packet(), ticket.clone(), now));
    assert!(handoff.take(&token, now).is_some());
    assert!(handoff.release(&token));
    assert!(!picker.busy()); // APK19 baseline already did this
    assert!(!picker.invalidate_if_target(Some(&target))); // APK19 same-target poll never redrew
    assert!(rendered_disabled);
    assert!(picker.needs_reconcile(Some(&target)));
    assert!(picker.can_settle_preview(&ticket));
    // App drains the retired lease after dropping HANDOFF lock; queued tracked
    // mutation causes this exact originating picker to rerender.
    let retired = handoff.drain_retired();
    assert_eq!(retired.len(), 1);
    if picker.settle_preview(&retired[0]) { rendered_disabled = picker.busy(); }
    assert!(!rendered_disabled);
    assert!(!picker.can_settle_preview(&retired[0])); // no tracked mutable borrow
    assert!(!picker.needs_reconcile(Some(&target)));
    assert!(!picker.settle_preview(&retired[0]));
    assert!(!handoff.release(&token));
    assert!(handoff.drain_retired().is_empty());
    drop(retired);

    // Activity close or parent picker recreation before its queued callback:
    // neither unrelated nor stale tickets clear a new live preview.
    let old = picker.begin(target.clone()).unwrap();
    assert!(picker.complete(&old, Some(&target), None));
    let token2 = "b".repeat(32);
    assert!(handoff.publish(token2.clone(), packet(), old.clone(), now));
    assert!(handoff.take(&token2, now).is_some());
    drop(picker);
    let mut reopened = ZipExportState::default();
    assert!(reopened.begin(target.clone()).is_none()); // old Activity owns lease
    assert!(handoff.release(&token2));
    let delayed = handoff.drain_retired();
    assert_eq!(delayed.len(), 1);
    let new = reopened.begin(target.clone()).unwrap();
    assert!(reopened.complete(&new, Some(&target), None));
    assert!(!reopened.can_settle_preview(&delayed[0])); // stale callback read-only
    assert!(!reopened.settle_preview(&delayed[0]));
    assert!(!reopened.can_settle_preview(&new));
    assert!(!reopened.needs_reconcile(Some(&target)));
    assert!(!reopened.settle_preview(&new)); // running preview never clears
    assert!(reopened.busy());
    assert!(new.is_current());
    new.finish(); // simulate a lost wake; poll fallback must settle this once
    assert!(reopened.needs_reconcile(Some(&target)));
    assert!(reopened.reconcile_released());
    assert!(!reopened.busy());
    assert!(!reopened.reconcile_released());
    assert!(!reopened.needs_reconcile(Some(&target)));
    assert!(!reopened.settle_preview(&new));

    // Launcher returned but Activity never claimed: existing poll can reap the
    // unclaimed deadline without starting a timer or touching a claimed writer.
    let unclaimed = reopened.begin(target.clone()).unwrap();
    assert!(reopened.complete(&unclaimed, Some(&target), None));
    let token3 = "c".repeat(32);
    assert!(handoff.publish(token3.clone(), packet(), unclaimed, now));
    handoff.reap(now + std::time::Duration::from_secs(59));
    assert!(reopened.busy());
    assert!(handoff.drain_retired().is_empty());
    handoff.reap(now + std::time::Duration::from_secs(60));
    let expired = handoff.drain_retired();
    assert_eq!(expired.len(), 1);
    // Same poll can reconcile immediately; delayed exact notice is idempotent.
    assert!(reopened.reconcile_released());
    assert!(!reopened.busy());
    assert!(!reopened.settle_preview(&expired[0]));
    assert!(!reopened.reconcile_released());
}
`)
    const exe = join(dir, process.platform === "win32" ? "lease.exe" : "lease")
    run(["rustc", `+${versions.rust}`, "--edition=2024", "--test", "lease.rs", "-o", exe], dir)
    expect(run([exe, "--test-threads=1"], dir)).toContain("3 passed; 0 failed")
  })
}, 30000)

test("actual Kotlin local ZIP I/O: zero-read, nontruncate, checked sync/close, exact EOF, cancel", async () => {
  await isolated(async (dir) => {
    const stdlib = join(compiler, "kotlin-stdlib.jar")
    const jar = join(dir, "probe.jar")
    const source = `
package dev.ocmobile.app.preview
import java.io.IOException
private class Fake : ProjectZipIO.Destination {
    var bytes = ByteArray(0)
    var inode = 5L
    var links = 1L
    var regular = true
    var readOpens = 0
    var writesOpened = 0
    var writes = 0
    var fail = ""
    var mutation = ""
    val events = mutableListOf<String>()
    private fun stamp() = ProjectZipIO.Stamp(1, inode, bytes.size.toLong(), links, regular)
    override fun openRead(): ProjectZipIO.ReadHandle {
        val n = ++readOpens
        events.add("read$n-open")
        if (fail == "read-open") throw IOException("probe")
        return object : ProjectZipIO.ReadHandle {
            var offset = 0
            override fun stamp() = this@Fake.stamp()
            override fun read(buffer: ByteArray, offset: Int, count: Int): Int {
                if (this.offset >= bytes.size) {
                    if (n == 2 && fail == "extra") return 1
                    return -1
                }
                val length = minOf(count, 2, bytes.size - this.offset)
                bytes.copyInto(buffer, offset, this.offset, this.offset + length)
                if (n == 2 && fail == "corrupt") buffer[offset] = 0
                this.offset += length
                return length
            }
            override fun close() {
                events.add("read$n-close")
                if ((n == 1 && fail == "read-close") || (n == 2 && fail == "verify-close")) throw IOException("probe")
            }
        }
    }
    override fun openRwNoTruncate(): ProjectZipIO.WriteHandle {
        writesOpened++
        events.add("rw-open")
        if (mutation == "inode") inode++
        if (mutation == "nonempty") bytes = byteArrayOf(99)
        return object : ProjectZipIO.WriteHandle {
            override fun stamp() = this@Fake.stamp()
            override fun write(buffer: ByteArray, offset: Int, count: Int) {
                writes++
                events.add("write")
                if (fail == "write") {
                    bytes = buffer.copyOfRange(offset, offset + 1)
                    throw IOException("probe")
                }
                bytes = buffer.copyOfRange(offset, offset + count)
            }
            override fun flushAndSync() {
                events.add("sync")
                if (fail == "sync") throw IOException("probe")
            }
            override fun close() {
                events.add("write-close")
                if (fail == "write-close") throw IOException("probe")
            }
        }
    }
}
private fun attempt(fake: Fake, live: () -> Boolean = { true }) =
    ProjectZipIO.save(byteArrayOf(1,2,3,4,50,51,52,53), 4, 4, fake, live)
fun main() {
    val ok = Fake()
    check(attempt(ok) == ProjectZipIO.Outcome.VERIFIED)
    check(ok.bytes.contentEquals(byteArrayOf(50,51,52,53)))
    check(ok.events == listOf("read1-open","read1-close","rw-open","write","sync","write-close","read2-open","read2-close"))
    val existing = Fake().apply { bytes=byteArrayOf(70) }
    check(attempt(existing) == ProjectZipIO.Outcome.NOT_WRITTEN && existing.writesOpened == 0 && existing.bytes.contentEquals(byteArrayOf(70)))
    for (failure in listOf("read-open", "read-close")) {
        val f = Fake().apply { fail=failure }
        check(attempt(f) == ProjectZipIO.Outcome.NOT_WRITTEN && f.writesOpened == 0)
    }
    for (mut in listOf("inode", "nonempty")) {
        val f = Fake().apply { mutation=mut }
        check(attempt(f) == ProjectZipIO.Outcome.NOT_WRITTEN && f.writes == 0 && f.events.contains("write-close"))
    }
    val link = Fake().apply { links=2 }
    val pipe = Fake().apply { regular=false }
    check(attempt(link) == ProjectZipIO.Outcome.NOT_WRITTEN && link.writesOpened==0)
    check(attempt(pipe) == ProjectZipIO.Outcome.NOT_WRITTEN && pipe.writesOpened==0)
    var checks=0
    val cancelled = Fake()
    check(attempt(cancelled) { ++checks < 3 } == ProjectZipIO.Outcome.STALE && cancelled.writes==0)
    for (failure in listOf("write","sync","write-close","corrupt","extra","verify-close")) {
        val f = Fake().apply { fail=failure }
        check(attempt(f) == ProjectZipIO.Outcome.UNVERIFIED) { failure }
        check(f.writes == 1)
    }
    val oversized = Fake()
    check(ProjectZipIO.save(byteArrayOf(1),0,ProjectZipIO.MAX_ARCHIVE+1,oversized) { true } == ProjectZipIO.Outcome.NOT_WRITTEN)
    check(oversized.readOpens==0 && oversized.writesOpened==0)
    check(ProjectZipIO.localAuthority("content",ProjectZipIO.AUTHORITY,true,ProjectZipIO.PROVIDER_PACKAGE))
    for (bad in listOf("dev.ocmobile.projects","com.android.providers.downloads.documents", "cloud.drive", "10@com.android.externalstorage.documents"))
        check(!ProjectZipIO.localAuthority("content",bad,true,ProjectZipIO.PROVIDER_PACKAGE))
    check(!ProjectZipIO.localAuthority("content",ProjectZipIO.AUTHORITY,false,ProjectZipIO.PROVIDER_PACKAGE))
    check(!ProjectZipIO.localAuthority("content",ProjectZipIO.AUTHORITY,true,"fake.provider"))
    check(ProjectZipIO.publicRelative("primary:Documents/demo")=="Documents/demo")
    check(ProjectZipIO.publicRelative("primary:Download/subfolder")=="Download/subfolder")
    for (bad in listOf("primary:Android/data", "primary:Documents/../Android/data", "raw:/data/user/0", "ABCD-1234:Documents",
        "home:Documents", "primary:/Documents", "primary:Documents/.private", "primary:Documents/bad\u202Ename"))
        check(ProjectZipIO.publicRelative(bad)==null)
    check(ProjectZipIO.childRelative("primary:Documents/demo","primary:Documents/demo/new (1).zip","new (1).zip")=="Documents/demo/new (1).zip")
    for (bad in listOf("primary:Documents/demo","primary:Documents/other/file.zip","primary:Documents/demo/nested/file.zip","primary:Android/data/file.zip"))
        check(ProjectZipIO.childRelative("primary:Documents/demo",bad,"file.zip")==null)
    check(ProjectZipIO.childRelative("primary:Documents/demo","primary:Documents/demo/different.zip","file.zip")==null)
    check(!ProjectZipIO.zipName(".hidden.zip") && !ProjectZipIO.zipName("file.txt"))
    check(ProjectZipIO.pageCount(100)==3)
    val frame=byteArrayOf(2,0,0,0,123,125,0x50,0x4b,0x03,0x04)
    check(ProjectZipIO.bounds(frame)?.archiveStart == 6)
    check(ProjectZipIO.bounds(frame.copyOf(8))==null)
    println("checked ZIP save guards passed")
}
`
    await Bun.write(join(dir, "Probe.kt"), source)
    const kotlinCli = ["java", "-Xmx700m", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
      "-no-stdlib", "-no-reflect", "-jvm-target", "17"]
    run([...kotlinCli, "-classpath", stdlib, join(root, "android/kotlin/ProjectZipExportIO.kt"),
      join(dir, "Probe.kt"), "-d", jar], dir)
    expect(run(["java", "-cp", [jar, stdlib].join(delimiter), "dev.ocmobile.app.preview.ProbeKt"], dir))
      .toBe("checked ZIP save guards passed")
    // Narrow Kotlin/JVM compile of the real Activity against the installed
    // Android API jar only, no Android build, DEX, installation or execution.
    run([...kotlinCli, "-classpath", [platform, stdlib].join(delimiter),
      join(root, "android/kotlin/ProjectZipExportIO.kt"),
      join(root, "android/kotlin/ProjectZipExportActivity.kt"), "-d", join(dir, "activity.jar")], dir)
    expect(existsSync(join(dir, "activity.jar"))).toBe(true)
  })
}, 60000)
