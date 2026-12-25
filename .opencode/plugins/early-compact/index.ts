import type { Plugin } from "@opencode/plugin"

const limit = 70
// The second configured Xingchi account uses a numeric provider suffix (e.g. xingchi-2).
const xingchi = (id: string | undefined) => !!id && /^xingchi(?:-\d+)?$/.test(id)
type Progress = { count: number; lastID?: string } | "pending" | "failed" | "skip"

// A model response may end in a tool call. Count completed steps in each main session.
export default {
  id: "early-compact",
  async setup(ctx) {
    type ID = Parameters<typeof ctx.session.get>[0]["sessionID"]
    const controller = new AbortController()
    const progress = new Map<string, Progress>()
    const eligible = async (sessionID: ID) => {
      const session = await ctx.session.get({ sessionID })
      return (
        session.location.directory === ctx.location.directory &&
        xingchi(session.model?.providerID) &&
        !session.parentID
      )
    }
    // A restored chat can already have 99 replies. At experimental.step, OpenCode
    // re-checks steered controls before promoting the prompt or sending a model request.
    async function check(sessionID: ID, endedID?: string) {
      const previous = progress.get(sessionID)
      if (typeof previous === "string" || controller.signal.aborted) return
      if (previous && (!endedID || previous.lastID === endedID)) return
      try {
        let next: Progress
        if (previous) {
          next = { count: previous.count + 1, lastID: endedID }
        } else {
          if (!(await eligible(sessionID))) {
            progress.set(sessionID, "skip")
            return
          }
          const history = await ctx.session.context({ sessionID })
          if (progress.has(sessionID) || controller.signal.aborted) return
          let count = 0
          let lastID: string | undefined
          for (const message of history) {
            if (
              message.type !== "assistant" ||
              !xingchi(message.model.providerID) ||
              message.finish === undefined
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
        if (!(await eligible(sessionID)) || controller.signal.aborted || progress.get(sessionID) !== previous)
          return
        progress.set(sessionID, "pending")
        await ctx.session.compact({ sessionID, delivery: "steer" })
      } catch {
        // Never loop on a failed provider request. A successful manual compaction re-arms us.
        if (progress.get(sessionID) === "pending") progress.set(sessionID, "failed")
      }
    }
    const hook = await ctx.session.hook("experimental.step", ({ sessionID }) => check(sessionID))
    const events = ctx.event.subscribe({
      signal: controller.signal,
      types: [
        "session.step.ended",
        "session.compaction.started",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.deleted",
        "session.model.selected",
      ],
    })
    async function watch() {
      for await (const event of events) {
        if (event.location && event.location.directory !== ctx.location.directory) continue
        const { sessionID } = event.data
        if (event.type === "session.compaction.started") progress.set(sessionID, "pending")
        if (event.type === "session.compaction.ended") progress.delete(sessionID)
        if (event.type === "session.compaction.failed") progress.set(sessionID, "failed")
        if (
          event.type === "session.deleted" ||
          (event.type === "session.model.selected" && progress.get(sessionID) !== "pending")
        )
          progress.delete(sessionID)
        if (event.type === "session.step.ended") await check(sessionID, event.data.assistantMessageID)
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
