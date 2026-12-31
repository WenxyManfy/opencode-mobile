import type { Bus } from "@opencode/core/bus"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import type { Job } from "@opencode/core/job"
import type { Session } from "@opencode/core/session"
import { SessionBackground } from "@opencode/core/session/background"
import { Automation } from "@opencode/schema/automation"
import { Form } from "@opencode/schema/form"
import { Event as JobEvent } from "@opencode/schema/job"
import { Permission } from "@opencode/schema/permission"
import { SessionEvent } from "@opencode/schema/session-event"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { DateTime, Effect, Option, Stream } from "effect"
import { interruptedToolNotice } from "./recovery-notice"

type Signal = "running" | "holding" | "background" | "waiting" | "question" | "done" | "failed" | "stopped" | "seen"
type Emit = (signal: Signal, session: string) => void

// Track concurrent questions separately. Answering one must not dismiss another.
// Only a state and a local session identifier may cross the launcher pipe.
export function taskState(emit: Emit) {
  type Prompt = "waiting" | "question"
  type Task = { phase: "running" | "holding" | "background" | "stopped"; prompts: Map<string, Prompt> }
  const sessions = new Map<string, Task>()
  // Any durably failed root can fail during cold startup with no in-memory Running
  // event (e.g. exhausted recovery). Deduplicate failures until its next execution.
  const failedNotices = new Set<string>()
  const current = (task: Task): Signal => {
    let state: Signal = task.phase
    for (const prompt of task.prompts.values()) state = prompt
    return state
  }
  return (id: string, signal: Signal | "answered" | "reported", request?: string) => {
    if (!/^ses_[A-Za-z0-9_-]{1,128}$/.test(id)) return
    if (signal === "failed") {
      if (failedNotices.has(id)) return
      failedNotices.add(id)
      if (failedNotices.size > 128) failedNotices.delete(failedNotices.values().next().value!)
      sessions.delete(id)
      emit("failed", id)
      return
    }
    if (signal === "running") failedNotices.delete(id)
    const task: Task = sessions.get(id) ?? { phase: "stopped", prompts: new Map() }
    const before = current(task)
    if (signal === "running" || signal === "holding" || signal === "background") {
      const wasHolding = task.phase === "holding" || task.phase === "background"
      task.phase = signal
      if (signal !== "running" && !wasHolding) task.prompts.clear()
    } else if (signal === "reported") {
      if (task.phase !== "holding" && task.phase !== "background") return
      task.phase = "stopped"
    } else if (signal === "waiting" || signal === "question") {
      if (!request) return
      task.prompts.set(request, signal)
    } else if (signal === "answered") {
      if (!request || !task.prompts.delete(request)) return
    } else if (signal === "seen") {
      if (!sessions.has(id)) emit("seen", id)
      return
    } else {
      if (sessions.delete(id) || signal === "stopped") emit(signal, id)
      return
    }
    const after = current(task)
    if (after === "stopped") sessions.delete(id)
    else sessions.set(id, task)
    if (after !== before) emit(after, id)
  }
}

// Recovery can start before the launcher has read OCM_READY. Hold only the latest
// state of each session until the handshake is complete, never event payloads.
let queued: Map<string, Signal> | undefined = new Map()
function send(signal: Signal, session: string) {
  if (queued) queued.set(session, signal)
  else process.stdout.write(`OCM_TASK ${signal} ${session}\n`)
}
export function taskPipeReady() {
  const startup = queued
  queued = undefined
  startup?.forEach(send)
}

// A running subagent Job can be only a report waiting for a manually parked
// inbox. Real background work under that child must still keep the FGS available.
export const reportHoldState = Effect.fnUntraced(function* (
  id: Session.ID,
  live: readonly Job.Recovery[],
  store: SessionBackground.Lookup,
) {
  if (!live.some((job) => job.kind === "subagent" && job.childSessionID === id)) return "stopped" as const
  const background = live.filter((job) =>
    job.kind !== "subagent" && !(job.kind === "shell" && ShellPersistent.isMarked(job)),
  )
  const work = yield* SessionBackground.outstanding({ runningBackground: Effect.succeed(background) }, store, id)
  return work.length > 0 ? "background" as const : "holding" as const
})

