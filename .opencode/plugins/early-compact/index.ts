import type { Plugin } from "@opencode/plugin"

const limit = 70
// Additional Xingchi accounts have numeric provider suffixes.
const xingchi = (id: string | undefined) => !!id && /^xingchi(?:-\d+)?$/.test(id)
const successful = (finish?: string) => finish === "stop" || finish === "tool-calls" || finish === "length"
type Progress = { count: number; lastID?: string } | "pending" | "failed" | "skip"

// A model response may end in a tool call. Count completed steps in each main session.
export default {
  id: "early-compact",
  async setup(ctx) {
    type ID = Parameters<typeof ctx.session.get>[0]["sessionID"]
    const controller = new AbortController()
    const progress = new Map<string, Progress>()
    const running = new Map<ID, { id: string; provider: string }>()
    // Serialize the hook and events for a single chat. Waiting for a slow provider in one
    // workspace must not stall the entire subscription or block the next chat's hook.
    const tails = new Map<ID, Promise<void>>()
    function enqueue(sessionID: ID, action: () => void | Promise<void>) {
      const task = (tails.get(sessionID) ?? Promise.resolve())
        .then(() => {
          if (!controller.signal.aborted) return action()
        })
        .catch(() => {
          if (progress.get(sessionID) === "pending") progress.set(sessionID, "failed")
        })
        .finally(() => {
          if (tails.get(sessionID) === task) tails.delete(sessionID)
        })
      tails.set(sessionID, task)
      return task
    }
    type Ref = { id: string; providerID: string }
    async function inherited(agentID: string | undefined, last?: Ref) {
      // Agent.list puts the configured default first. A missing catalog entry cannot
      // override the last usable assistant model or the configured server fallback.
      const [agents, models] = await Promise.all([ctx.agent.list(), ctx.model.list()])
      const agent = agentID ? agents.data.find((a) => a.id === agentID) : agents.data[0]
      for (const ref of [agent?.model, last]) {
        if (ref && models.data.some((m) => m.providerID === ref.providerID && m.id === ref.id))
          return ref.providerID
      }
      return (await ctx.model.default()).data?.providerID
    }
    // A restored chat can already have 99 replies. At experimental.step, OpenCode
    // re-checks steered controls before promoting the prompt or sending a model request.
    async function check(sessionID: ID, endedID?: string, provider?: string) {
      const previous = progress.get(sessionID)
      if (typeof previous === "string" || controller.signal.aborted) return
      if (previous && (!endedID || previous.lastID === endedID)) return
      if (provider && !xingchi(provider)) {
        progress.delete(sessionID)
        return
      }
      let next: Progress
      if (previous) {
        next = { count: previous.count + 1, lastID: endedID }
      } else {
        const session = await ctx.session.get({ sessionID })
        if (session.parentID || session.location.directory !== ctx.location.directory) {
          progress.set(sessionID, "skip")
          return
        }
        const selected = provider ?? session.model?.providerID
        if (selected && !xingchi(selected)) return
        const history = await ctx.session.context({ sessionID })
        if (!selected) {
          const last = history.findLast((m) => m.type === "assistant")
          if (!xingchi(await inherited(session.agent, last?.type === "assistant" ? last.model : undefined)))
            return
        }
        let count = 0
        let lastID: string | undefined
        for (const message of history) {
          if (
            message.type !== "assistant" ||
            !xingchi(message.model.providerID) ||
            message.error ||
            !successful(message.finish)
          )
            continue
          count++
          lastID = message.id
        }
        next = { count, lastID }
      }
      if (next.count < limit) {
        progress.set(sessionID, next)
        return
      }
      if (controller.signal.aborted) return
      progress.set(sessionID, "pending")
      await ctx.session.compact({ sessionID, delivery: "steer" })
    }
    const hook = await ctx.session.hook("experimental.step", ({ sessionID }) =>
      enqueue(sessionID, () => check(sessionID)),
    )
    const events = ctx.event.subscribe({
      signal: controller.signal,
      types: [
        "session.step.started",
        "session.step.failed",
        "session.step.ended",
        "session.compaction.started",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.deleted",
        "session.model.selected",
        "session.agent.selected",
      ],
    })
    async function watch() {
      for await (const event of events) {
        if (event.location && event.location.directory !== ctx.location.directory) continue
        const { sessionID } = event.data
        void enqueue(sessionID, () => {
          if (event.type === "session.step.started") {
            running.set(sessionID, {
              id: event.data.assistantMessageID,
              provider: event.data.model.providerID,
            })
          } else if (event.type === "session.step.ended" || event.type === "session.step.failed") {
            const step = running.get(sessionID)
            running.delete(sessionID)
            if (event.type === "session.step.ended" && successful(event.data.finish)) {
              const id = event.data.assistantMessageID
              return check(sessionID, id, step?.id === id ? step.provider : undefined)
            }
          } else if (event.type === "session.compaction.started") progress.set(sessionID, "pending")
          else if (event.type === "session.compaction.failed") {
            // A crash is retryable. Do not loop when the provider itself failed.
            if (event.data.error.type === "compaction.interrupted") progress.delete(sessionID)
            else progress.set(sessionID, "failed")
          } else if (event.type === "session.compaction.ended" || event.type === "session.deleted") {
            running.delete(sessionID)
            progress.delete(sessionID)
          } else if (progress.get(sessionID) !== "pending") progress.delete(sessionID)
        })
      }
    }
    void watch().catch(() => {
      if (!controller.signal.aborted) console.warn("early-compact: event stream stopped")
    })
    return () => {
      controller.abort()
      return hook.dispose()
    }
  },
} satisfies Plugin.Plugin
