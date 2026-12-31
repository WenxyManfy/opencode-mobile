import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { root } from "../scripts/native"
import { compiler, kotlin, platform, run, scratch } from "../scripts/tools"
import { phoneLayout } from "../scripts/phone-layout"
import { openPreview, wirePreviewOpen } from "../scripts/web-preview"
import { projectZipMarker, wireProjectZipOpen } from "../scripts/project-export-saf"
import {
  checkPrivateActivity, checkPublicReaderGraph, checkPublicReaderManifest, publicReaderLibrary,
  publicReaderMetadata, publicReaderNotice, publicReaderNotices, publicReaderOpen, wirePublicReaderOpen,
} from "../scripts/public-reader"

const read = (file: string) => readFileSync(join(root, file), "utf8")

test("public reader remains a standalone offline locked transport, with fail-closed features and notices", () => {
  const graph = publicReaderMetadata()
  expect(graph.workspace_members).toHaveLength(1)
  expect(graph.packages.filter((p) => p.name === "ureq").map((p) => p.version)).toEqual(["3.5.0"])
  const id = graph.packages.find((p) => p.name === "ureq")!.id
  for (const extra of ["gzip", "brotli", "cookies", "native-tls"]) {
    const changed = structuredClone(graph)
    changed.resolve!.nodes.find((n) => n.id === id)!.features.push(extra)
    expect(() => checkPublicReaderGraph(changed)).toThrow("Unsafe reader transport feature unification")
  }
  expect(() => checkPublicReaderGraph({ ...graph, workspace_root: root })).toThrow()
  const wrongVersion = structuredClone(graph)
  wrongVersion.packages.find((p) => p.id === id)!.version = "3.6.0"
  expect(() => checkPublicReaderGraph(wrongVersion)).toThrow()
  const notice = publicReaderNotices(graph)
  for (const name of ["ureq 3.5.0", "rustls 0.23.46", "webpki-roots 1.0.11", "ring 0.17.14", "browser-policy 0.0.1"])
    expect(notice).toContain("=== " + name)
  expect(notice).toContain("Apache License")
  expect(notice).toContain("MIT License")
  expect(Buffer.byteLength(notice)).toBeLessThan(2 * 1024 * 1024)
  const build = read("scripts/public-reader.ts")
  expect(build).toContain('"--locked", "--offline", "--release"')
  expect(build).toContain('CARGO_NET_OFFLINE: "true"')
  expect(build).toContain('"target/public-reader-android"')
  expect(build).not.toContain('"install"')
})

test("fixed reader marker and narrow menu remain separate from HTML preview and ZIP token routes", () => {
  const original = readFileSync(join(kotlin, "dev/rune/RuneView.kt"), "utf8")
  const preview = wirePreviewOpen(original)
  const reader = wirePublicReaderOpen(preview)
  const anchor = "fun openUrl(url: String): String? {"
  const start = preview.indexOf(anchor) + anchor.length
  const end = reader.length - (preview.length - start)
  const added = reader.slice(start, end)
  expect(reader.slice(0, start) + reader.slice(end)).toBe(preview)
  expect(added).toContain('if (url == "' + publicReaderOpen + '")')
  expect(added).toContain("Intent(activity, dev.ocmobile.app.preview.PublicReaderActivity::class.java)")
  expect(added).not.toMatch(/putExtra|setData|Uri\.parse|startsWith|ACTION_VIEW|Log\./)
  expect(() => wirePublicReaderOpen(reader)).toThrow()
  expect(() => wirePublicReaderOpen(original + original)).toThrow()
  const composed = wireProjectZipOpen(reader)
  for (const marker of [openPreview, publicReaderOpen, projectZipMarker]) expect(composed).toContain(marker)
  expect(read("scripts/dex.ts")).toContain("wireProjectZipOpen(wirePublicReaderOpen(wirePreviewOpen(preserveHiddenKeyboard(guarded))))")
  const path = "features/narrow/src/session.rs"
  const upstream = read("upstream/opencode/packages/desktop/" + path)
  let adapted = upstream
  phoneLayout((name, transform) => { if (name === path) adapted = transform(adapted) })
  expect(adapted.match(/key\("narrow-more-public-reader"\)/g)).toHaveLength(1)
  expect(adapted.match(/key\("narrow-more-html-preview"\)/g)).toHaveLength(1)
  expect(adapted).toContain("Публичная страница (только текст)")
  expect(adapted).toContain("Read public page (text only)")
  expect(adapted).toContain('tx.open_url_redacted("' + publicReaderOpen + '")')
  expect(adapted).toContain("crate::more_drawer(s, MoreEvent::Close, tx)")
  expect(adapted).toContain("HTML preview (offline)")
  expect(read("scripts/build.ts")).toContain("copyFileSync(reader.binary, join(libs, publicReaderLibrary))")
  expect(read("scripts/build.ts")).toContain("[publicReaderNotice]: reader.notice")
  expect(read("scripts/check.ts")).toContain("Unexpected public reader executable")
  expect(read("scripts/check.ts")).toContain("executables = [...commands.filter")
})

