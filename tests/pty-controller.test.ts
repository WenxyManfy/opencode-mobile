import assert from "node:assert/strict"
import { test } from "bun:test"
import { Effect } from "effect"
import { mobileTransport } from "../runtime/desktop-pty"

// No actual shell, PTY, server, network or filesystem data. The same transport
// request/subscribe/activate contract is exercised with a synchronous spawn seam.
const input = {
  op: "create_pty",
  id: 0,
  cwd: "synthetic-project",
  title: null,
  group_id: "controller-regression",
  cols: 80,
  rows: 24,
  data_base64: "",
  program: "never-executed",
  args: [],
}

type Service = Effect.Success<ReturnType<typeof mobileTransport>>
type Event = { type: string; attachmentID?: string | null; generation?: number; data?: Uint8Array; start?: number; end?: number }
function make(service: Service) {
  const exit = Promise.withResolvers<number>()
  const writes: string[] = []
  const sizes: [number, number][] = []
  let output!: (value: string) => void
  const original = Bun.spawn
  const terminal = {
    closed: false,
    write(value: Uint8Array) { writes.push(Buffer.from(value).toString()) },
    resize(cols: number, rows: number) { sizes.push([cols, rows]) },
    close() { terminal.closed = true },
  }
  let id: number
  try {
    Object.assign(Bun, {
      spawn(_: string[], { terminal: options }: { terminal: { data(_: null, bytes: Uint8Array): void } }) {
        output = (text) => options.data(null, Buffer.from(text))
        return {
          pid: 1,
          exitCode: null,
          signalCode: null,
          exited: exit.promise,
          terminal,
          kill() { exit.resolve(0) },
        }
      },
    })
    const created = Effect.runSync(service.request(input))
    assert.ok("process" in created && created.process)
    id = created.process.id
  } finally {
    Object.assign(Bun, { spawn: original })
  }
  function request(op: string, attachmentID?: string, value = "", cols = input.cols, rows = input.rows) {
    return Effect.runSync(service.request({
      ...input, id, op, attachment_id: attachmentID, cols, rows,
      data_base64: Buffer.from(value).toString("base64"),
    }))
  }
  function subscribe(attachmentID: string, role: "controller" | "observer", opts: {
    takeover?: boolean
    activate?: boolean
    onEvent?: (event: Event) => void
  } = {}) {
    const events: Event[] = []
    let ended = 0
    const handle = Effect.runSync(service.subscribe(id, {
      cursor: 0,
      attachmentID,
      role,
      takeover: opts.takeover,
      onEvent(event) {
        const value = event as Event
        events.push(value)
        opts.onEvent?.(value)
      },
      onEnd() { ended++ },
    }))
    if (opts.activate !== false) handle.activate()
    return {
      ...handle, events, ended: () => ended,
      changes: () => events.filter((e) => e.type === "controller_changed")
        .map((e) => [e.attachmentID, e.generation]),
    }
  }
  return { request, subscribe, output, writes, sizes, exit }
}
type Fixture = ReturnType<typeof make>
function run(check: (term: Fixture) => void | Promise<void>) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* mobileTransport()
    const term = make(service)
    yield* Effect.promise(async () => { await check(term) })
  })))
}

test("controller disconnect promotes the most recent previously controlling live subscriber", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller")
    const b = term.subscribe("b", "observer")
    const c = term.subscribe("c", "observer")
    assert.equal(a.role, "controller")
    assert.equal(b.role, "observer")
    assert.equal(a.generation, 1)
    assert.throws(() => term.subscribe("conflict", "controller"), /already has a controller/)
    assert.throws(() => term.request("resize", "b", "", 81, 24), /Inactive terminal attachment/)
    assert.throws(() => term.request("input", undefined, "bypass"), /requires active controller/)
    assert.deepEqual(term.writes, [])
    assert.deepEqual(term.sizes, [])

    // The pinned desktop protocol promotes on explicit control/input
    // interaction, not passive resize. A prior controller is retained for
    // deterministic fallback.
    term.request("control", "b")
    term.request("control", "a")
    a.detach()
    assert.deepEqual(c.changes(), [["b", 2], ["a", 3], ["b", 4]])
    term.request("input", "b", "promoted")
    assert.deepEqual(term.writes, ["promoted"])
    assert.throws(() => term.request("resize", "c", "", 81, 25), /Inactive terminal attachment/)
    assert.throws(() => term.request("input", "a", "stale"), /detached/)
    b.detach()
    assert.deepEqual(c.changes(), [["b", 2], ["a", 3], ["b", 4], ["c", 5]])
    term.request("input", "c", "fallback")
    c.detach()
    // No recipient for the null event, but generation still advances.
    const d = term.subscribe("d", "observer")
    assert.equal(d.generation, 6)
    assert.equal(d.role, "observer")
    term.request("input", undefined, "no-controller")
    assert.deepEqual(term.writes, ["promoted", "fallback", "no-controller"])
  })
})

