// Serve a single disposable repository over loopback. No cloud provider, password or public listener.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { run, scratch } from "./tools"

export async function gitHTTPS(command: string[], home: string) {
  assert.match(home, /^\/data\/local\/tmp\/ocm\.[a-zA-Z0-9]+$/)
  const adb = (...args: string[]) => run([...command, ...args])
  const dir = mkdtempSync(join(scratch, "ocm-https-"))
  try {
    const git = process.env.OCM_GIT_ROOT ?? dirname(dirname(run(["where.exe", "git.exe"]).split(/\r?\n/)[0]))
    const openssl = process.env.OCM_OPENSSL ?? join(git, "usr/bin/openssl.exe")
    const now = Number(adb("shell", "date", "+%s"))
    assert.ok(Number.isSafeInteger(now) && now > 0)
    const date = (offset: number) =>
      new Date((now + offset) * 1000).toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"
    // Backdate only this throwaway test certificate to the emulator's virtual clock.
    run(
      [
        openssl,
        "req",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-sha256",
        "-x509",
        "-noenc",
        "-not_before",
        date(-3600),
        "-not_after",
        date(86400),
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
        "-keyout",
        "test-key.pem",
        "-out",
        "test.pem",
      ],
      dir,
    )
    const certificate = join(dir, "test.pem")
    adb("push", "-Z", certificate, `${home}/test.pem`)
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_TEMPLATE_DIR: "",
    }
    function local(args: string[], stdin?: Uint8Array) {
      const p = Bun.spawnSync(["git", ...args], { cwd: dir, env, stdin, timeout: 10000 })
      assert.ok(p.success, p.stderr.toString().slice(-300))
      return p.stdout
    }
    local(["init", "-b", "main", "demo"])
    await Bun.write(join(dir, "demo", "hello.txt"), "Тест HTTPS\n")
    local(["-C", "demo", "add", "hello.txt"])
    local([
      "-C",
      "demo",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "demo",
    ])
    const expected = local(["-C", "demo", "rev-parse", "HEAD"]).toString().trim()
    local(["clone", "--bare", "--no-local", "demo", "demo.git"])
    const calls: string[] = []
    let allowPush = false
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: Bun.file(join(dir, "test-key.pem")), cert: Bun.file(certificate) },
      async fetch(req) {
        const path = new URL(req.url)
        const service =
          req.method === "GET" ? path.searchParams.get("service") : path.pathname.split("/").pop()
        if (service !== "git-upload-pack" && !(allowPush && service === "git-receive-pack"))
          return new Response(null, { status: 404 })
        const command = service.slice(4)
        const headers = (kind: string) => ({
          "Content-Type": `application/x-${service}-${kind}`,
          "Cache-Control": "no-cache",
        })
        if (req.method === "GET" && path.pathname === "/demo.git/info/refs") {
          calls.push(`${command}:refs`)
          const refs = local([command, "--stateless-rpc", "--advertise-refs", "demo.git"])
          const line = `# service=${service}\n`
          const prefix = (line.length + 4).toString(16).padStart(4, "0")
          return new Response(Buffer.concat([Buffer.from(`${prefix}${line}0000`), refs]), {
            headers: headers("advertisement"),
          })
        }
        if (req.method === "POST" && path.pathname === `/demo.git/${service}`) {
          calls.push(`${command}:pack`)
          return new Response(
            new Uint8Array(
              local([command, "--stateless-rpc", "demo.git"], new Uint8Array(await req.arrayBuffer())),
            ),
            { headers: headers("result") },
          )
        }
        return new Response(null, { status: 404 })
      },
    })
    let port = ""
    try {
      port = adb("reverse", "tcp:0", `tcp:${server.port}`)
      assert.match(port, /^\d+$/)
      const url = `https://127.0.0.1:${port}/demo.git`
      async function client(...args: string[]) {
        const p = Bun.spawn(
          [
            ...command,
            "shell",
            "env",
            `HOME=${home}`,
            `PATH=${home}/bin:/system/bin`,
            `GIT_EXEC_PATH=${home}/bin`,
            "GIT_TEMPLATE_DIR=",
            "GIT_TERMINAL_PROMPT=0",
            "git",
            ...args,
          ],
          { stdout: "pipe", stderr: "pipe", timeout: 180000 },
        )
        const [code, out, err] = await Promise.all([
          p.exited,
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
        ])
        return { code, out: out.trim(), err }
      }
      const denied = await client("ls-remote", url)
      assert.notEqual(denied.code, 0)
      assert.match(denied.err, /certificat|verification/i)
      assert.equal(calls.length, 0)
      const copy = `${home}/https-copy`
      const trust = ["-c", `http.sslCAInfo=${home}/test.pem`]
      const cloned = await client(...trust, "clone", url, copy)
      assert.equal(cloned.code, 0, cloned.err)
      assert.ok(calls.includes("upload-pack:refs") && calls.includes("upload-pack:pack"))
      assert.equal((await client("-C", copy, "rev-parse", "HEAD")).out, expected)
      assert.equal(adb("shell", "cat", `${copy}/hello.txt`), "Тест HTTPS")
      const commit = await client(
        "-C",
        copy,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "android",
      )
      assert.equal(commit.code, 0, commit.err)
      const head = (await client("-C", copy, "rev-parse", "HEAD")).out
      assert.notEqual(head, expected)
      allowPush = true
      const pushed = await client(...trust, "-C", copy, "push", "origin", "HEAD:refs/heads/android")
      assert.equal(pushed.code, 0, pushed.err)
      assert.ok(calls.includes("receive-pack:refs") && calls.includes("receive-pack:pack"))
      assert.equal(local(["-C", "demo.git", "rev-parse", "refs/heads/android"]).toString().trim(), head)
      assert.equal(local(["-C", "demo.git", "rev-parse", "refs/heads/main"]).toString().trim(), expected)
      console.log(
        "Local HTTPS: untrusted certificate rejected; trusted Git clone, UTF-8 and push to a new branch verified",
      )
    } finally {
      server.stop(true)
      if (/^\d+$/.test(port)) adb("reverse", "--remove", `tcp:${port}`)
    }
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}
