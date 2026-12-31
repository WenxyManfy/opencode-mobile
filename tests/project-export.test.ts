import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { root } from "../scripts/native"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

test("prepared source ZIP stays under the existing import cap and invokes its actual reader on Android", () => {
  const writer = readFileSync(join(root, "android/project_export.rs"), "utf8")
  const importer = readFileSync(join(root, "android/project_zip.rs"), "utf8")
  const limit = importer.match(/const MAX_ARCHIVE: u64 = ([^;]+);/)?.[1]
  expect(limit).toBe("32 * 1024 * 1024")
  expect(writer).toContain(`const MAX_ARCHIVE: usize = ${limit};`)
  // A prepared archive is not published by this module. The Android-only
  // path uses the very same production import parser (plus CRC comparison),
  // rather than claiming the host ZIP reader models Android path confinement.
  expect(writer).toContain("browser_extensions::zip::entry_path(path)")
  expect(writer).toContain("browser_extensions::zip::read_zip(prepared.archive())")
  expect(writer).toContain("rune_deflate::crc32(body) == entry.crc32")
  expect(writer).toContain("libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK")
  expect(writer).toContain("meta.nlink() != 1")
  expect(writer).toContain("Stamp::file(&file)? != *expected")
})

test("synthetic tree exclusion, failure and byte-cap fixtures produce an interoperable source ZIP", async () => {
  const temp = realpathSync(scratch)
  for (let parent = temp; ; parent = dirname(parent)) {
    if (existsSync(join(parent, ".git"))) throw Error("Use scratch outside checkouts")
    if (dirname(parent) === parent) break
  }
  const dir = mkdtempSync(join(temp, "ocm-project-export-"))
  try {
    expect(realpathSync(dir)).toBe(dir)
    expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    const bin = join(dir, process.platform === "win32" ? "export.exe" : "export")
    run(["rustc", `+${versions.rust}`, "--edition=2024", "--test",
      join(root, "android/project_export.rs"), "-o", bin], dir)
    const output = run([bin, "--test-threads=1"], dir)
    expect(output).toContain("4 passed; 0 failed")
    // Independent JDK ZIP reader checks exact UTF-8 filenames, byte contents,
    // CRC, size and store method; no extraction and no actual project files.
    await Bun.write(join(dir, "Verify.java"), `
import java.io.*;
import java.util.*;
import java.util.zip.*;
import java.nio.charset.StandardCharsets;
class Verify {
  public static void main(String[] args) throws Exception {
    var expected = new TreeMap<String,String>();
    expected.put("Проект/Cargo.toml", "[package]");
    expected.put("Проект/README.md", "# Demo");
    expected.put("Проект/src/empty.txt", "");
    expected.put("Проект/src/Привет.rs", "fn main() {}");
    try (var zip = new ZipFile(args[0], StandardCharsets.UTF_8)) {
      if (zip.size() != expected.size()) throw new AssertionError("Unexpected entry count");
      var entries = zip.entries();
      var seen = new HashSet<String>();
      while (entries.hasMoreElements()) {
        var entry = entries.nextElement();
        if (!seen.add(entry.getName()) || !expected.containsKey(entry.getName())
            || entry.isDirectory() || entry.getMethod() != ZipEntry.STORED)
          throw new AssertionError("Unsafe or unexpected ZIP entry");
        byte[] bytes;
        try (var input = zip.getInputStream(entry)) { bytes = input.readAllBytes(); }
        var crc = new CRC32(); crc.update(bytes);
        if (!Arrays.equals(bytes, expected.get(entry.getName()).getBytes(StandardCharsets.UTF_8))
            || entry.getCrc() != crc.getValue() || entry.getSize() != bytes.length
            || entry.getCompressedSize() != bytes.length)
          throw new AssertionError("Content or CRC mismatch");
      }
      if (!seen.equals(expected.keySet())) throw new AssertionError("Entry set mismatch");
    }
    System.out.println("exact store ZIP entries and CRC verified");
  }
}`)
    expect(run(["java", "-Dfile.encoding=UTF-8", `-Djava.io.tmpdir=${dir}`,
      join(dir, "Verify.java"), join(dir, "fixture.zip")], dir)).toBe("exact store ZIP entries and CRC verified")
  } finally {
    if (realpathSync(dir) !== dir || dirname(dir) !== temp || lstatSync(dir).isSymbolicLink())
      throw Error("Unexpected ZIP fixture scratch identity")
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
