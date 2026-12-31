import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { delimiter, join, relative } from "node:path"
import { compiler, run } from "../scripts/tools"
import { root } from "../scripts/native"

function fragment(source: string, start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from)
  if (from < 0 || to < from || source.indexOf(start, from + start.length) >= 0) throw Error(`Review ProjectDocuments fixture: ${start}`)
  return source.slice(from, to)
}

test("SAF duplicate naming keeps UTF-8 components valid and preserves original files/folders", async () => {
  // Compile the actual name validation, generator and createDocument flow.
  // The host filesystem stands in for Android's pinned directory and Os.open;
  // this fixture is not a real Android ContentResolver or permission test.
  const source = readFileSync(join(root, "android/kotlin/ProjectDocuments.kt"), "utf8")
  const names = fragment(source, "    private fun valid(name: String)", "    private fun isRoot(id: String)")
  const create = fragment(source, "    override fun createDocument(", "    override fun renameDocument(")
  expect(names).toContain("it.size <= 255 && it.decodeToString() == name")
  expect(create).toContain("if (!valid(displayName)) missing()")
  expect(create).toContain("if (id.length > 4096) missing()")
  expect(create).toContain("if (!dir && protectedFolder(id)) continue")
  expect(create).toContain("open(path, O_CREAT or O_EXCL or O_WRONLY, false).close()")
  expect(create).toContain("if (e.errno == EEXIST) continue")
  expect(create).toContain("changed(parentDocumentId)")
  expect(source).toContain("flags or O_NOFOLLOW or O_CLOEXEC or O_NONBLOCK")
  const workspace = join(root, ".build")
  mkdirSync(workspace, { recursive: true })
  const dir = realpathSync(mkdtempSync(join(workspace, "project-name-test-")))
  // Never clean anything other than the unique fixture under this F checkout.
  if (!relative(realpathSync(workspace), dir).startsWith("project-name-test-")) throw Error("Unsafe fixture path")
  try {
    const kotlinFile = join(dir, "Probe.kt"), jar = join(dir, "probe.jar")
    const stdlib = join(compiler, "kotlin-stdlib.jar")
    const harness = String.raw`
import java.io.Closeable
import java.io.File
import java.io.FileNotFoundException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.FileAlreadyExistsException

const val O_CREAT=1
const val O_EXCL=2
const val O_WRONLY=4
const val S_IRUSR=1
const val S_IWUSR=2
const val S_IXUSR=4
const val EEXIST=17
class ErrnoException(val errno:Int): Exception()
object Document { const val MIME_TYPE_DIR="vnd.android.document/directory" }
object Os {
    fun mkdir(path: String, mode: Int) {
        check(mode == (S_IRUSR or S_IWUSR or S_IXUSR))
        try { Files.createDirectory(Path.of(path)) }
        catch (_: FileAlreadyExistsException) { throw ErrnoException(EEXIST) }
    }
}
abstract class DocumentsProvider {
    abstract fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String
}
class Probe(private val home: Path): DocumentsProvider() {
    var notices = 0
    private fun missing(): Nothing = throw FileNotFoundException("Project document unavailable")
    private fun parts(id: String): List<String> {
        check(id == "projects") // this fixture exercises only an isolated root
        return listOf(id)
    }
    private fun protectedFolder(id: String) = id == "projects" || id == "projects/Workspace"
    private fun <T> directory(names: List<String>, block: (File, Int) -> T): T {
        return try { block(home.resolve(names.single()).toFile(), -1) }
        catch (_: ErrnoException) { missing() }
    }
    private fun open(path: String, flags: Int, directory: Boolean): Closeable {
        check(flags == (O_CREAT or O_EXCL or O_WRONLY) && !directory)
        try { Files.createFile(Path.of(path)) }
        catch (_: FileAlreadyExistsException) { throw ErrnoException(EEXIST) }
        return Closeable { }
    }
    private fun changed(parent: String) { check(parent == "projects"); notices++ }
${names}
${create}
    fun candidate(name: String, directory: Boolean, attempt: Int) = uniqueName(name, directory, attempt)
    fun accepted(name: String) = valid(name)
}
fun main(args: Array<String>) {
    val home = Path.of(args.single())
    val folder = Files.createDirectory(home.resolve("projects"))
    val p = Probe(home)
    fun checked(name: String, isDir: Boolean, attempt: Int): String {
        val result = checkNotNull(p.candidate(name, isDir, attempt))
        check(p.accepted(result))
        check(result.toByteArray(Charsets.UTF_8).size <= 255)
        check(result.toByteArray(Charsets.UTF_8).decodeToString() == result)
        return result
    }
    val ascii = "a".repeat(251) + ".txt"
    val cyrillic = "я".repeat(125) + "x.txt"
    val cjk = "漢".repeat(83) + "ab.txt"
    val face = String(Character.toChars(0x1f642))
    val emoji = face.repeat(62) + "abc.txt"
    for (name in listOf(ascii, cyrillic, cjk, emoji)) {
        check(name.toByteArray(Charsets.UTF_8).size == 255)
        check(checked(name, false, 0) == name)
        for (attempt in listOf(1,9,10,99,100,999)) {
            val next = checked(name, false, attempt)
            check(next.endsWith(" ($attempt).txt"))
            // Independently ensure the stem is the longest complete prefix
            // fitting the budget, even beside a supplementary character.
            val stem = name.substringBeforeLast('.')
            val kept = next.removeSuffix(" ($attempt).txt")
            check(stem.startsWith(kept))
            if (kept.length < stem.length) {
                val cp = stem.codePointAt(kept.length)
                check((kept + String(Character.toChars(cp)) + " ($attempt).txt").toByteArray(Charsets.UTF_8).size > 255)
            }
        }
        val originalId = p.createDocument("projects", "text/plain", name)
        check(originalId == "projects/$name")
        val original = folder.resolve(name)
        Files.writeString(original, "original bytes")
        val copies = mutableListOf<Path>()
        for (attempt in 1..11) {
            val expected = checked(name, false, attempt)
            val copyId = p.createDocument("projects", "text/plain", name)
            check(copyId == "projects/$expected")
            val copy = folder.resolve(expected)
            check(Files.size(copy) == 0L)
            Files.writeString(copy, "copy $attempt")
            copies.add(copy)
            check(Files.readString(original) == "original bytes")
            for ((i, previous) in copies.withIndex()) check(Files.readString(previous) == "copy " + (i+1))
        }
    }
    check(checked(ascii,false,1) == "a".repeat(247) + " (1).txt")
    check(checked(cyrillic,false,1) == "я".repeat(123) + " (1).txt")
    check(checked(cjk,false,1) == "漢".repeat(82) + " (1).txt")
    check(checked(emoji,false,1) == face.repeat(61) + " (1).txt")
    check(checked(".env",false,1) == ".env (1)")
    check(checked(".config.json",false,1) == ".config (1).json")
    check(checked("end.",false,1) == "end (1).")
    // Directories keep their entire dotted name as stem, not a file extension.
    val dotted = "dir." + "d".repeat(251)
    check(dotted.toByteArray(Charsets.UTF_8).size == 255)
    check(checked(dotted,true,1) == dotted.substring(0,251) + " (1)")
    check(checked("folder.with.dot",true,1) == "folder.with.dot (1)")
    val originalFolderId = p.createDocument("projects", Document.MIME_TYPE_DIR, dotted)
    check(originalFolderId == "projects/$dotted")
    val originalFolder = folder.resolve(dotted)
    Files.writeString(originalFolder.resolve("keep.txt"), "folder contents")
    for (attempt in 1..3) {
        val expected = checked(dotted,true,attempt)
        check(p.createDocument("projects",Document.MIME_TYPE_DIR,dotted) == "projects/$expected")
        check(Files.isDirectory(folder.resolve(expected)))
        Files.list(folder.resolve(expected)).use { check(it.count() == 0L) }
        check(Files.readString(originalFolder.resolve("keep.txt")) == "folder contents")
    }
    // One-byte stem remains feasible; do not strip an oversized extension or
    // split a supplementary character when no complete stem can fit.
    val longSuffix = "abcde." + "z".repeat(249)
    check(checked(longSuffix,false,1) == "a (1)." + "z".repeat(249))
    for (impossible in listOf("a." + "e".repeat(253), face + "." + "e".repeat(249))) {
        check(p.accepted(impossible))
        check(p.candidate(impossible,false,1) == null)
        check(p.createDocument("projects","text/plain",impossible) == "projects/$impossible")
        val original = folder.resolve(impossible)
        Files.writeString(original,"keep impossible")
        val before = p.notices
        val error = runCatching { p.createDocument("projects","text/plain",impossible) }.exceptionOrNull()
        check(error is FileNotFoundException && error.message!!.contains("255 UTF-8 bytes"))
        check(p.notices == before)
        check(Files.readString(original) == "keep impossible")
    }
    for (invalid in listOf("", ".", "..", "bad/name", "bad\u0000name", "\uD800", "a".repeat(256))) {
        check(!p.accepted(invalid)); check(p.candidate(invalid,false,1) == null)
        val before = p.notices
        check(runCatching { p.createDocument("projects","text/plain",invalid) }.exceptionOrNull() is FileNotFoundException)
        check(p.notices == before)
    }
    check(p.candidate("normal",false,-1) == null)
    check(p.candidate("normal",false,1000) == null)
    // A regular file still may not replace the protected Workspace folder.
    check(p.createDocument("projects","text/plain","Workspace") == "projects/Workspace (1)")
    check(!Files.exists(folder.resolve("Workspace")))
}
`
    await Bun.write(kotlinFile, harness)
    run(["java", "-cp", join(compiler, "*"), "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler", "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", stdlib, kotlinFile, "-d", jar], dir)
    expect(run(["java", "-cp", [jar, stdlib].join(delimiter), "ProbeKt", dir], dir)).toBe("")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
