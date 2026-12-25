import assert from "node:assert/strict"
import { test } from "bun:test"
import { Effect } from "effect"
import { mobileTransport } from "../runtime/desktop-pty"
import { scratch } from "../scripts/tools"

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
