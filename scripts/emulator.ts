import assert from "node:assert/strict"
import { join } from "node:path"
import { android, sdk } from "./native"
import { apk, run, sha, work } from "./tools"
import { checkSources, verify } from "./check"

export async function emulator(mode: "app" | "service" = "service") {
  const serial = Bun.argv[2]
  if (!/^emulator-\d+$/.test(serial ?? "")) throw Error("Specify emulator-<port> [adb-port]")
  const port = Bun.argv[3] ?? process.env.ANDROID_ADB_SERVER_PORT ?? "5037"
  assert.match(port, /^\d+$/)
  const command = [process.env.OCM_ADB ?? join(sdk, "platform-tools/adb"), "-P", port, "-s", serial]
  const adb = (...args: string[]) => run([...command, ...args])
  const shell = (...args: string[]) => adb("shell", ...args)
  assert.ok(shell("getprop", "ro.product.cpu.abilist").split(",").includes(android.abi))
  assert.ok(
    ["ro.kernel.qemu", "ro.boot.qemu"].some((name) => shell("getprop", name) === "1"),
    "Emulator only",
  )
  const api = Number(shell("getprop", "ro.build.version.sdk"))
  assert.ok(api >= android.min)
  console.log(`Android API ${api} · ${android.abi} · ${serial}`)
  checkSources()
  const folder = mode === "app" ? `verify-app-${serial}` : `verify-${serial}`
  await verify(apk, false, folder)
  const digest = await sha(apk)
  assert.equal(digest, (await Bun.file(`${apk}.sha256`).text()).split(" ")[0])
  function verifyInstalled() {
    const path = shell("cmd", "package", "path", "dev.ocmobile.app.preview").match(
      /^package:(\/data\/app\/[\w.=/+~-]+\/base\.apk)$/,
    )?.[1]
    assert.ok(path, "Install the preview using test:app first")
    assert.equal(shell("sha256sum", path).split(" ")[0], digest, "Installed APK differs from the build")
  }
  async function capture(label: string, dir = work) {
    const screen = Bun.spawnSync([...command, "exec-out", "screencap", "-p"], { timeout: 180000 })
    assert.ok(screen.success && screen.stdout.readUInt32BE(0) === 0x89504e47)
    const target = join(dir, `${serial}-${label}.png`)
    await Bun.write(target, screen.stdout)
    const { width, height, format } = await Bun.file(target).image().metadata()
    assert.ok(width && height && format === "png", "Invalid screenshot")
    return { target, width, height }
  }
  return { command, adb, shell, serial, api, digest, folder, verifyInstalled, capture }
}
