import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { root } from "../scripts/native"

const manifest = readFileSync(join(root, "android/AndroidManifest.xml"), "utf8")
const kotlin = readFileSync(join(root, "android/kotlin/MainActivity.kt"), "utf8")
const rust = readFileSync(join(root, "android/desktop.rs"), "utf8")

test("Android advertises only plain-text SEND on the existing launcher", () => {
  const launcher = manifest.match(/<activity android:name="\.MainActivity"[^]*?<\/activity>/)?.[0]
  expect(launcher).toBeDefined()
  expect(launcher).toContain('android:exported="true"')
  const share = launcher!.match(/<intent-filter>\s*<action android:name="android.intent.action.SEND"[^]*?<\/intent-filter>/)?.[0]
  expect(share).toContain('<category android:name="android.intent.category.DEFAULT" />')
  expect(share).toContain('<data android:mimeType="text/plain" />')
  expect(manifest).not.toContain("android.intent.action.SEND_MULTIPLE")
  expect(manifest).toMatch(/<activity android:name="\.DesktopActivity" android:exported="false"/)
})

test("launcher rebuilds only a bounded text intent and does not forward external metadata", () => {
  const bridge = kotlin.slice(kotlin.indexOf("private object ShareDraft"), kotlin.indexOf("class MainActivity"))
  expect(bridge).toContain("intent.action == Intent.ACTION_SEND")
  expect(bridge).toContain("Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY")
  expect(bridge).toContain('source.type != "text/plain"')
  expect(bridge).toContain("source.getCharSequenceExtra(Intent.EXTRA_TEXT)")
  expect(bridge).toContain("raw.length !in 1..MAX_BYTES")
  expect(bridge).toContain("text.toByteArray(Charsets.UTF_8).size > MAX_BYTES")
  expect(bridge).toContain("text.count { it == '\\n' } >= MAX_LINES")
  expect(bridge).toContain("text.contains('\\u0000')")
  const rebuilt = bridge.match(/return Intent\(context, destination\).apply \{([^]*?)\}/)?.[1]?.trim()
  expect(rebuilt).toBe('action = Intent.ACTION_SEND\n            type = "text/plain"\n            putExtra(Intent.EXTRA_TEXT, text)')
  expect(bridge).not.toContain("getParcelableExtra")
  expect(bridge).not.toContain("contentResolver")

  // Both lifecycle paths sanitize/consume; restored and Recents launches cannot
  // duplicate a share, notification extras never become a share payload.
  expect(kotlin).toContain("if (savedInstanceState == null) ShareDraft.target(this, intent, DesktopActivity::class.java)")
  expect(kotlin).toContain("if (savedInstanceState == null) ShareDraft.target(this, intent, MainActivity::class.java)")
  expect(kotlin).toContain("if (savedInstanceState != null && intent?.action == Intent.ACTION_SEND)")
  expect(kotlin).toContain("override fun dispatchShareIntent(intent: Intent?): Boolean")
  expect(kotlin).toContain("super.dispatchShareIntent(sanitized)")
  expect(kotlin).toContain("setIntent(Intent(this, DesktopActivity::class.java))")
})

test("both layers enforce matching UTF-8/line boundaries on synthetic text fixtures", () => {
  const byteLimit = Number(kotlin.match(/private const val MAX_BYTES = (\d+) \* 1024/)?.[1]) * 1024
  const lines = Number(kotlin.match(/private const val MAX_LINES = (\d+)/)?.[1])
  expect(rust).toContain(`const SHARE_MAX_BYTES: usize = ${byteLimit / 1024} * 1024;`)
  expect(rust).toContain(`const SHARE_MAX_LINES: usize = ${lines};`)
  expect(rust).toContain("text.len() > SHARE_MAX_BYTES")
  expect(rust).toContain("text.bytes().filter(|&b| b == b'\\n').count() >= SHARE_MAX_LINES")
  expect(rust).toContain("text.contains('\\0')")
  expect(rust).toContain('content.mime.as_deref() != Some("text/plain")')
  expect(rust).toContain("!content.files.is_empty()")
  expect(rust).toContain("content.html.is_some() || content.subject.is_some()")
  // Source-contract test, not a platform invocation. Native SharedContent fixture
  // tests beside shared_text exercise the actual Rust validator when built for Android.
  const allowed = (text: string) => text.trim() !== "" && !text.includes("\0")
    && new TextEncoder().encode(text).length <= byteLimit
    && [...text].filter((c) => c === "\n").length < lines
  expect(allowed("  !example\nПривет  ")).toBe(true)
  expect(allowed("")).toBe(false)
  expect(allowed("   ")).toBe(false)
  expect(allowed("bad\0text")).toBe(false)
  expect(allowed("x".repeat(byteLimit))).toBe(true)
  expect(allowed("x".repeat(byteLimit + 1))).toBe(false)
  expect(allowed("й".repeat(byteLimit / 2 + 1))).toBe(false)
  expect(allowed("\na".repeat(lines - 1))).toBe(true)
  expect(allowed("\na".repeat(lines))).toBe(false)
})

test("shares wait for restoration, select only embedded Workspace, and fill an empty draft without sending", () => {
  const poll = rust.slice(rust.indexOf("fn poll_share"), rust.indexOf("fn start()"))
  expect(rust).toContain("const SHARE_CAPACITY: usize = 4")
  expect(rust).toContain("pending.push_back(PendingShare")
  expect(poll).toContain("queue.retain(|share| share.deadline > clock)")
  expect(poll).toContain("!s.kernel.slots.get(&crate::restore::RESTORE).hydrated()")
  expect(poll).toContain("server.android_embedded()")
  expect(poll).toContain('home.join("projects/Workspace")')
  expect(poll).toContain("path.canonicalize().ok().as_ref() == Some(path)")
  expect(poll).toContain("crate::servers::runtime::active(s) == &local")
  expect(poll).toContain("pop_front()")
  expect(poll).toContain("let id = crate::shell::tabs::draft_id()")
  expect(poll).toContain("Tab::draft(id.clone(), directory.clone()).on(local.clone())")
  expect(poll).toContain("s.select_tab(&id, tx)")
  expect(poll).not.toContain("s.new_draft_tab(")
  expect(poll).not.toContain("s.apply_default_destination(")
  expect(poll).toContain("tab.server == local && tab.directory == directory")
  expect(poll).toContain("s.draft_dir() == directory.as_str()")
  expect(poll).toContain("!s.draft_creates() && !s.draft_has_content(&id)")
  expect(poll).toContain("valid_draft && s.composer.text.is_empty()")
  expect(poll).toContain("*s.composer = rune::TextEdit::new(share.text)")
  expect(poll).toContain("s.composer.focused = false")
  expect(poll).not.toMatch(/\bsubmit\(|\bsend_prompt\(|\bexecute\(|\bupload\(/)
  expect(rust).toContain("poll: Some(poll_android)")
  expect(rust).toContain(".on_share(receive_share)")
})
