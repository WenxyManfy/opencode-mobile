import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { delimiter, join } from "node:path"
import { preserveDocumentOwnership, preserveHiddenKeyboard } from "../scripts/dex"
import { root } from "../scripts/native"
import { compiler, kotlin, run, scratch } from "../scripts/tools"
import { wirePreviewOpen } from "../scripts/web-preview"

function sources(): [string, string, string, string] {
  const native = join(root, "upstream/rune/crates/rune/src/platform/android")
  return [
    readFileSync(join(kotlin, "dev/rune/RuneView.kt"), "utf8"),
    readFileSync(join(native, "host/mod.rs"), "utf8"),
    readFileSync(join(native, "document.rs"), "utf8"),
    readFileSync(join(native, "document_file.rs"), "utf8"),
  ]
}

type Inputs = ReturnType<typeof sources>
const lf = (inputs: Inputs): Inputs => inputs.map((text) => text.replaceAll("\r\n", "\n")) as Inputs
const crlf = (inputs: Inputs): Inputs => lf(inputs).map((text) => text.replaceAll("\n", "\r\n")) as Inputs

test("the pinned Rune SAF bridge keeps the live descriptor protocol and keyboard workaround", () => {
  const inputs = sources()
  const normalized = lf(inputs)
  expect(preserveDocumentOwnership(...inputs)).toBe(normalized[0])
  expect(preserveDocumentOwnership(...normalized)).toBe(normalized[0])
  expect(preserveDocumentOwnership(...crlf(inputs))).toBe(normalized[0])
  const adapted = preserveHiddenKeyboard(preserveDocumentOwnership(...inputs))
  const preview = wirePreviewOpen(adapted)
  expect(wirePreviewOpen(preserveHiddenKeyboard(preserveDocumentOwnership(...crlf(inputs))))).toBe(preview)
  expect(() => wirePreviewOpen(preview)).toThrow("Review RuneView.openUrl")
  expect(adapted).toContain("fun openDocument(uriString: String, mode: String): ParcelFileDescriptor")
  expect(adapted).toContain("return context.applicationContext.contentResolver.openFileDescriptor(uri, mode)")
  expect(adapted).not.toContain("return pfd.detachFd()")
  expect(adapted).not.toContain("return pfd.use")
  expect(adapted).toContain("KeyboardDisplay.KeepHidden")
  expect(adapted).toContain("keyboardDisplay == KeyboardDisplay.FollowFocus && !imm.showSoftInput(this, 0)")
})

test("document ownership guard refuses drift in Kotlin, JNI signature, retained reference and close order", () => {
  const inputs = lf(sources())
  const changes: [number, string, string][] = [
    [0, "fun openDocument(uriString: String, mode: String): ParcelFileDescriptor", "fun openDocumentFd(uriString: String, mode: String): Int"],
    [0, "return context.applicationContext.contentResolver.openFileDescriptor(uri, mode)", "return pfd.detachFd()"],
    [0, 'throw SecurityException("only content:// URIs are supported")', "return untrustedDescriptor"],
    [0, "fun openDocument(uriString: String, mode: String): ParcelFileDescriptor", "fun openDocument(uriString: String, mode: String): ParcelFileDescriptor = other()\n    fun openDocument(uriString: String, mode: String): ParcelFileDescriptor"],
    [1, "(Ljava/lang/String;Ljava/lang/String;)Landroid/os/ParcelFileDescriptor;", "(Ljava/lang/String;Ljava/lang/String;)I"],
    [1, "|| open_document.is_null()", "|| false"],
    [2, 'c"getFd", c"()I"', 'c"detachFd", c"()I"'],
    [2, "let global = new_global(env, pfd.obj());", "let global = pfd.obj();"],
    [2, "close_pfd_quietly(env, obj, close);\n                bridge::jni_delete_global_ref(env, obj);", "bridge::jni_delete_global_ref(env, obj);"],
    [2, "if res.is_err() {\n                close_pfd_quietly(env, pfd.obj(), close);\n            }", "if res.is_err() {}"],
    [2, "let res = ScopedDocumentFile::from_borrowed_fd(raw_fd, || {", "close_pfd_quietly(env, pfd.obj(), close);\n            let res = ScopedDocumentFile::from_borrowed_fd(raw_fd, || {"],
    [2, "            });\n            if res.is_err() {", "            });\n            close_pfd_quietly(env, pfd.obj(), close);\n            if res.is_err() {"],
    [3, "impl<G> Read for ScopedDocumentFile<G> {", "impl<G> Drop for ScopedDocumentFile<G> { fn drop(&mut self) { /* premature platform cleanup */ } }\n\nimpl<G> Read for ScopedDocumentFile<G> {"],
    [3, "file: std::fs::File,\n    _guard: G,", "_guard: G,\n    file: std::fs::File,"],
    [3, ".try_clone_to_owned()?;", ";"],
  ]
  for (const [index, before, after] of changes) {
    const changed: [string, string, string, string] = [...inputs]
    changed[index] = changed[index].replace(before, after)
    expect(changed[index]).not.toBe(inputs[index])
    expect(() => { preserveDocumentOwnership(...changed) }).toThrow("Review RuneView.openDocument ownership")
    expect(() => { preserveDocumentOwnership(...crlf(changed)) }).toThrow("Review RuneView.openDocument ownership")
  }
})