test("duplicate IDs and stale detach/activate cannot steal or clear a current controller", async () => {
  await run((term) => {
    const old = term.subscribe("same", "controller", { activate: false })
    assert.throws(() => term.subscribe("same", "observer"), /already subscribed/)
    old.detach()
    old.activate()
    assert.throws(() => term.request("input", "same", "stale"), /detached/)
    const current = term.subscribe("same", "controller")
    assert.equal(current.generation, 3)
    assert.throws(() => term.subscribe("same", "controller", { takeover: true }), /already subscribed/)
    // Old callbacks share an ID but no longer own the live record.
    old.detach()
    old.activate()
    term.request("input", "same", "current")
    assert.deepEqual(term.writes, ["current"])
    assert.deepEqual(old.events, [])
    const next = term.subscribe("next", "controller", { takeover: true })
    assert.equal(next.role, "controller")
    assert.deepEqual(current.changes(), [["next", 4]])
    assert.throws(() => term.request("resize", "same", "", 81, 24), /Inactive terminal attachment/)
    next.detach()
    assert.deepEqual(current.changes(), [["next", 4], ["same", 5]])
    term.request("input", "same", "returned")
    assert.deepEqual(term.writes, ["current", "returned"])
  })
})

test("failed output delivery removes all failed subscribers before one promotion", async () => {
  await run((term) => {
    const fail = (event: Event) => {
      if (event.type === "output") throw Error("socket closed")
    }
    const a = term.subscribe("a", "controller", { onEvent: fail })
    const b = term.subscribe("b", "observer", { onEvent: fail })
    const c = term.subscribe("c", "observer")
    term.output("hello")
    assert.deepEqual(c.events.map((e) => e.type), ["output", "controller_changed"])
    assert.deepEqual(c.changes(), [["c", 2]])
    assert.equal(a.ended(), 1)
    assert.equal(b.ended(), 1)
    for (const id of ["a", "b"]) assert.throws(() => term.request("input", id, "stale"), /detached/)
    a.detach()
    b.detach()
    term.request("input", "c", "still-live")
    assert.deepEqual(c.changes(), [["c", 2]])
    assert.deepEqual(term.writes, ["still-live"])
  })
})

test("promotion delivery failure cannot send pending bytes for the disconnected claimant", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller")
    const b = term.subscribe("b", "observer", {
      onEvent(event) {
        if (event.type === "controller_changed" && event.attachmentID === "b") throw Error("closed")
      },
    })
    const c = term.subscribe("c", "observer")
    assert.throws(() => term.request("input", "b", "not-sent"), /Inactive terminal attachment/)
    assert.equal(b.ended(), 1)
    assert.deepEqual(c.changes(), [["b", 2], ["a", 3]])
    assert.deepEqual(term.writes, [])
    term.request("input", "a", "live")
    assert.deepEqual(a.changes(), [["b", 2], ["a", 3]])
    assert.deepEqual(term.writes, ["live"])
  })
})

test("disconnect during resize notification invalidates input before writing bytes", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", {
      onEvent(event) {
        if (event.type === "resized") a.detach()
      },
    })
    const b = term.subscribe("b", "observer")
    assert.throws(() => term.request("input", "a", "must-not-write", 81, 24), /Inactive terminal attachment/)
    assert.deepEqual(term.sizes, [[81, 24]])
    assert.deepEqual(term.writes, [])
    assert.deepEqual(b.changes(), [["b", 2]])
    term.request("input", "b", "current", 81, 24)
    assert.deepEqual(term.writes, ["current"])
  })
})

