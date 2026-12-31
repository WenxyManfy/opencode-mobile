import { join } from "node:path"
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirs, run, ensure, work, platform, compiler, d8, kotlin } from "./tools"
import { android, root } from "./native"
import { service } from "./bundle"
import { wirePreviewOpen } from "./web-preview"
import { wirePublicReaderOpen } from "./public-reader"
import { wireProjectZipOpen } from "./project-export-saf"

// The launch view runs before the native renderer. Compile the same eight outlines directly
// from the pinned Desktop sources; reject new SVG commands until we can draw them correctly.
export function wordmark() {
  const file = join(root, "upstream/opencode/packages/desktop/apps/desktop/src/shell/view/splash.rs")
  const src = readFileSync(file, "utf8")
  const paths = src.match(/const WORDMARK_PATHS: \[&str; 8\] = \[([^\]]+)\];/)?.[1].match(/"[^"]+"/g)
  if (
    paths?.length !== 8 ||
    !src.includes("WORDMARK_VIEW_W: f32 = 234.0;") ||
    !src.includes("WORDMARK_VIEW_H: f32 = 42.0;")
  )
    throw Error("Review Desktop wordmark geometry")
  const letters = paths.map((quoted) => {
    const path = quoted.slice(1, -1)
    if (!/^(M\d+ \d+(?:[HV]\d+)+Z)+$/.test(path)) throw Error(`Unsupported wordmark path: ${path}`)
    let x = 0,
      y = 0
    const commands = path.match(/M\d+ \d+|[HV]\d+|Z/g)!.map((cmd) => {
      if (cmd === "Z") return "close()"
      const [a, b] = cmd.slice(1).split(" ")
      if (cmd[0] !== "V") x = Number(a)
      if (cmd[0] !== "H") y = Number(b ?? a)
      if (x > 234 || y > 42) throw Error("Wordmark exceeds its view box")
      return `${cmd[0] === "M" ? "moveTo" : "lineTo"}(${x}f, ${y}f)`
    })
    return `Path().apply { ${commands.join("; ")} }`
  })
  return `package dev.ocmobile.app.preview\nimport android.graphics.Path\ninternal fun wordmarkPaths() = arrayOf(\n${letters.join(",\n")}\n)\n`
}

// Rebuilding Desktop's narrow/wide composer on rotation sends setImeState even when the
// user dismissed the keyboard. Keep the input connection, but defer showSoftInput until
// the next user action. A keyboard already visible during rotation stays under Rune's control.
export function preserveHiddenKeyboard(source: string) {
  const changes = [
    [
      "private var imeEnabled = false",
      `private enum class KeyboardDisplay { FollowFocus, KeepHidden }
    private var keyboardDisplay = KeyboardDisplay.FollowFocus
    private var screenOrientation = resources.configuration.orientation
    private var imeEnabled = false`,
    ],
    [
      "super.onConfigurationChanged(newConfig)",
      `if (newConfig.orientation != screenOrientation) {
            screenOrientation = newConfig.orientation
            keyboardDisplay = if (rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == false &&
                accessibilityManager?.isTouchExplorationEnabled != true) KeyboardDisplay.KeepHidden
                else KeyboardDisplay.FollowFocus
            if (keyboardDisplay == KeyboardDisplay.KeepHidden) removeCallbacks(showSoftInputRunnable)
        }
        super.onConfigurationChanged(newConfig)`,
    ],
    [
      "override fun onTouchEvent(event: MotionEvent): Boolean {",
      "$&\n        if (event.actionMasked == MotionEvent.ACTION_DOWN) keyboardDisplay = KeyboardDisplay.FollowFocus",
    ],
    [
      "override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {",
      "$&\n        keyboardDisplay = KeyboardDisplay.FollowFocus",
    ],
    [
      "if (!imm.showSoftInput(this, 0)) {",
      "if (keyboardDisplay == KeyboardDisplay.FollowFocus && !imm.showSoftInput(this, 0)) {",
    ],
  ]
  for (const [before, after] of changes) {
    if (source.split(before).length !== 2) throw Error(`Review RuneView keyboard behavior: ${before}`)
    source = source.replace(before, after)
  }
  return source
}

