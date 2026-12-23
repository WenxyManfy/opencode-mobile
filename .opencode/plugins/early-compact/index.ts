import type { Plugin } from "@opencode/plugin"

// One model response can end in a tool call. Counting only chat bubbles misses these steps.
export default {
  id: "early-compact",
  setup(ctx) {
    const controller = new AbortController()
    const turns = new Map<string, number | "pending" | "failed">()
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
        if (event.type === "session.compaction.started") turns.set(sessionID, "pending")
        if (event.type === "session.compaction.ended") turns.set(sessionID, 0)
        if (event.type === "session.compaction.failed") turns.set(sessionID, "failed")
        if (
          event.type === "session.deleted" ||
          (event.type === "session.model.selected" && turns.get(sessionID) !== "pending")
        )
          turns.delete(sessionID)
        if (event.type !== "session.step.ended") continue
        try {
          const last = turns.get(sessionID)
          if (last === "pending" || last === "failed") continue
          if (last === undefined) {
            const session = await ctx.session.get({ sessionID })
            if (
              session.location.directory !== ctx.location.directory ||
              session.model?.providerID !== "xingchi" ||
              session.parentID
            )
              continue
          }
          // A reopened chat may have used other providers before switching to Xingchi.
          const count =
            last === undefined
              ? (await ctx.session.context({ sessionID })).filter(
                  (m) => m.type === "assistant" && m.model.providerID === "xingchi" && m.finish !== undefined,
                ).length
              : last + 1
          if (count < 70) {
            turns.set(sessionID, count)
            continue
          }
          const session = await ctx.session.get({ sessionID })
          if (
            session.location.directory !== ctx.location.directory ||
            session.model?.providerID !== "xingchi" ||
            session.parentID ||
            controller.signal.aborted
          )
            continue
          turns.set(sessionID, "pending")
          await ctx.session.compact({ sessionID, delivery: "steer" })
        } catch {
          // Never loop on a failed provider request. Manual compaction can re-arm the counter.
          if (turns.get(sessionID) === "pending") turns.set(sessionID, "failed")
        }
      }
    }
    void watch().catch(() => {
      if (!controller.signal.aborted) console.warn("early-compact: event stream stopped")
    })
    return () => controller.abort()
  },
} satisfies Plugin.Plugin