test("compile Rune's actual Kotlin opener: it returns a live descriptor and rejects invalid input", async () => {
  const guarded = preserveDocumentOwnership(...sources())
  const method = guarded.match(/fun openDocument\(uriString: String, mode: String\): ParcelFileDescriptor \{[^]*?\n    \}/g)
  expect(method).toHaveLength(1)
  const dir = mkdtempSync(join(scratch, "ocm-document-owner-"))
  try {
    const kotlinFile = join(dir, "Probe.kt")
    const jar = join(dir, "probe.jar")
    const stdlib = join(compiler, "kotlin-stdlib.jar")
    await Bun.write(kotlinFile, [
      "import java.io.IOException",
      "import java.net.URI",
      "class Uri private constructor(private val uri: URI) { val scheme get() = uri.scheme; val authority get() = uri.authority; companion object { fun parse(text: String) = Uri(URI(text)) } }",
      "class ParcelFileDescriptor { var closed = false; fun close() { closed = true }; fun detachFd(): Int = error(\"must not detach\") }",
      "class Resolver { var result: ParcelFileDescriptor? = ParcelFileDescriptor(); var calls = 0; var mode = \"\"; fun openFileDescriptor(uri: Uri, mode: String): ParcelFileDescriptor? { calls++; this.mode = mode; return result } }",
      "class Context(val contentResolver: Resolver) { val applicationContext get() = this }",
      "class View(val context: Context) {", method![0], "}",
      "fun main() { val resolver = Resolver(); val view = View(Context(resolver)); val original = checkNotNull(resolver.result);",
      "check(view.openDocument(\"content://fixture/document/1\", \"r\") === original); check(!original.closed); check(resolver.mode == \"r\");",
      "check(view.openDocument(\"CONTENT://fixture/document/2\", \"wt\") === original); check(!original.closed); check(resolver.mode == \"wt\");",
      "for (uri in listOf(\"file:///tmp/fixture\", \"content:///document\", \"relative\")) check(runCatching { view.openDocument(uri, \"r\") }.exceptionOrNull() is SecurityException)",
      "check(resolver.calls == 2); resolver.result = null; check(runCatching { view.openDocument(\"content://fixture/document/3\", \"r\") }.exceptionOrNull() is IOException); check(resolver.calls == 3); check(!original.closed); }",
    ].join("\n"))
    run(["java", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
      "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", stdlib, kotlinFile, "-d", jar], dir)
    expect(run(["java", "-cp", [jar, stdlib].join(delimiter), "ProbeKt"], dir)).toBe("")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