test("manifest verification checks actual named Activity direct attributes and rejects aliases", () => {
  const manifest = read("android/AndroidManifest.xml")
  const reader = manifest.match(/<activity android:name="\.PublicReaderActivity"[^>]*\/>/)?.[0]
  expect(reader).toBeDefined()
  expect(reader).toContain('android:exported="false"')
  expect(reader).toContain('android:process=":publicreader"')
  expect(reader).toContain('android:excludeFromRecents="true"')
  expect(reader).not.toContain("intent-filter")
  expect(manifest).toContain('android:usesCleartextTraffic="false"')
  expect(manifest.match(/<uses-permission android:name="[^"]+"/g)).toEqual([
    '<uses-permission android:name="android.permission.INTERNET"',
    '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"',
    '<uses-permission android:name="android.permission.POST_NOTIFICATIONS"',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE"',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE"',
    '<uses-permission android:name="android.permission.WAKE_LOCK"',
  ])
  const activity = (name: string, process = "") => [
    "      E: activity (line=1)", '        A: android:name(0x1)="' + name + '"',
    "        A: android:exported(0x2)=(type 0x12)0x0",
    "        A: android:excludeFromRecents(0x3)=(type 0x12)0xffffffff",
    ...(process ? ['        A: android:process(0x4)="' + process + '"'] : []),
  ].join("\n")
  const valid = "    E: application\n      A: android:usesCleartextTraffic(0x5)=(type 0x12)0x0\n" +
    activity(".PublicReaderActivity", ":publicreader") + "\n" + activity(".ProjectZipExportActivity") +
    "\n      E: service (line=2)\n        A: android:exported(0x2)=(type 0x12)0xffffffff"
  checkPublicReaderManifest(valid)
  checkPrivateActivity(valid, ".ProjectZipExportActivity")
  // Android resolves all three spellings to the same component. Verify
  // genuine declarations in each form, reject duplicates or aliases to
  // either private Activity even if the spelling differs.
  for (const [component, process] of [["PublicReaderActivity", ":publicreader"], ["ProjectZipExportActivity", undefined]] as const) {
    for (const spelling of [component, "." + component, "dev.ocmobile.app.preview." + component]) {
      const converted = valid.replace('android:name(0x1)=".' + component + '"', 'android:name(0x1)="' + spelling + '"')
      expect(() => checkPrivateActivity(converted, "." + component, process)).not.toThrow()
      expect(() => checkPrivateActivity(converted + "\n" + activity("." + component, process), "." + component, process)).toThrow()
      for (const target of [component, "." + component, "dev.ocmobile.app.preview." + component]) {
        const aliased = converted + '\n      E: activity-alias (line=8)\n        A: android:targetActivity(0x7)="' + target + '"'
        expect(() => checkPrivateActivity(aliased, "." + component, process)).toThrow("Alias exposes private Activity")
      }
    }
  }
  for (const bad of [
    valid.replace(":publicreader", ":webpreview"),
    valid.replace("android:exported(0x2)=(type 0x12)0x0", "android:exported(0x2)=(type 0x12)0xffffffff"),
    valid.replace("android:excludeFromRecents(0x3)=(type 0x12)0xffffffff", "android:excludeFromRecents(0x3)=(type 0x12)0x0"),
    valid.replace("android:usesCleartextTraffic(0x5)=(type 0x12)0x0", "android:usesCleartextTraffic(0x5)=(type 0x12)0xffffffff"),
    valid.replace("E: activity (line=1)", "E: meta-data (line=1)"),
    valid.replace('A: android:process(0x4)=":publicreader"', 'A: android:process(0x4)=":publicreader"\n        E: intent-filter (line=7)'),
    valid + '\n      E: activity-alias (line=8)\n        A: android:targetActivity(0x7)="dev.ocmobile.app.preview.PublicReaderActivity"',
    valid + "\n" + activity(".PublicReaderActivity", ":publicreader"),
  ]) expect(() => checkPublicReaderManifest(bad)).toThrow()
  expect(() => checkPrivateActivity(valid.replace('A: android:name(0x1)=".ProjectZipExportActivity"', 'A: android:name(0x1)=".ProjectZipExportActivity"\n        A: android:process(0x4)=":other"'), ".ProjectZipExportActivity")).toThrow()
})

