import assert from "node:assert/strict"
import { test } from "bun:test"
import { Effect } from "effect"
import { mobileTransport } from "../runtime/desktop-pty"
import { scratch } from "../scripts/tools"

const input = {
  op: "create_pty",
  id: 0,
  cwd: scratch,
  title: null,
  group_id: "test",
  cols: 4,
  rows: 4,
  data_base64: "",
  program: "test-pty",
  args: [],
}

// Replace spawn only for the synchronous create. Signal delivery and exit are separate,
// even on hosts where a real SIGTERM cannot be ignored.
function createPty(service: Effect.Success<ReturnType<typeof mobileTransport>>, ignoreTerm = false) {
  const exit = Promise.withResolvers<number>()
  const forced = Promise.withResolvers<void>()
  const signals: string[] = []
  let output!: (text: string) => void
  const original = Bun.spawn
  try {
    Object.assign(Bun, {
      spawn(_: string[], { terminal }: { terminal: { data(_: null, bytes: Uint8Array): void } }) {
        output = (text) => terminal.data(null, Buffer.from(text))
        return {
          pid: 1,
          exitCode: null,
          signalCode: null,
          exited: exit.promise,
          kill(signal = "SIGTERM") {
            signals.push(signal)
            if (signal === "SIGKILL") forced.resolve()
            else if (!ignoreTerm) exit.resolve(0)
          },
        }
      },
    })
    const created = Effect.runSync(service.request(input))
    assert.ok("process" in created && created.process)
    return { id: created.process.id, output, exit, forced: forced.promise, signals }
  } finally {
    Object.assign(Bun, { spawn: original })
  }
}

test("removed PTYs keep their slots until exit, even after forced termination", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* mobileTransport()
        const quick = createPty(service)
        yield* service.request({ ...input, op: "terminate", id: quick.id })
        yield* Effect.promise(() => quick.exit.promise)

        const stuck = createPty(service, true)
        for (let i = 1; i < 16; i++) createPty(service)
        yield* service.request({ ...input, op: "terminate", id: stuck.id })
        const list = yield* service.request({ ...input, op: "list" })
        assert.ok("processes" in list && list.processes?.length === 15)
        assert.deepEqual(stuck.signals, ["SIGTERM"])
        assert.throws(() => createPty(service), /Terminal limit reached/)
        yield* Effect.promise(() => stuck.forced)
        assert.deepEqual(quick.signals, ["SIGTERM"])
        assert.deepEqual(stuck.signals, ["SIGTERM", "SIGKILL"])
        assert.throws(() => createPty(service), /Terminal limit reached/)
        stuck.exit.resolve(137)
        yield* Effect.promise(() => stuck.exit.promise)
        createPty(service)
        assert.throws(() => createPty(service), /Terminal limit reached/)
      }),
    ),
  )
})

test("one requested row keeps the full PTY cursor, including simple wraps", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* mobileTransport()
        const term = createPty(service)
        const read = { ...input, id: term.id, op: "read_rows", rows: 1 }
        term.output("A\r\nB\r\nC\r\nD")
        const last = yield* service.request(read)
        assert.ok("lines" in last && "cursor_x" in last && "cursor_y" in last)
        assert.deepEqual(last.lines, ["D"])
        assert.deepEqual([last.cursor_x, last.cursor_y], [1, 3])
        term.output("\x1b[2J12345\r\nABCD")
        const edge = yield* service.request(read)
        assert.ok("cursor_x" in edge && "cursor_y" in edge)
        assert.deepEqual([edge.cursor_x, edge.cursor_y], [3, 2])
        term.output("E")
        const wrapped = yield* service.request(read)
        assert.ok("cursor_x" in wrapped && "cursor_y" in wrapped)
        assert.deepEqual([wrapped.cursor_x, wrapped.cursor_y], [1, 3])
      }),
    ),
  )
})

test("a late PTY attachment reports the offset of the retained output", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* mobileTransport()
        const input = {
          op: "create_pty",
          id: 0,
          cwd: scratch,
          title: null,
          group_id: "test",
          cols: 80,
          rows: 24,
          data_base64: "",
          program: process.execPath,
          args: [
            "--no-env-file",
            "--no-install",
            "-e",
            `
        process.stdin.once('data', () => {
          process.stdout.write('x'.repeat(300 * 1024) + 'end-marker\\n')
          process.stdin.pause()
        })`,
          ],
        }
        const created = yield* service.request(input)
        assert.ok("process" in created && created.process)
        const id = created.process.id
        const ended = Promise.withResolvers<void>()
        const client = {
          cursor: 0,
          attachmentID: "live",
          role: "observer" as const,
          onEvent() {},
          onEnd: () => ended.resolve(),
        }
        const gone = yield* service.subscribe(id, {
          ...client,
          attachmentID: "closed",
          onEnd() {
            throw Error("Subscriber already closed")
          },
        })
        gone.activate()
        const live = yield* service.subscribe(id, client)
        live.activate()
        const chunks: { type: "output"; start: number; end: number; data: Uint8Array }[] = []
        const late = yield* service.subscribe(id, {
          ...client,
          attachmentID: "late",
          onEvent(event) {
            if ("type" in event && event.type === "output") chunks.push(event as (typeof chunks)[number])
          },
        })
        yield* service.request({
          ...input,
          id,
          op: "input",
          data_base64: Buffer.from("go\r").toString("base64"),
        })
        yield* Effect.promise(() => ended.promise)
        late.activate()
        late.detach()
        assert.equal(chunks.length, 1)
        const chunk = chunks[0]
        assert.equal(chunk.data.length, 256 * 1024)
        assert.ok(chunk.end - late.replay.endOffset > chunk.data.length)
        assert.equal(chunk.start, chunk.end - chunk.data.length)
        assert.equal(chunk.start, created.process.output_head)
      }),
    ),
  )
}, 15000)
