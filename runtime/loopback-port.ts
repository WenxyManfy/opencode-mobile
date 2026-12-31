import { Cause, Effect } from "effect"
import { ServeError } from "effect/http/HttpServerError"

const addressInUse = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EADDRINUSE"

function bindConflict<E>(cause: Cause.Cause<E>) {
  // Bun.serve may throw a defect, while other listeners report a typed ServeError.
  // Never recover from a composite cause (including cleanup failure or interruption).
  if (cause.reasons.length !== 1) return false
  const reason = cause.reasons[0]!
  const error = Cause.isDieReason(reason) ? reason.defect : Cause.isFailReason(reason) ? reason.error : undefined
  return addressInUse(error) || (error instanceof ServeError && addressInUse(error.cause))
}

// Wrap the listener's bind only, not ServerProcess.start: the failed bind has
// already closed its scope, and application recovery/HTTP serving has not begun.
// A saved loopback port can be taken between launches; let the kernel choose a
// new one just once. The existing private readiness pipe reports the actual port.
export function bindLoopbackPort<A, E, R>(
  hostname: string,
  port: number,
  bind: (hostname: string, port: number) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const first = Effect.suspend(() => bind(hostname, port))
  if (hostname !== "127.0.0.1" || !Number.isInteger(port) || port <= 0 || port > 65535) return first
  return first.pipe(
    Effect.catchCause((cause) =>
      bindConflict(cause) ? Effect.suspend(() => bind(hostname, 0)) : Effect.failCause(cause),
    ),
  )
}
