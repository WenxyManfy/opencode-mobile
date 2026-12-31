// Keep the pinned scheduler's original permission checks, dispatch and cadence.
// Only scheduled code and shell actions lack a durable delivery ID of their own.
export function automationGuard(source: string) {
  const transition = "const next = yield* change(yield* decoded(row));"
  const settle = "apply(record.id, (current) => settle2(current, run, outcome))"
  const shell = "const started = yield* limited(record.timeout, now, start4(owner, action, record.directory), fail)"
  const code = "const outcome = yield* running(record.id, run3(owner, action, {"
  const scheduled = "const runScheduled = Effect.fnUntraced(function* (id, from) {\n    if (manual.has(id))\n      return;"
  const manual = 'runNow: Effect.fn("Automation.runNow")(function* (id) {'
  if ([transition, settle, shell, code, scheduled, manual, "const lease = yield* make25({ key: LEADER_KEY, owner: ownerID, ttl: LEADER_TTL });"].some(
    (hook) => source.split(hook).length !== 2,
  )) throw Error("Review OpenCode scheduled action recovery")
  const arm = "if (!(yield* beginTimer(db, lease, record, run))) return;"
  return 'import { beginTimer, finishTimer, recoverTimers } from "ocm:timers";\n' + source
    .replace(transition, "const next = yield* change(yield* decoded(row), tx);")
    .replace(settle, "transition(record.id, (current, tx) => finishTimer(tx, current, run, outcome))")
    .replace(shell, `${arm}\n      ${shell}`)
    .replace(code, `${arm}\n        ${code}`)
    .replace(scheduled, `${scheduled}\n    yield* recoverTimers(db, id);`)
    .replace(manual, `${manual}\n      yield* recoverTimers(db, id);`)
}
