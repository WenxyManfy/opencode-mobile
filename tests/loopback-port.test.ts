import { expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ServeError } from "effect/http/HttpServerError"
import { bindLoopbackPort } from "../runtime/loopback-port"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { launch } from "../scripts/service"
import { work } from "../scripts/tools"
import { auth } from "./chat-client"


const loopback = "127.0.0.1"
const saved = 23456
const actual = 34567
const collision = Object.assign(new Error("synthetic bind conflict"), { code: "EADDRINUSE" })

function fixture(failures: readonly Cause.Cause<unknown>[], hostname = loopback, port = saved) {
  const calls: [string, number][] = []
  const sequence: string[] = []
  const program = bindLoopbackPort(hostname, port, (host, requested) =>
    Effect.suspend(() => {
      const failure = failures[calls.length]
      calls.push([host, requested])
      sequence.push(`bind:${requested}`)
      return failure
        ? Effect.failCause(failure).pipe(Effect.onError(() => Effect.sync(() => sequence.push("closed"))))
        : Effect.succeed({ port: requested || actual })
    }),
  ).pipe(Effect.tap(() => Effect.sync(() => sequence.push("lifecycle"))))
  return { calls, sequence, program }
}

test("available saved loopback port is preserved without a second bind", async () => {
  const { calls, sequence, program } = fixture([])
  expect(await Effect.runPromise(program)).toEqual({ port: saved })
  expect(calls).toEqual([[loopback, saved]])
  expect(sequence).toEqual([`bind:${saved}`, "lifecycle"])
})

test("confirmed direct defect and typed ServeError retry once on ephemeral loopback", async () => {
  for (const cause of [Cause.die(collision), Cause.fail(new ServeError({ cause: collision }))]) {
    const { calls, sequence, program } = fixture([cause])
    expect(await Effect.runPromise(program)).toEqual({ port: actual })
    expect(calls).toEqual([[loopback, saved], [loopback, 0]])
    expect(sequence).toEqual([`bind:${saved}`, "closed", "bind:0", "lifecycle"])
  }
})

test("a second bind conflict is returned rather than retried again", async () => {
  const { calls, sequence, program } = fixture([Cause.die(collision), Cause.die(collision)])
  expect(Exit.isFailure(await Effect.runPromiseExit(program))).toBe(true)
  expect(calls).toEqual([[loopback, saved], [loopback, 0]])
  expect(sequence).toEqual([`bind:${saved}`, "closed", "bind:0", "closed"])
})

test("unrelated failures, misleading messages and composite causes are not retried", async () => {
  const unrelated = Object.assign(new Error("synthetic permission denial"), { code: "EACCES" })
  for (const cause of [
    Cause.die(unrelated),
    Cause.fail(new ServeError({ cause: unrelated })),
    Cause.die(new Error("EADDRINUSE")),
    Cause.die(new Error("unexpected", { cause: collision })),
    Cause.combine(Cause.die(collision), Cause.fail(unrelated)),
    Cause.interrupt(),
  ]) {
    const { calls, sequence, program } = fixture([cause])
    expect(Exit.isFailure(await Effect.runPromiseExit(program))).toBe(true)
    expect(calls).toEqual([[loopback, saved]])
    expect(sequence).not.toContain("lifecycle")
  }
})

test("ephemeral requests and non-loopback hosts are never redirected", async () => {
  for (const [hostname, port] of [[loopback, 0], ["0.0.0.0", saved], [loopback, -1]] as const) {
    const { calls, sequence, program } = fixture([Cause.die(collision)], hostname, port)
    expect(Exit.isFailure(await Effect.runPromiseExit(program))).toBe(true)
    expect(calls).toEqual([[hostname, port]])
    expect(sequence).not.toContain("lifecycle")
  }
})

test("bundled service binds a fresh private endpoint without disturbing an occupied saved loopback port", async () => {
  // A synthetic occupant with a kernel-chosen port and a fresh fixture profile
  // under the F checkout's build directory. Never probe or use another app's port.
  const home = mkdtempSync(join(work, "test-loopback-"))
  const key = randomBytes(32)
  try {
    const sentinel = "synthetic loopback occupant"
    const occupant = Bun.serve({
      hostname: loopback,
      port: 0,
      reusePort: false,
      fetch: () => new Response(sentinel),
    })
    try {
      const occupied = occupant.port
      if (!occupied) throw Error("Synthetic occupant did not receive a port")
      const occupiedURL = `http://${loopback}:${occupied}`
      const get = (url: string, headers?: Record<string, string>) =>
        fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) })
      const api = await launch(home, occupied, true, key)
      try {
        expect(new URL(api.url).hostname).toBe(loopback)
        expect(api.url).not.toBe(occupiedURL)
        expect(await (await get(occupiedURL)).text()).toBe(sentinel)
        const anonymous = await get(`${api.url}/api/session`)
        expect(anonymous.status).toBe(401)
        await anonymous.arrayBuffer()
        const authorized = await get(`${api.url}/api/session`, auth(api))
        expect(authorized.status).toBe(200)
        expect((await authorized.json()).data).toEqual([])
        expect(await (await get(occupiedURL)).text()).toBe(sentinel)
      } finally {
        await api.close()
      }
    } finally {
      await occupant.stop(true)
    }
  } finally {
    key.fill(0)
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
