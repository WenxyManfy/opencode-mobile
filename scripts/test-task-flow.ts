// Run only in the separate disposable emulator app. Keep the provider on this host,
// with each model response gated by an observation on the device under test.
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdtempSync, rmSync } from "node:fs"
import { config } from "../tests/chat-client"
import { buildTaskProbe } from "./android-tasks"
import { emulator } from "./emulator"
import { work, sha } from "./tools"

// Opt in only on the dedicated full image, never on Ocma34 or a real device:
// bun run test:tasks emulator-5560 5037 --shade
const shade = Bun.argv.slice(4).includes("--shade")
const device = await emulator("app")
assert.ok(device.api >= 34)
const name = "dev.ocmobile.taskcheck"
const { shell, adb } = device
if (shade) {
  assert.equal(adb("emu", "avd", "name").split(/\r?\n/)[0].trim(), "ValeraFull34", "--shade requires the dedicated full AVD")
  assert.match(shell("pm", "path", "com.android.systemui"), /^package:/m, "--shade requires SystemUI")
}
assert.equal(shell("pm", "list", "packages", name), "")
const dir = mkdtempSync(join(work, "task-flow-"))
const remote = "tcp:48119"
const gates = {
  request: Promise.withResolvers<void>(),
  finish: Promise.withResolvers<void>(),
  notification: Promise.withResolvers<void>(),
}
const observed: string[] = []
let requested = 0,
  completed = 0
const fixture = JSON.parse(config).providers.xingchi
fixture.settings.baseURL = "http://127.0.0.1:48119/v1"
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === "/fixture/config")
      return Response.json({ model: "xingchi/test-chat", providers: { xingchi: fixture } })
    if (path === "/fixture/request" || path === "/fixture/finish") {
      const key = path === "/fixture/request" ? "request" : "finish"
      observed.push(key)
      gates[key].resolve()
      return new Response("ok")
    }
    if (shade && path === "/fixture/notification-granted") {
      observed.push("notification-granted")
      gates.notification.resolve()
      return new Response("ok")
    }
    if (shade && ["/fixture/notification-prompt", "/fixture/shade-request", "/fixture/shade-result"].includes(path)) {
      const stage = path.slice(9)
      observed.push(stage)
      const { target } = await device.capture(stage, dir)
      console.log(stage, target)
      return new Response("ok")
    }
    if (["/fixture/control", "/fixture/tap", "/fixture/switch", "/fixture/return"].includes(path)) {
      const stage = path.slice(9)
      observed.push(stage)
      assert.ok(
        shell("dumpsys", "activity", "activities")
          .split("\n")
          .some(
            (s) =>
              s.includes("ResumedActivity") && s.includes(name + "/dev.ocmobile.app.preview.DesktopActivity"),
          ),
      )
      const { target } = await device.capture(stage, dir)
      console.log(stage, target)
      return new Response("ok")
    }
    if (
      path !== "/v1/chat/completions" ||
      req.method !== "POST" ||
      req.headers.get("authorization") !== "Bearer local-test-key"
    )
      return new Response(null, { status: 404 })
    const body = await req.json()
    const last = body.messages.at(-1)
    const action =
      last.role === "user" &&
      JSON.stringify(last.content).includes("Mobile task fixture") &&
      body.tools?.some((t: { function: { name: string } }) => t.function.name === "write")
    const reply = last.role === "tool" && requested > 0
    // Keep only the first synthetic control request active until the actual
    // runtime notification permission has been granted through its system UI.
    if (shade && last.role === "user" && JSON.stringify(last.content).includes("Control message"))
      await gates.notification.promise
    if (action) {
      requested++
      await gates.request.promise
    }
    if (reply) {
      completed++
      await gates.finish.promise
    }
    const delta = action
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call-test",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ path: "task-note.txt", content: "OpenCode" }),
              },
            },
          ],
        }
      : { role: "assistant", content: reply ? "Mobile fixture finished" : "Local test" }
    const data = {
      id: "chatcmpl-mobile",
      object: "chat.completion.chunk",
      created: 10,
      model: "test-chat",
      choices: [{ index: 0, delta, finish_reason: action ? "tool_calls" : "stop" }],
    }
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    })
  },
})

try {
  const apk = await buildTaskProbe(dir)
  const probe = await sha(apk)
  console.log("Device task probe", probe, "of", device.digest, dir)
  assert.match(adb("install", "--no-incremental", "-t", apk), /Success/)
  try {
    if (!shade) shell("pm", "grant", name, "android.permission.POST_NOTIFICATIONS")
    shell("cmd", "locale", "set-app-locales", name, "--locales", "ru-RU")
    adb("reverse", "--no-rebind", remote, `tcp:${provider.port}`)
    try {
      const proc = Bun.spawn(
        [
          ...device.command,
          "shell",
          "am",
          "instrument",
          "-w",
          "-e",
          "fixture",
          "http://127.0.0.1:48119",
          ...(shade ? ["-e", "shade", "true"] : []),
          `${name}/.TaskFlow`,
        ],
        { stdout: "pipe", stderr: "inherit" },
      )
      const timer = setTimeout(() => proc.kill(), 40 * 60_000)
      try {
        const log = await new Response(proc.stdout).text()
        console.log(log)
        assert.equal(await proc.exited, 0)
        for (const text of [
          "service=foreground",
          ...(shade
            ? ["permission=grantedViaPrompt", "agentPermission=whileAsleep", "shade=actualTap", "shadeTaps=2"]
            : ["permission=whileAsleep"]),
          "cpu=held-released-twice",
          "result=complete",
          "activity=retained",
          "INSTRUMENTATION_CODE: -1",
        ])
          assert.ok(log.includes(text), text)
        assert.deepEqual(
          observed,
          shade
            ? [
                "notification-prompt",
                "notification-granted",
                "control",
                "request",
                "shade-request",
                "tap",
                "switch",
                "finish",
                "shade-result",
                "return",
              ]
            : ["control", "request", "tap", "switch", "finish", "return"],
        )
        assert.equal(requested, 1)
        assert.equal(completed, 1)
        await Bun.write(
          join(dir, "verified.json"),
          JSON.stringify({ apk: device.digest, probe, observed, requested, completed, ...(shade ? { shade: true } : {}) }),
        )
      } finally {
        clearTimeout(timer)
      }
    } finally {
      adb("reverse", "--remove", remote)
    }
  } finally {
    try {
      if (shade) shell("cmd", "statusbar", "collapse")
    } finally {
      try {
        shell("input", "keyevent", "KEYCODE_WAKEUP")
      } finally {
        assert.match(adb("uninstall", name), /Success/)
      }
    }
  }
} finally {
  gates.request.resolve()
  gates.finish.resolve()
  gates.notification.resolve()
  await provider.stop(true)
  for (const path of ["lib", "assets", "classes", "dex"])
    rmSync(join(dir, path), { recursive: true, force: true })
}
