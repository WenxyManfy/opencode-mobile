// The server's PersistentPty service and WebSocket handlers stay intact. Replace the separate
// desktop daemon with Bun's native PTY handles, owned by this server's Effect scope.
import { Effect } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"

export const available = true
export function resolveBinary(): never {
  throw Error("External PTY daemon is not installed")
}
type Input = {
  op: string
  id: number
  mode?: string
  cwd: string
  title: string | null
  group_id: string
  cols: number
  rows: number
  attachment_id?: string
  data_base64: string
  program: string
  args: string[]
  env?: Record<string, string>
}
type Client = {
  cursor: number
  attachmentID: string
  role: "controller" | "observer"
  takeover?: boolean
  onEvent: (event: object) => void
  onEnd: () => void
}
type Attachment = { client: Client; active: boolean; lastControl: number }
const historyLimit = 256 * 1024
const liveLimit = 16
const finishedLimit = 16
const stopGraceMs = 1000
const fault = (message: string, kind = "request") => Object.assign(Error(message), { kind })

// Adapter for the non-persistent /api/pty endpoints. Bun includes its own PTY implementation;
// the desktop bun-pty package expects an external native module that Android cannot load.
export function spawn(
  file: string,
  args: string[],
  opts: {
    name: string
    cols?: number
    rows?: number
    cwd?: string
    env?: Record<string, string>
  },
) {
  const dataHandlers = new Set<(s: string) => void>()
  const exitHandlers = new Set<(e: { exitCode: number }) => void>()
  const decoder = new TextDecoder()
  const proc = Bun.spawn([file, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    terminal: {
      name: opts.name,
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      data(_, bytes) {
        const text = decoder.decode(bytes, { stream: true })
        for (const send of dataHandlers) send(text)
      },
    },
  })
  void proc.exited.then((exitCode) => {
    const tail = decoder.decode()
    if (tail) for (const send of dataHandlers) send(tail)
    for (const end of exitHandlers) end({ exitCode })
    if (!proc.terminal?.closed) proc.terminal?.close()
  })
  return {
    pid: proc.pid,
    onData(fn: (s: string) => void) {
      dataHandlers.add(fn)
      return { dispose: () => dataHandlers.delete(fn) }
    },
    onExit(fn: (e: { exitCode: number }) => void) {
      exitHandlers.add(fn)
      return { dispose: () => exitHandlers.delete(fn) }
    },
    write(data: string) {
      proc.terminal?.write(data)
    },
    resize(cols: number, rows: number) {
      proc.terminal?.resize(cols, rows)
    },
    kill() {
      proc.kill()
    },
  }
}

