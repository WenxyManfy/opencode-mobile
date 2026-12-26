// The instrumented copy can exercise a local model, but its APK is never distributed.
// Record its digest separately so its screenshots cannot be mistaken for the download.
import assert from "node:assert/strict"
import { run } from "./tools"

export function checkScreenshots(files: string[]) {
  assert.ok(files.length, "Missing Android screenshots")
  run(["java", "-Xmx256m", "-Djava.awt.headless=true", "scripts/CheckScreenshots.java", ...files])
}

type Frame = { apk: string; reference?: unknown }

export function captureSources(release: string, captures: Frame[], testApkSha256?: string) {
  const digest = /^[a-f0-9]{64}$/
  assert.match(release, digest)
  if (testApkSha256 !== undefined) {
    assert.match(testApkSha256, digest)
    assert.notEqual(testApkSha256, release, "The test APK must be separate from the release")
  }
  let current = 0
  let instrumented = 0
  for (const frame of captures) {
    assert.match(frame.apk, digest)
    if (frame.apk === release) current++
    else {
      assert.ok(!frame.reference, "Compare Windows only with the archived APK")
      if (frame.apk === testApkSha256) instrumented++
    }
  }
  assert.ok(current > 0, "Include at least one capture of the release APK")
  if (testApkSha256) assert.ok(instrumented > 0, "Missing test APK screenshots")
  return { current, instrumented }
}
