import { isDeepStrictEqual } from "node:util"
import { AutomationLifecycle } from "@opencode/core/automation/lifecycle"
import { AutomationTable } from "@opencode/core/automation/sql"
import type { Database } from "@opencode/core/database/database"
import type { LeaderLease } from "@opencode/core/kv/lease"
import { KVTable } from "@opencode/core/kv/sql"
import { Automation } from "@opencode/schema/automation"
import { and, eq, gte, lt, sql } from "drizzle-orm"
import { Clock, Effect, Result, Schema } from "effect"

type DB = Database.Interface["db"]
type Transaction = Parameters<Parameters<DB["transaction"]>[0]>[0]
const prefix = "ocm:timer:1:"
const tokens = new WeakMap<AutomationLifecycle.Run, string>()
const marker = Schema.decodeUnknownResult(Schema.Struct({
  id: Automation.ID,
  token: Schema.String,
  count: Schema.Number,
  due: Schema.Number,
  started: Schema.Number,
  trigger: AutomationLifecycle.TimerTrigger,
}))

// The scheduler lease only identifies a live scheduler. It says nothing about
// an external action that already ran when that scheduler disappeared. Persist
// the slot before dispatch; never hold a database lock across an external call.
export const beginTimer = Effect.fn("Mobile.beginTimer")(function* (
  db: DB, lease: LeaderLease.Interface, record: AutomationLifecycle.Record, run: AutomationLifecycle.Run,
) {
  if (process.env.OCM_RESUME_SESSIONS !== "1" || run.claim._tag !== "Scheduled") return true
  const due = run.due
  if (due === undefined || record.schedule._tag !== "Timer") return false
  const trigger = record.schedule.trigger
  const token = crypto.randomUUID()
  const saved = yield* db.transaction((tx) => Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    if (!(yield* lease.claim(started))) return false
    const row = yield* tx.select().from(AutomationTable).where(eq(AutomationTable.id, record.id)).get()
    if (!row) return false
    const current = AutomationLifecycle.decode(row)
    if (Result.isFailure(current) || !isDeepStrictEqual(current.success, record)) return false
    const entry = yield* tx.insert(KVTable).values({
      key: prefix + record.id,
      value: { id: record.id, token, count: run.runCount, due, started, trigger },
      time_created: started,
      time_updated: started,
    }).onConflictDoNothing().returning({ key: KVTable.key }).get()
    return entry !== undefined
  })).pipe(Effect.orDie)
  if (saved) tokens.set(run, token)
  return saved
})

function settle(current: AutomationLifecycle.Record, run: AutomationLifecycle.Run, outcome: AutomationLifecycle.Outcome) {
  const next = AutomationLifecycle.settle(current, run, outcome)
  // An edit (including pause/resume) may already have moved the schedule.
  // Reserve the old run number without consuming the new slot.
  if (next && (!isDeepStrictEqual(current.schedule.trigger, run.trigger) ||
    (!outcome.done && AutomationLifecycle.nextDue(current.schedule) !== run.due)))
    return { ...next, schedule: current.schedule }
  return next
}

// Called inside the upstream transition transaction. If its UPDATE is rolled
// back, the marker also survives. Only the run which armed it may settle it.
export const finishTimer = Effect.fn("Mobile.finishTimer")(function* (
  tx: Transaction, current: AutomationLifecycle.Record, run: AutomationLifecycle.Run, outcome: AutomationLifecycle.Outcome,
) {
  const token = tokens.get(run)
  if (!token) return AutomationLifecycle.settle(current, run, outcome)
  const next = settle(current, run, outcome)
  // A paused timer ignores a known failure. Its marker still has to be
  // retired, otherwise a rejected manual run or a restart would count it.
  const removed = yield* tx.delete(KVTable).where(and(
    eq(KVTable.key, prefix + current.id), sql`json_extract(${KVTable.value}, '$.token') = ${token}`,
  )).returning({ key: KVTable.key }).get().pipe(Effect.orDie)
  if (removed) return next
})

// At startup the service-owner lock excludes a live predecessor. During normal
// operation only the scheduler's exclusive path for this ID may reconcile it.
export const recoverTimers = Effect.fn("Mobile.recoverTimers")(function* (db: DB, id?: Automation.ID) {
  if (process.env.OCM_RESUME_SESSIONS !== "1") return
  yield* db.transaction((tx) => Effect.gen(function* () {
    const entries = yield* tx.select().from(KVTable).where(id ? eq(KVTable.key, prefix + id) :
      and(gte(KVTable.key, prefix), lt(KVTable.key, "ocm:timer:1;"))).all()
    for (const entry of entries) {
      const decoded = marker(entry.value)
      if (Result.isFailure(decoded) || entry.key !== prefix + decoded.success.id) continue
      const slot = decoded.success
      const row = yield* tx.select().from(AutomationTable).where(eq(AutomationTable.id, slot.id)).get()
      if (row && row.run_count === slot.count && row.status !== "done") {
        const record = AutomationLifecycle.decode(row)
        if (Result.isFailure(record)) continue
        const now = yield* Clock.currentTimeMillis
        const next = settle(record.success, {
          claim: AutomationLifecycle.ScheduledRun.make({ now: slot.started }),
          runCount: slot.count, due: slot.due, trigger: slot.trigger, state: record.success.state,
        }, {
          ended: Math.max(now, slot.due), updated: now, ran: slot.started,
          note: { lastOutcome: "skipped", lastOutput: "Результат действия неизвестен. Проверьте, что выполнено. Повторный запуск пропущен." },
        })
        if (!next) continue
        yield* tx.update(AutomationTable).set(AutomationLifecycle.encode(next)).where(eq(AutomationTable.id, slot.id)).run()
      }
      yield* tx.delete(KVTable).where(eq(KVTable.key, entry.key)).run()
    }
  })).pipe(Effect.orDie)
})