test("reentrant detach during controller_changed preserves ordering and prohibits nested input", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller")
    const c = term.subscribe("c", "observer")
    const b = term.subscribe("b", "observer", {
      onEvent(event) {
        if (event.type === "controller_changed" && event.attachmentID === "b") {
          assert.throws(() => term.request("input", "b", "nested"), /event delivery in progress/)
          b.detach()
        }
      },
    })
    // B is the most recently attached equally eligible observer. B then
    // detaches while its promotion is being delivered. C sees ordered changes.
    a.detach()
    assert.deepEqual(c.changes(), [["b", 2], ["c", 3]])
    assert.deepEqual(term.writes, [])
    term.request("input", "c", "surviving")
    assert.deepEqual(term.writes, ["surviving"])
    b.detach()
    assert.deepEqual(c.changes(), [["b", 2], ["c", 3]])
  })
})

test("detach inside replay activation does not resurrect its reservation", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", {
      activate: false,
      onEvent(event) {
        if (event.type === "output") a.detach()
      },
    })
    term.output("between subscribe and activate")
    a.activate()
    assert.equal(a.events.length, 1)
    assert.throws(() => term.request("input", "a", "stale"), /detached/)
    const b = term.subscribe("b", "controller")
    assert.equal(b.generation, 3)
    a.activate()
    a.detach()
    assert.equal(a.events.length, 1)
    term.request("input", "b", "new")
    assert.deepEqual(term.writes, ["new"])
  })
})


test("reentrant or repeated replay activation is not a second subscription", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", {
      activate: false,
      onEvent(event) {
        if (event.type === "output") a.activate()
      },
    })
    term.output("between subscribe and activate")
    a.activate()
    a.activate()
    assert.equal(a.events.length, 1)
    term.request("input", "a", "once")
    assert.deepEqual(term.writes, ["once"])
  })
})

test("pending replay subscriber catches up with the current controller before becoming live", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", { activate: false })
    const b = term.subscribe("b", "observer")
    assert.equal(a.generation, 1)
    // Explicit user input is an ordered promotion and write, per desktop.
    term.request("input", "b", "interaction")
    assert.deepEqual(term.writes, ["interaction"])
    assert.deepEqual(b.changes(), [["b", 2]])
    assert.deepEqual(a.events, [])
    a.activate()
    assert.deepEqual(a.changes(), [["b", 2]])
    assert.throws(() => term.request("resize", "a", "", 81, 24), /Inactive terminal attachment/)
    term.request("input", "b", "still-current")
    assert.deepEqual(term.writes, ["interaction", "still-current"])
    a.activate()
    assert.deepEqual(a.changes(), [["b", 2]])
  })
})

test("activation controller catch-up rejects reentrant input and resize", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", {
      activate: false,
      onEvent(event) {
        if (event.type === "controller_changed") {
          assert.throws(() => term.request("input", "a", "nested-activation"), /event delivery in progress/)
          assert.throws(() => term.request("resize", "a", "", 81, 24), /event delivery in progress/)
        }
      },
    })
    const b = term.subscribe("b", "observer")
    term.request("control", "b")
    a.activate()
    assert.deepEqual(a.changes(), [["b", 2]])
    assert.deepEqual(term.writes, [])
    assert.deepEqual(term.sizes, [])
    term.request("input", "b", "current")
    assert.deepEqual(term.writes, ["current"])
  })
})

function outputs(events: Event[]) {
  return events.filter((e) => e.type === "output").map((e) => ({
    data: Buffer.from(e.data!).toString(),
    start: e.start,
    end: e.end,
  }))
}

test("reentered PTY output during replay follows the retained delta exactly once", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller")
    const b = term.subscribe("b", "observer", {
      activate: false,
      onEvent(event) {
        if (event.type === "output" && Buffer.from(event.data!).toString() === "first")
          term.output("second")
      },
    })
    term.output("first")
    b.activate()
    term.output("third")
    const expected = [
      { data: "first", start: 0, end: 5 },
      { data: "second", start: 5, end: 11 },
      { data: "third", start: 11, end: 16 },
    ]
    assert.deepEqual(outputs(a.events), expected)
    assert.deepEqual(outputs(b.events), expected)
  })
})

