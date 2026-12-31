// Code Mode reconnects a durable agent() wait with a forced resume, even when
// there is no claim or doorbell. Do not change explicit Session.resume calls.
export function createResumeGuard() {
  let adapted = false
  return {
    adapt(path: string, source: string): string {
      if (!source.includes("// src/tool/plugin/codemode-agents.ts")) return source
      const wait = "const resume = () => resumeSession(childID);"
      const descendant = "const exit = yield* Effect.exit(sessions.resume(id));"
      const hooks = [
        'Effect.fn("CodeModeAgents.agent.wait")',
        "const database = Option.getOrUndefined(yield* Effect.serviceOption(",
        "var assistantCallError = (sessionID, error) =>",
        "const exit = yield* Effect.exit(sessions.resume(sessionID));",
        wait,
        descendant,
      ]
      if (adapted || source.includes("parkedToolError") || hooks.some((hook) => source.split(hook).length !== 2))
        throw Error(`Review OpenCode Code Mode agent recovery: ${path}`)
      adapted = true

      // Reject before attempt(): its onExit closes the child and cancels its inbox.
      // A joining agent can also force an idle descendant from the pending inbox tree.
      const guarded = source
        .replace(
          wait,
          `const parked = database && (yield* parkedAgent(database.db, childID));
      if (parked) return yield* Effect.fail(assistantCallError(parked.id, parked.problem));
      ${wait}`,
        )
        .replace(
          descendant,
          `if (database && (yield* parkedToolError(database.db, id))) continue;
              ${descendant}`,
        )
      return 'import { parkedAgent, parkedToolError } from "ocm:recovery";\n' + guarded
    },
    verify(): void {
      if (!adapted) throw Error("Review OpenCode Code Mode agent recovery: missing wait hook")
    },
  }
}