// Rune 2.7 no longer detaches an fd. Kotlin returns a live descriptor while Rust
// owns a duplicate and retains the JNI global reference until after the stream closes.
// Preserve that upstream protocol, and require review if either side changes.
export function preserveDocumentOwnership(view: string, host: string, document: string, stream: string) {
  // Normalize checkout CRLF only, including the exact multiline anchors. Return
  // the same LF view to the keyboard/preview adapters; never rewrite upstream files.
  const lf = (source: string) => source.replaceAll("\r\n", "\n")
  view = lf(view)
  host = lf(host)
  document = lf(document)
  stream = lf(stream)
  const anchors: [string, string][] = [
    [view, `fun openDocument(uriString: String, mode: String): ParcelFileDescriptor {
        val uri = Uri.parse(uriString)
        val scheme = uri.scheme
        if (scheme == null || !scheme.equals("content", ignoreCase = true) || uri.authority.isNullOrEmpty()) {
            throw SecurityException("only content:// URIs are supported")
        }
        return context.applicationContext.contentResolver.openFileDescriptor(uri, mode)
            ?: throw IOException("ContentResolver returned null descriptor for $uriString")
    }`],
    [host, `let open_document = get_method(
                c"openDocument",
                c"(Ljava/lang/String;Ljava/lang/String;)Landroid/os/ParcelFileDescriptor;",
            );`],
    [host, "|| open_document.is_null()"],
  ]
  // Pin the reviewed SAF/JNI ownership modules in full, not only individual anchors:
  // an extra close on a success path, or a new Drop impl, must also trigger review.
  // The hashes are of pinned Rune LF source text, normalized only above.
  const digest = (source: string) => new Bun.CryptoHasher("sha256").update(source).digest("hex")
  const reviewedOwnership =
    digest(document) === "7dd1e23eab518a58f1ec0d9c963d9dd0c358e9312e1f3189852601a8ab912623" &&
    digest(stream) === "2cfc2c7af2d08f327b8f3a6991a32c1d4c74e7a97af5a30b26c787409f23afe9"
  if (!reviewedOwnership || anchors.some(([source, anchor]) => source.split(anchor).length !== 2) ||
      (view.match(/\bfun openDocument\s*\(/g)?.length ?? 0) !== 1 ||
      /\bfun openDocumentFd\s*\(|\.detachFd\s*\(/.test(view) ||
      /c"detachFd"/.test(document))
    throw Error("Review RuneView.openDocument ownership for this Rune version")
  return view
}

function androidSources() {
  const sources = join(work, "rune-android")
  rmSync(sources, { recursive: true, force: true })
  cpSync(kotlin, sources, { recursive: true })
  const view = join(sources, "dev/rune/RuneView.kt")
  const original = readFileSync(view, "utf8")
  const nativeDocument = join(root, "upstream/rune/crates/rune/src/platform/android")
  const guarded = preserveDocumentOwnership(
    original,
    readFileSync(join(nativeDocument, "host/mod.rs"), "utf8"),
    readFileSync(join(nativeDocument, "document.rs"), "utf8"),
    readFileSync(join(nativeDocument, "document_file.rs"), "utf8"),
  )
  writeFileSync(view, wireProjectZipOpen(wirePublicReaderOpen(wirePreviewOpen(preserveHiddenKeyboard(guarded)))))
  writeFileSync(join(sources, "WordmarkPaths.kt"), wordmark())
  const digest = new Bun.CryptoHasher("sha256").update(readFileSync(service)).digest("hex")
  writeFileSync(
    join(sources, "ServiceDigest.kt"),
    `package dev.ocmobile.app.preview\ninternal const val SERVICE_SHA256 = "${digest}"\n`,
  )
  return sources
}

export function dex() {
  const stdlib = join(compiler, "kotlin-stdlib.jar")
  const host = join(work, "host.jar")
  const out = join(work, "dex")
  ensure([join(compiler, "kotlin-compiler.jar"), stdlib, platform, d8, kotlin])
  rmSync(out, { force: true, recursive: true })
  dirs(out)
  run([
    "java",
    "-Xmx1500m",
    "-cp",
    join(compiler, "*"),
    "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
    "-no-stdlib",
    "-no-reflect",
    "-jvm-target",
    "17",
    "-classpath",
    [platform, stdlib].join(process.platform === "win32" ? ";" : ":"),
    androidSources(),
    "android/kotlin",
    "-d",
    host,
  ])
  run([
    "java",
    "-Xmx1500m",
    "-cp",
    d8,
    "com.android.tools.r8.D8",
    "--release",
    "--min-api",
    String(android.min),
    "--lib",
    platform,
    "--output",
    out,
    host,
    stdlib,
  ])
  ensure([join(out, "classes.dex")])
  console.log("Kotlin and RuneActivity compiled to DEX")
}

if (import.meta.main) dex()