// Only the text projection is trimmed. Ghostty and reconnecting clients still get the original
// bytes and offsets. Inspect the full retained stream so a reset can span two callbacks.
export function terminalRows(output: string, rows: number) {
  const reset = /\x1bc|(?:\x1b\[|\x9b)2J/g
  let start = 0
  while (reset.exec(output)) start = reset.lastIndex
  return Bun.stripANSI(output.slice(start)).split(/\r?\n/).slice(-rows)
}

// Estimate the live cursor from hard lines and simple wraps, not VT cursor movements.
// Filling the rightmost cell only wraps when the next character arrives.
function terminalCursor(lines: string[], cols: number, rows: number) {
  const width = Bun.stringWidth(lines.at(-1) ?? "")
  let height = Math.max(1, Math.ceil(width / cols))
  for (let i = lines.length - 2; i >= 0 && height < rows; i--) {
    height += Math.max(1, Math.ceil(Bun.stringWidth(lines[i]) / cols))
  }
  return {
    cursor_x: width ? width % cols || cols - 1 : 0,
    cursor_y: Math.min(rows, height) - 1,
  }
}

function open(input: Input, id: number, onExit: (id: number) => void) {
  const windows = process.platform === "win32"
  const system = process.env.SystemRoot ?? "C:\\Windows"
  const defaultShell = windows
    ? join(system, "System32", "cmd.exe")
    : existsSync("/system/bin/sh")
      ? "/system/bin/sh"
      : "/bin/sh"
  const shell = input.program || defaultShell
  const home = process.env.OCM_HOME!
  const args = input.args?.length ? input.args : shell === defaultShell ? (windows ? ["/d"] : ["-i"]) : []
  const env = {
    HOME: home,
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    SHELL: defaultShell,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR ?? home,
    ...(windows
      ? {
          USERPROFILE: home,
          SystemRoot: system,
          TMP: home,
          TEMP: home,
          COMSPEC: defaultShell,
        }
      : { ANDROID_ROOT: "/system", ANDROID_DATA: "/data" }),
    // Android's /system/etc/mkshrc forces the full private path into the prompt. On a phone
    // it wraps over the command. Let mksh expand the working directory's name on each prompt.
    ...(defaultShell === "/system/bin/sh"
      ? {
          GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
          GIT_TEMPLATE_DIR: process.env.GIT_TEMPLATE_DIR,
          GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
          GIT_SSL_CAPATH: process.env.GIT_SSL_CAPATH,
          GIT_PAGER: process.env.GIT_PAGER,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
          ...(shell === defaultShell ? { ENV: "/dev/null", PS1: "${PWD##*/} $ " } : {}),
        }
      : {}),
    ...input.env,
  }
  const clients = new Map<string, Attachment>()
  let controller: Attachment | undefined
  let generation = 0
  const buffer = Buffer.alloc(historyLimit)
  const size = { cols: input.cols, rows: input.rows }
  const info = {
    id,
    mode: "pty",
    pid: 0,
    command: [shell, ...args],
    cwd: input.cwd,
    group_id: input.group_id,
    lifecycle: { status: "running" } as { status: string; exit_code?: number },
    output_head: 0,
    output_tail: 0,
    started_at: Date.now(),
    pty: {
      title: input.title ?? "Terminal",
      user_title: null as string | null,
      foreground_process: null,
      ...size,
    },
  }
  // Match process-daemon's ordered controller lifecycle. Identity is the
  // live attachment record, not just an ID that a stale detach could reuse.
  function remove(c: Attachment) {
    if (clients.get(c.client.attachmentID) !== c) return false
    clients.delete(c.client.attachmentID)
    c.active = false
    return true
  }
  function changeController(next: Attachment | undefined) {
    if (next === controller) return
    controller = next
    if (next) next.lastControl = generation + 1
    emit({
      type: "controller_changed",
      attachmentID: next?.client.attachmentID ?? null,
      generation: ++generation,
    })
  }
  function promote() {
    // All remaining live subscriptions are eligible, as in the pinned
    // process-daemon. Prefer previous controller history, then latest attach
    // (deterministic Map order for equally eligible observers).
    let next: Attachment | undefined
    for (const candidate of clients.values()) {
      if (candidate.active && (!next || candidate.lastControl >= next.lastControl)) next = candidate
    }
    changeController(next)
  }
  function detach(c: Attachment) {
    if (!remove(c) || controller !== c) return
    if (info.lifecycle.status === "running") promote()
    else controller = undefined
  }
  function end(c: Attachment) {
    try {
      c.client.onEnd()
    } catch {
      // The connection may already have closed.
    }
  }

  // Snapshot recipients when an event is queued, not when it is delivered.
  // An attachment activated later catches up from the ring; it must not also
  // receive older broadcasts already queued while it was inactive.
  type Delivery = { event: object; recipients: Attachment[]; closeAfter?: Attachment }
  const events: { delivery: Delivery; bytes: number }[] = []
  // Ordinary output is delivered synchronously. Bound pathological callback
  // reentry by both event count and queued payload. If exceeded, close the
  // connections rather than silently dropping live bytes; the ring remains
  // available for a fresh attachment and replay.
  const deliveryLimit = 64
  const deliveryByteLimit = 2 * 1024 * 1024
  let queuedBytes = 0
  let dispatching = false
  let overflow = false
  function payloadBytes(event: object) {
    const value = event as { data?: Uint8Array; checkpoint?: Uint8Array }
    return (value.data?.byteLength ?? 0) + (value.checkpoint?.byteLength ?? 0)
  }
  function enqueue(batch: Delivery[]) {
    if (overflow) return false
    const entries = batch.map((delivery) => ({ delivery, bytes: payloadBytes(delivery.event) }))
    const bytes = entries.reduce((sum, item) => sum + item.bytes, 0)
    if (dispatching && (events.length + entries.length > deliveryLimit || queuedBytes + bytes > deliveryByteLimit)) {
      overflow = true
      events.length = 0
      queuedBytes = 0
      return false
    }
    events.push(...entries)
    queuedBytes += bytes
    drain()
    return true
  }
  function emit(event: object) {
    return enqueue([{ event, recipients: [...clients.values()].filter((c) => c.active) }])
  }
  function drain() {
    if (dispatching) return
    dispatching = true
    try {
      while (!overflow && events.length) {
        const next = events.shift()!
        queuedBytes -= next.bytes
        const failed: Attachment[] = []
        for (const c of next.delivery.recipients) {
          if (overflow) break
          if (!c.active || clients.get(c.client.attachmentID) !== c) continue
          try {
            c.client.onEvent(next.delivery.event)
          } catch {
            failed.push(c)
          }
        }
        if (overflow) break
        // Remove the entire failed set before promoting; never promote a
        // subscriber whose delivery also failed in this batch.
        let lost = false
        const removed: Attachment[] = []
        for (const c of failed) {
          if (remove(c)) {
            lost ||= controller === c
            removed.push(c)
          }
        }
        if (lost) {
          if (info.lifecycle.status === "running") promote()
          else controller = undefined
        }
        for (const c of removed) end(c)
        const closing = next.delivery.closeAfter
        if (closing && remove(closing)) {
          if (controller === closing) controller = undefined
          end(closing)
        }
      }
      if (overflow) {
        const closed = [...clients.values()]
        for (const c of closed) remove(c)
        if (controller) {
          controller = undefined
          generation++
        }
        events.length = 0
        queuedBytes = 0
        for (const c of closed) end(c)
      }
    } finally {
      dispatching = false
      overflow = false
    }
  }
  const replay = (start: number) => {
    const count = info.output_tail - start
    const offset = start % historyLimit
    return offset + count <= historyLimit
      ? Buffer.from(buffer.subarray(offset, offset + count))
      : Buffer.concat([buffer.subarray(offset), buffer.subarray(0, offset + count - historyLimit)])
  }
  const proc = Bun.spawn([shell, ...args], {
    cwd: input.cwd,
    env,
    terminal: {
      ...size,
      name: env.TERM,
      data(_, bytes) {
        const data = Buffer.from(bytes)
        const start = info.output_tail
        info.output_tail += data.length
        info.output_head = Math.max(0, info.output_tail - historyLimit)
        const tail = data.subarray(-historyLimit)
        const offset = (info.output_tail - tail.length) % historyLimit
        tail.copy(buffer, offset)
        if (offset + tail.length > historyLimit) tail.copy(buffer, 0, historyLimit - offset)
        if (!emit({ type: "output", start, end: info.output_tail, data }))
          throw fault("Terminal delivery overflow; reconnect")
      },
    },
  })
  info.pid = proc.pid
  let force: ReturnType<typeof setTimeout> | undefined
  function signal(name: "SIGTERM" | "SIGKILL") {
    if (proc.exitCode !== null || proc.signalCode !== null) return
    try {
      proc.kill(name)
    } catch {
      // Exit can race the signal. Only proc.exited can release the slot.
    }
  }
  void proc.exited.then((code) => {
    clearTimeout(force)
    info.lifecycle = { status: "exited", exit_code: code }
    onExit(id)
    emit({ type: "exited", exitCode: code, finalOffset: info.output_tail })
    // Only active subscriptions received the live exit event. A pending
    // replay attachment still needs its retained output and exit on activation.
    for (const c of [...clients.values()]) {
      if (c.active && remove(c)) end(c)
    }
    controller = undefined
    if (!proc.terminal?.closed) proc.terminal?.close()
  })

  return {
    info,
    stop() {
      if (force || info.lifecycle.status === "exited") return
      force = setTimeout(() => signal("SIGKILL"), stopGraceMs)
      signal("SIGTERM")
    },
    command(cmd: Input) {
      if (cmd.op === "snapshot" || cmd.op === "read_rows") {
        const checkpoint = replay(info.output_head)
        // The native Ghostty renderer consumes the VT stream. Plain text is for terminal/read.
        const { cols, rows } = info.pty
        const requested = cmd.rows ?? rows
        const screen = terminalRows(checkpoint.toString("utf8"), Math.max(rows, requested))
        const cursor = terminalCursor(screen, cols, rows)
        const lines = requested < screen.length ? screen.slice(-requested) : screen
        if (cmd.op === "read_rows") return { type: "rows", process: info, lines, ...cursor }
        return {
          type: "snapshot",
          process: info,
          checkpoint_base64: checkpoint.toString("base64"),
          text: lines.join("\n"),
          ...cursor,
        }
      }
      if (cmd.op === "rename") info.pty.user_title = cmd.title
      else if (["resize", "control", "input"].includes(cmd.op)) {
        if (dispatching) throw fault("Terminal event delivery in progress")
        if (info.lifecycle.status !== "running") throw fault("Terminal has exited")
        let owner: Attachment | undefined
        if (cmd.attachment_id == null) {
          // Native direct writes/resizes are only allowed with no attached
          // controller. Control itself always requires an attachment.
          if (controller || cmd.op === "control") throw fault("Terminal input requires active controller")
        } else {
          const attached = clients.get(cmd.attachment_id)
          if (!attached?.active) throw fault("Read-only or detached terminal")
          // The protocol treats explicit control/input interaction as a
          // promotion request. Passive resize cannot acquire control.
          if (cmd.op !== "resize") changeController(attached)
          // Delivery may synchronously disconnect the newly promoted client.
          if (controller !== attached || clients.get(cmd.attachment_id) !== attached || !attached.active)
            throw fault("Inactive terminal attachment")
          owner = attached
        }
        if (cmd.cols !== info.pty.cols || cmd.rows !== info.pty.rows) {
          proc.terminal?.resize(cmd.cols, cmd.rows)
          info.pty.cols = cmd.cols
          info.pty.rows = cmd.rows
          emit({
            type: "resized",
            cols: cmd.cols,
            rows: cmd.rows,
            generation,
            checkpoint: replay(info.output_head),
          })
        }
        if (cmd.op === "input") {
          // A resize notification can also disconnect/promote the controller.
          // Never send the pending bytes on behalf of a displaced attachment.
          if (owner ? controller !== owner || clients.get(owner.client.attachmentID) !== owner || !owner.active : !!controller)
            throw fault("Inactive terminal attachment")
          proc.terminal?.write(Buffer.from(cmd.data_base64, "base64"))
        }
      } else throw fault("Unsupported PTY operation")
      return { type: "ok" }
    },
    subscribe(c: Client) {
      if (dispatching) throw fault("Terminal event delivery in progress")
      // A duplicate live ID cannot authenticate two different connections.
      // Refuse the collision; a detached ID may reconnect as a new record.
      if (!c.attachmentID || clients.has(c.attachmentID)) throw fault("Terminal attachment already subscribed")
      if (c.role === "controller" && controller && !c.takeover)
        throw fault("Terminal already has a controller")
      const attached: Attachment = { client: c, active: false, lastControl: 0 }
      clients.set(c.attachmentID, attached)
      if (c.role === "controller") changeController(attached)
      if (clients.get(c.attachmentID) !== attached) throw fault("Terminal attachment closed during promotion")
      const start = Math.min(Math.max(c.cursor, info.output_head), info.output_tail)
      const endOffset = info.output_tail
      const attachedGeneration = generation
      let activating = false
      return {
        terminal: info,
        role: controller === attached ? "controller" : "observer",
        generation: attachedGeneration,
        replay: {
          requestedOffset: c.cursor,
          availableOffset: info.output_head,
          endOffset,
          truncated: c.cursor < info.output_head,
          data: replay(start),
        },
        activate() {
          if (clients.get(c.attachmentID) !== attached || attached.active || activating) return
          activating = true
          try {
            // Atomically queue a single retained ring delta and any final
            // controller/exit state before delivering callbacks. Mark live
            // now: reentered output is queued after this catch-up, not lost
            // between replay and activation. All callbacks share the command
            // delivery guard, and prior broadcasts do not include this record.
            const catchup: Delivery[] = []
            const tail = info.output_tail
            if (tail > endOffset) {
              const retained = Math.max(endOffset, info.output_head)
              catchup.push({
                event: { type: "output", start: retained, end: tail, data: replay(retained) },
                recipients: [attached],
              })
            }
            if (info.lifecycle.status === "exited") {
              catchup.push({
                event: { type: "exited", exitCode: info.lifecycle.exit_code, finalOffset: tail },
                recipients: [attached],
                closeAfter: attached,
              })
            } else if (generation !== attachedGeneration) {
              catchup.push({
                event: {
                  type: "controller_changed",
                  attachmentID: controller?.client.attachmentID ?? null,
                  generation,
                },
                recipients: [attached],
              })
            }
            attached.active = true
            enqueue(catchup)
          } catch {
            detach(attached)
            end(attached)
          } finally {
            activating = false
          }
        },
        detach() {
          detach(attached)
        },
      }
    },
  }
}

export const mobileTransport = Effect.fnUntraced(function* () {
  const terminals = new Map<number, ReturnType<typeof open>>()
  const live = new Set<number>() // Includes removed children until they actually exit.
  const finished = new Set<number>()
  function onExit(id: number) {
    live.delete(id)
    if (!terminals.has(id)) return // explicitly removed or shut down
    finished.add(id)
    if (finished.size <= finishedLimit) return
    const oldest = finished.values().next().value!
    finished.delete(oldest)
    terminals.delete(oldest)
  }
  let next = 1
  function find(id: number) {
    const term = terminals.get(id)
    if (!term) throw fault("No such PTY")
    return term
  }
  const shutdown = Effect.sync(() => {
    for (const t of terminals.values()) t.stop()
    terminals.clear()
    finished.clear()
    return { type: "ok" }
  })
  yield* Effect.addFinalizer(() => shutdown)
  function request(input: Input) {
    return Effect.try({
      try: () => {
        if (input.op === "list")
          return {
            type: "processes",
            processes: input.mode === "pipe" ? [] : Array.from(terminals.values(), (t) => t.info),
          }
        if (input.op === "create_pty") {
          if (live.size >= liveLimit) throw fault("Terminal limit reached")
          const term = open(input, next++, onExit)
          live.add(term.info.id)
          terminals.set(term.info.id, term)
          return { type: "created", process: term.info }
        }
        if (input.op.endsWith("pipe") || input.op.includes("_pipe_"))
          throw fault("No external daemon", "connect")
        const term = find(input.id)
        if (input.op === "get") return { type: "process", process: term.info }
        if (input.op === "terminate") {
          terminals.delete(input.id)
          finished.delete(input.id)
          term.stop()
          return { type: "ok" }
        }
        return term.command(input)
      },
      catch: (e) => e,
    })
  }
  return {
    request,
    requestIfRunning: request,
    shutdown,
    handoff: Effect.succeed(null),
    wait: () => Effect.fail(fault("No external daemon", "connect")),
    subscribe: (id: number, c: Client) => Effect.try({ try: () => find(id).subscribe(c), catch: (e) => e }),
  }
})