test("actual reader Activity is inert, ephemeral, and launches only the fixed owned executable", () => {
  const src = read("android/kotlin/PublicReaderActivity.kt")
  for (const marker of [
    "super.onCreate(null)", "setRecentsScreenshotEnabled(false)", "isSaveEnabled = false",
    "window.setDecorFitsSystemWindows(false)", "setOnApplyWindowInsetsListener",
    "WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()",
    "view.setPadding(bars.left + dp(16), bars.top + dp(12), bars.right + dp(16), bars.bottom + dp(12))",
    "override fun onConfigurationChanged(newConfig: Configuration)", "super.onConfigurationChanged(newConfig)",
    "IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS", "IME_FLAG_NO_PERSONALIZED_LEARNING",
    'File(applicationInfo.nativeLibraryDir, "' + publicReaderLibrary + '")',
    "ProcessBuilder(binary.absolutePath)", "builder.environment().clear()",
    'builder.redirectError(File("/dev/null"))', "PublicReaderWorker.shared.start(typed",
    "WeakReference(this)", "token != generation", "running?.cancel()",
    "setTextIsSelectable(false)", "autoLinkMask = 0", "linksClickable = false", "movementMethod = null",
    'result.text = page?.reply?.text ?: ""', "override fun onStop()", "override fun onDestroy()", 'address.setText("")',
    "history.started(token, typed)", "history.completed(token, reply)", "history.cancelPending()", "history.clear()",
    "setOnClickListener { pageBack() }", "setOnClickListener { fillCandidate(page, candidate) }",
    "text = candidate", "address.setText(exact)", "history.back() ?: return", "renderPage(history.current)",
    "dest.subSequence(dstart, dend)", "if (rejectedLarge)", "setOnClickListener { startRead() }",
  ]) expect(src).toContain(marker)
  for (const forbidden of [
    /import android\.webkit\./, /\bHtml\.fromHtml\s*\(/, /\bLinkify\./, /\bURL\s*\(/,
    /\b(?:HttpURLConnection|HttpsURLConnection|Socket|WebView)\s*\(/,
    /\b(?:getStringExtra|getIntent|startActivity|openFileOutput|getSharedPreferences)\s*\(/,
    /\b(?:Log\.[a-z]+|printStackTrace|println)\s*\(/,
  ]) expect(src).not.toMatch(forbidden)
  expect(src.match(/root\.requestApplyInsets\(\)/g)).toHaveLength(2)
  const startup = src.slice(src.indexOf("override fun onCreate"), src.indexOf("private fun startRead"))
  expect(startup.match(/startRead\(\)/g)).toHaveLength(1)
  const fill = src.slice(src.indexOf("private fun fillCandidate"), src.indexOf("private fun renderPage"))
  const back = src.slice(src.indexOf("private fun pageBack"), src.indexOf("private fun startRead"))
  expect(fill).toContain("history.choose(page, candidate) ?: return")
  expect(fill).toContain("address.setText(exact)")
  expect(back).toContain("renderPage(page)")
  for (const action of [fill, back]) {
    expect(action).not.toMatch(/startRead\(|PublicReaderWorker|startPackagedReader|ProcessBuilder|startActivity|openUrl/)
  }
})

test("actual Kotlin Activity compiles against SDK and protocol/worker survives synthetic failure, cancel and timeout", () => {
  const dir = mkdtempSync(join(scratch, "ocm-public-reader-jvm-"))
  try {
    const jar = join(dir, "reader.jar")
    const stdlib = join(compiler, "kotlin-stdlib.jar")
    const classpath = [platform, stdlib].join(process.platform === "win32" ? ";" : ":")
    run([
      "java", "-Xmx768m", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
      "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", classpath,
      join(root, "android/kotlin/PublicReaderProtocol.kt"),
      join(root, "android/kotlin/PublicReaderActivity.kt"),
      join(root, "tests/android/PublicReaderHarness.kt"), "-d", jar,
    ])
    expect(run(["java", "-Xmx256m", "-cp", [jar, stdlib].join(process.platform === "win32" ? ";" : ":"), "dev.ocmobile.app.preview.PublicReaderHarnessKt"]))
      .toContain("10 reader wire/worker/history scenarios passed")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 30000)
