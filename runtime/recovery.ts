import type { Bus } from "@opencode/core/bus"
import type { Database } from "@opencode/core/database/database"
import type { Job } from "@opencode/core/job"
import { SessionDoorbell } from "@opencode/core/session/doorbell"
import { SessionEvent } from "@opencode/core/session/event"
import type { SessionMessage } from "@opencode/core/session/message"
import type { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import type { SessionStore } from "@opencode/core/session/store"
import { and, desc, eq, isNull } from "drizzle-orm"
import { Effect } from "effect"
import { recoverTimers } from "./automation-recovery"
import { interruptedToolNotice as notice } from "./recovery-notice"

const error = {
  type: "aborted",
  message:
    "Результат действия неизвестен после перезапуска. Проверьте, что уже выполнено. Не повторяйте действие без подтверждения.",
}

type RecoveryEvent =
  | Bus.PublishInput<typeof SessionEvent.Tool.Failed>
  | Bus.PublishInput<typeof SessionEvent.Step.Failed>
  | Bus.PublishInput<typeof SessionEvent.Execution.Interrupted>

// Run under the service-owner lock, before OpenCode can turn an unfinished shell or
// execute call into a background job. Tool.Called is durable before local execution;
// `executed` distinguishes provider tools, not whether a local side effect happened.
export const parkInterruptedTools = Effect.fn("Mobile.parkInterruptedTools")(function* (
  db: Database.Interface["db"],
  store: SessionStore.Interface,
  bus: Bus.Interface,
  jobs: Job.Interface,
) {
  yield* recoverTimers(db)
  const claims = yield* store.listSuspended()
  if (!claims.length) return
  const pending = yield* jobs.pendingBackground
  for (const sessionID of claims) {
    // Teardown can publish Tool.Failed and Step.Failed without an idle event. A later model
    // change or text step must not hide that tool. Read only the current turn, with media
    // references instead of file bodies, in bounded pages through the legacy-aware store.
    const [idle] = yield* store
      .messagesWithRefs({ sessionID, type: "idle", order: "desc", limit: 1 })
      .pipe(Effect.orDie)
    let cursor: SessionMessage.ID | undefined = idle?.id
    const updates: RecoveryEvent[] = []
    let unknown = false
    for (;;) {
      const messages: SessionMessage.MediaInfo[] = yield* store
        .messagesWithRefs({
          sessionID,
          type: "assistant",
          order: "asc",
          limit: 16,
          cursor: cursor ? { direction: "next", id: cursor } : undefined,
        })
        .pipe(Effect.orDie)
      for (const message of messages) {
        if (message.type !== "assistant") continue
        const assistantMessageID = message.id
        for (const part of message.content) {
          if (part.type !== "tool") continue
          const state = part.state
          if (state.status === "error" && state.error.type === "aborted" && part.time.ran !== undefined)
            unknown = true
          if (state.status !== "running" && state.status !== "streaming") continue
          if (state.status === "running") unknown = true
          updates.push([
            SessionEvent.Tool.Failed,
            {
              sessionID,
              assistantMessageID,
              id: part.id,
              executed: part.executed === true,
              metadata: state.status === "running" ? state.metadata : undefined,
              error,
            },
          ])
        }
        if (message.time.completed === undefined)
          updates.push([SessionEvent.Step.Failed, { sessionID, assistantMessageID, error }])
      }
      if (messages.length < 16) break
      cursor = messages.at(-1)!.id
    }
    if (!unknown) continue

    // A crash during recovery must not leave a settled tool with a still-resumable claim.
    // Keep queued input intact but clear both the claim and any coalesced wake.
    const commit = () =>
      Effect.gen(function* () {
        yield* SessionDoorbell.abandon(db, sessionID)
        for (const { recovery, notificationID, status } of pending) {
          // A running subagent job can restart a child even without an execution claim.
          if (status === "running" && recovery.kind === "subagent" && recovery.childSessionID === sessionID)
            yield* jobs.recordSubagentReport({
              recovery,
              notificationID,
              status: "error",
              error: error.message,
            })
        }
      })
    updates.push([
      SessionEvent.Execution.Interrupted,
      { sessionID, reason: "superseded" },
      { metadata: { notice }, commit },
    ])
    const [first, ...rest] = updates
    yield* bus.publishAll([first, ...rest])
  }
})

// Parking clears the claim atomically with the notice. A new claim can already be
// draining a confirmed prompt while that notice is still the latest idle message.
export const parkedToolError = Effect.fn("Mobile.parkedToolError")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  if (process.env.OCM_RESUME_SESSIONS !== "1") return
  const row = yield* db
    .select({ data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .innerJoin(SessionTable, eq(SessionTable.id, SessionMessageTable.session_id))
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "idle"),
        isNull(SessionTable.time_suspended),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (row?.data.metadata?.notice === notice) return error
})

// A completed agent tears down its entire tree, including undelivered prompts
// in grandchildren. Check it before joining the wait and installing that cleanup.
export const parkedAgent = Effect.fn("Mobile.parkedAgent")(function* (
  db: Database.Interface["db"],
  child: SessionSchema.ID,
) {
  if (process.env.OCM_RESUME_SESSIONS !== "1") return
  const tree = new Set([child])
  for (const id of tree) {
    const problem = yield* parkedToolError(db, id)
    if (problem) return { id, problem }
    const children = yield* db.select({ id: SessionTable.id }).from(SessionTable)
      .where(eq(SessionTable.parent_id, id)).all().pipe(Effect.orDie)
    for (const entry of children) tree.add(entry.id)
  }
})

// A late background notification is not user confirmation. The next user prompt rings normally.
export const wakeAfterNotice = Effect.fn("Mobile.wakeAfterNotice")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  if (yield* parkedToolError(db, sessionID)) return
  yield* SessionDoorbell.ring(db, sessionID)
})
