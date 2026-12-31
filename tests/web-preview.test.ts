import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { root } from "../scripts/native"
import { kotlin } from "../scripts/tools"
import { phoneLayout } from "../scripts/phone-layout"
import { openPreview, wirePreviewOpen } from "../scripts/web-preview"

const read = (file: string) => readFileSync(join(root, file), "utf8")
const preview = () => read("android/kotlin/WebPreviewActivity.kt")

test("offline preview launches only the single fixed action without URL, Intent extras or external Activity", () => {
  const original = readFileSync(join(kotlin, "dev/rune/RuneView.kt"), "utf8")
  const patched = wirePreviewOpen(original)
  expect(openPreview).toBe("https://preview.opencodemobile.invalid/open")
  const anchor = "fun openUrl(url: String): String? {"
  const start = original.indexOf(anchor) + anchor.length
  const end = patched.length - (original.length - start)
  const added = patched.slice(start, end)
  expect(patched.slice(0, start) + patched.slice(end)).toBe(original)
  expect(added).toContain('if (url == "' + openPreview + '")')
  expect(added).toContain("Intent(activity, dev.ocmobile.app.preview.WebPreviewActivity::class.java)")
  expect(added).not.toMatch(/putExtra|setData|Uri\.parse|startsWith|ACTION_VIEW/)
  expect(patched.replace(added, "")).toBe(original)
  expect(() => wirePreviewOpen("fun openUrl(x: String) = x")).toThrow()
  expect(() => wirePreviewOpen(original + original)).toThrow()
  expect(() => wirePreviewOpen(patched)).toThrow()
  expect(added).toContain("android.widget.Toast.makeText(activity, message")
  expect(read("scripts/dex.ts")).toContain("wirePreviewOpen(preserveHiddenKeyboard(guarded))")
})

test("Android More exposes a real offline preview action without destroying the pinned session adapter", () => {
  const path = "features/narrow/src/session.rs"
  const pinned = read("upstream/opencode/packages/desktop/" + path)
  let adapted = pinned
  phoneLayout((name, transform) => { if (name === path) adapted = transform(adapted) })
  expect(adapted.match(/key\("narrow-more-html-preview"\)/g)).toHaveLength(1)
  expect(adapted).toContain("HTML-предпросмотр (офлайн)")
  expect(adapted).toContain("HTML preview (offline)")
  expect(adapted).toContain('tx.open_url_redacted("' + openPreview + '")')
  expect(adapted).toContain("crate::more_drawer(s, MoreEvent::Close, tx)")
  expect(adapted).toContain("narrow-view-session")
  expect(adapted).toContain("focus_group_item(false)")
  expect(adapted).toContain("Android offline HTML preview is always offered by More")
})

test("preview is private to the application, isolated from the coding process, no extra permissions or cleartext", () => {
  const manifest = read("android/AndroidManifest.xml")
  const activity = manifest.match(/<activity android:name="\.WebPreviewActivity"[^>]*\/>/)?.[0]
  expect(activity).toBeDefined()
  expect(activity).toContain('android:exported="false"')
  expect(activity).toContain('android:process=":webpreview"')
  expect(activity).toContain('android:windowSoftInputMode="adjustResize"')
  expect(activity).not.toContain("intent-filter")
  expect(manifest).toContain('android:usesCleartextTraffic="false"')
  expect(manifest.match(/<uses-permission android:name="[^"]+"/g)).toEqual([
    '<uses-permission android:name="android.permission.INTERNET"',
    '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"',
    '<uses-permission android:name="android.permission.POST_NOTIFICATIONS"',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE"',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE"',
    '<uses-permission android:name="android.permission.WAKE_LOCK"',
  ])
})

test("pasted content is a bounded offline document, with defense-in-depth WebView settings and CSP", () => {
  const src = preview()
  for (const setting of [
    "javaScriptEnabled = false", "javaScriptCanOpenWindowsAutomatically = false",
    "setSupportMultipleWindows(false)", "blockNetworkLoads = true", "allowFileAccess = false",
    "allowContentAccess = false", "allowFileAccessFromFileURLs = false", "allowUniversalAccessFromFileURLs = false",
    "domStorageEnabled = false", "databaseEnabled = false", "saveFormData = false",
    "mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW", "setAcceptCookie(false)",
    "setAcceptThirdPartyCookies(w, false)", "WebView.setWebContentsDebuggingEnabled(false)",
    "WebView.setDataDirectorySuffix", "WebResourceResponse(\"text/plain\", \"utf-8\", 403",
    "request.isForMainFrame, request.hasGesture(), request.method, request.isRedirect",
    "w.loadDataWithBaseURL(OfflineHtml.BASE, OfflineHtml.document(history.current)",
    "super.onCreate(null)", "hideSoftInputFromWindow", "WindowInsets.Type.ime()",
    "view.destroy()", "MAX_CHARS = 128 * 1024", "MAX_HISTORY = 8",
  ]) expect(src).toContain(setting)
  for (const forbidden of [
    /\baddJavascriptInterface\s*\(/, /\bevaluateJavascript\s*\(/, /\bloadUrl\s*\(/,
    /\bgetIntent\s*\(/, /\bgetStringExtra\s*\(/, /\bopenFile\s*\(/, /\bstartActivity\s*\(/,
    /\b(?:HttpsURLConnection|HttpURLConnection|Socket)\b/,
  ]) expect(src).not.toMatch(forbidden)
  const policy = src.indexOf('http-equiv=\\"Content-Security-Policy\\"')
  const paste = src.indexOf('"</head><body>" + page.html')
  expect(policy).toBeGreaterThan(0)
  expect(paste).toBeGreaterThan(policy)
  for (const directive of ["default-src 'none'", "script-src 'none'", "style-src 'unsafe-inline'", "form-action 'none'", "frame-src 'none'", "base-uri 'none'"])
    expect(src).toContain(directive)
})