export function watchTasks(bus: Bus.Interface, sessions: Session.Interface, jobs: Job.Interface) {
  const update = taskState(send)
  const store = {
    get: (id: Session.ID) => sessions.get(id).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
  }
  const heldReports = new Set<Session.ID>()
  const refreshReports = Effect.fnUntraced(function* () {
    if (heldReports.size === 0) return
    const live = yield* jobs.runningBackground
    for (const id of heldReports) {
      const state = yield* reportHoldState(id, live, store)
      if (state === "stopped") {
        heldReports.delete(id)
        update(id, "reported")
      } else update(id, state)
    }
  })
  // Match Desktop's completion policy, including sessions restored before this subscription.
  // A child can be idle while its report waits for background work. Keep the service
  // available without a CPU lock until the job ends or the child takes another turn.
  const finish = Effect.fnUntraced(function* (id: Session.ID, success: boolean) {
    const session = yield* store.get(id)
    heldReports.delete(id)
    if (!session) return update(id, "stopped")
    if (session.parentID) {
      const state = success ? yield* reportHoldState(id, yield* jobs.runningBackground, store) : "stopped"
      if (state !== "stopped") heldReports.add(id)
      return update(id, state)
    }
    if (success) {
      // The generic outstanding list synthesizes subagent entries for active
      // descendants, including independent automation/Code Mode children. Those
      // do not send a report. A genuine running Job still appears independently
      // in outstanding(), and a normal reporting child is still tracked.
      const reporting = new Set<Session.ID>()
      for (const activeID of yield* sessions.active) {
        if (Automation.isRunSession(activeID)) continue
        if (CodeModeAgents.sessionMarker(activeID, (yield* store.get(activeID))?.metadata)) continue
        reporting.add(activeID)
      }
      const work = yield* SessionBackground.outstanding(jobs, store, id, reporting)
      if (work.some((item) => item.kind === "subagent" && item.sessionID === id)) return update(id, "stopped")
    }
    update(id, success ? "done" : "failed")
  })
  return bus
    .subscribe([
      JobEvent.Updated,
      SessionEvent.Execution.Started,
      SessionEvent.Execution.Succeeded,
      SessionEvent.Execution.Failed,
      SessionEvent.Execution.Interrupted,
      SessionEvent.Deleted,
      SessionEvent.Viewed,
      Permission.Event.Asked,
      Permission.Event.Replied,
      Form.Event.Created,
      Form.Event.Replied,
      Form.Event.Cancelled,
    ])
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "experimental.job.updated") return yield* refreshReports()
          if (event.type === "form.created")
            return update(event.data.form.sessionID, "question", event.data.form.id)
          const id = event.data.sessionID
          switch (event.type) {
            case "session.execution.started":
              heldReports.delete(event.data.sessionID)
              return update(id, "running")
            case "session.execution.succeeded":
            case "session.execution.failed":
              return yield* finish(event.data.sessionID, event.type === "session.execution.succeeded").pipe(
                Effect.catchCause(() => Effect.sync(() => update(id, "stopped"))),
              )
            case "session.execution.interrupted":
              heldReports.delete(event.data.sessionID)
              // A user interruption or normal shutdown is not a failed task. Only the
              // durable local recovery notice means an unknown, potentially applied side effect.
              if (event.metadata?.notice === interruptedToolNotice)
                return yield* finish(event.data.sessionID, false).pipe(
                  Effect.catchCause(() => Effect.sync(() => update(id, "stopped"))),
                )
              return update(id, "stopped")
            case "session.deleted":
              heldReports.delete(event.data.sessionID)
              return update(id, "stopped")
            case "session.viewed": {
              // An earlier idle receipt may arrive after a new turn completes.
              // Only acknowledging the current projected idle can clear its notice.
              const idle = (yield* store.get(event.data.sessionID))?.time.idle
              if (idle === undefined || event.data.idle < DateTime.toEpochMillis(idle)) return
              return update(id, "seen")
            }
            case "permission.asked":
              return update(id, "waiting", event.data.id)
            case "permission.replied":
              return update(id, "answered", event.data.requestID)
            case "form.replied":
            case "form.cancelled":
              return update(id, "answered", event.data.id)
          }
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
}
