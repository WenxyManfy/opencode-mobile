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
  expect(bridge).toContain("fn current(&self) -> bool { still_embedded(self) }")
  expect(bridge).toContain("ticket.current_for_context(")
  expect(bridge).toContain('std::env::var("HOME").ok().as_deref()')
  expect(bridge).toContain('std::env::var("OPENCODE_SERVER_URL").ok().as_deref()')
  expect(bridge.indexOf("if !accepted { return; }")).toBeLessThan(bridge.indexOf("register(prepared, ticket)"))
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
      `#[path = r#"${join(root, "android/phone/project_export_handoff.rs")}"#] mod handoff;\n`)
    const exe = join(dir, process.platform === "win32" ? "lease.exe" : "lease")
    run(["rustc", `+${versions.rust}`, "--edition=2024", "--test", "lease.rs", "-o", exe], dir)
    expect(run([exe, "--test-threads=1"], dir)).toContain("2 passed; 0 failed")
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