test("activating after a broadcast is already queued does not duplicate its bytes", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", {
      onEvent(event) {
        if (event.type === "output" && Buffer.from(event.data!).toString() === "first") {
          // B was not active when the second broadcast was queued.
          term.output("second")
          b.activate()
          term.output("third")
        }
      },
    })
    const b = term.subscribe("b", "observer", { activate: false })
    term.output("first")
    assert.deepEqual(outputs(a.events), [
      { data: "first", start: 0, end: 5 },
      { data: "second", start: 5, end: 11 },
      { data: "third", start: 11, end: 16 },
    ])
    // The single targeted catch-up contains both prior chunks, then only
    // broadcasts whose recipient snapshot included B.
    assert.deepEqual(outputs(b.events), [
      { data: "firstsecond", start: 0, end: 11 },
      { data: "third", start: 11, end: 16 },
    ])
  })
})

test("ordinary maximum retained catch-up remains bounded and is not sent to another attachment", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller")
    const b = term.subscribe("b", "observer", { activate: false })
    const body = "x".repeat(300 * 1024)
    term.output(body)
    b.activate()
    assert.equal(outputs(a.events).length, 1)
    assert.equal(outputs(a.events)[0].data.length, body.length)
    const retained = outputs(b.events)
    assert.deepEqual(retained.map(({ data, start, end }) => [data.length, start, end]),
      [[256 * 1024, body.length - 256 * 1024, body.length]])
    assert.equal(retained[0].data, body.slice(-256 * 1024))
    assert.equal(a.ended(), 0)
    assert.equal(b.ended(), 0)
  })
})

test("reentrant event backlog overflow closes all affected subscriptions rather than silently dropping live bytes", async () => {
  await run((term) => {
    const a = term.subscribe("a", "controller", {
      onEvent(event) {
        if (event.type === "output" && Buffer.from(event.data!).toString() === "trigger") {
          for (let i = 0; i < 80; i++) term.output("x")
        }
      },
    })
    const b = term.subscribe("b", "observer")
    const pending = term.subscribe("pending", "observer", { activate: false })
    term.output("trigger")
    assert.equal(a.ended(), 1)
    assert.equal(b.ended(), 1)
    assert.equal(pending.ended(), 1)
    for (const id of ["a", "b", "pending"]) assert.throws(() => term.request("input", id, "stale"), /detached/)
    pending.activate()
    assert.deepEqual(pending.events, [])
    const reopened = term.subscribe("fresh", "controller")
    assert.equal(reopened.generation, 3)
    const replay = Buffer.from(reopened.replay.data).toString()
    assert.ok(replay.startsWith("trigger") && replay.length > 64)
    assert.equal(replay.length, reopened.replay.endOffset)
    term.output("after")
    assert.deepEqual(outputs(reopened.events), [{ data: "after", start: replay.length, end: replay.length + 5 }])
    term.request("input", "fresh", "live")
    assert.deepEqual(term.writes, ["live"])
  })
})

test("reentrant payload limit fails closed even with few large queued events", async () => {
  await run((term) => {
    const body = "z".repeat(1024 * 1024 + 1)
    const a = term.subscribe("a", "controller", {
      onEvent(event) {
        if (event.type === "output" && Buffer.from(event.data!).toString() === "trigger") {
          term.output(body)
          term.output(body)
        }
      },
    })
    const b = term.subscribe("b", "observer")
    term.output("trigger")
    assert.equal(a.ended(), 1)
    assert.equal(b.ended(), 1)
    const reopened = term.subscribe("fresh", "controller")
    assert.equal(reopened.replay.truncated, true)
    assert.equal(reopened.replay.data.length, 256 * 1024)
    assert.equal(Buffer.from(reopened.replay.data).toString(), "z".repeat(256 * 1024))
    term.request("input", "fresh", "live")
    assert.deepEqual(term.writes, ["live"])
  })
})

test("pending replay activation after exit delivers retained output and one final exit", async () => {
  await run(async (term) => {
    const a = term.subscribe("a", "controller")
    const b = term.subscribe("b", "observer", { activate: false })
    term.output("final")
    term.exit.resolve(0)
    await term.exit.promise
    await Promise.resolve()
    assert.equal(a.ended(), 1)
    assert.equal(b.ended(), 0)
    b.activate()
    b.activate()
    assert.deepEqual(b.events.map((e) => e.type), ["output", "exited"])
    assert.deepEqual(outputs(b.events), [{ data: "final", start: 0, end: 5 }])
    assert.equal(b.ended(), 1)
    assert.throws(() => term.request("input", "b", "stale"), /exited/)
  })
})
