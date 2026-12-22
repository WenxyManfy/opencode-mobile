import { existsSync } from "node:fs"
import { join } from "node:path"

export type TerminalCommand = { op: string; text?: string; rows?: number; cols?: number; units?: number }

function size(command: TerminalCommand) {
  const { rows = 24, cols = 48 } = command
  if (!Number.isInteger(rows) || rows < 2 || rows > 100 || !Number.isInteger(cols) || cols < 16 || cols > 240)
    throw Error("size")
  return { rows, cols }
}

function shell(home: string) {
  // Keep provider configuration, app IPC and parent shell variables out of the PTY.
  const env = { HOME: home, TERM: "xterm-256color", LANG: "C.UTF-8", COLORTERM: "truecolor" }
  if (process.platform === "win32") {
    const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")
    return {
      argv: [cmd, "/d"],
      env: {
        ...env,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        COMSPEC: cmd,
        USERPROFILE: home,
        TEMP: home,
        TMP: home,
        PROMPT: "$G$S",
      },
    }
  }
  const android = !!process.env.OCM_NATIVE || existsSync("/system/bin/sh")
  const sh = android ? "/system/bin/sh" : "/bin/sh"
  return {
    argv: [sh, "-i"],
    env: {
      ...env,
      SHELL: sh,
      TMPDIR: process.env.TMPDIR ?? home,
      PATH: android ? "/system/bin:/system/xbin" : process.env.PATH,
      BUN: process.execPath,
      ANDROID_ROOT: android ? "/system" : undefined,
      ANDROID_DATA: android ? "/data" : undefined,
    },
  }
}

// Independent of chat permissions. Only the native terminal's explicit input reaches the shell.
export class LocalTerminal {
  private current?: Bun.Subprocess
  private outstanding = 0
  constructor(
    private home: string,
    private cwd: string,
    private emit: (data: object) => void,
  ) {}

  handle(req: TerminalCommand) {
    try {
      if (req.op === "term-open") return this.start(req)
      if (req.op === "term-close") return this.close()
      if (req.op === "term-ack") {
        if (req.units && req.units > 0 && Number.isSafeInteger(req.units))
          this.outstanding = Math.max(0, this.outstanding - req.units)
        return
      }
      const pty = this.current?.terminal
      if (!pty || pty.closed) return
      if (req.op === "term-resize") {
        const { cols, rows } = size(req)
        pty.resize(cols, rows)
      }
      if (req.op === "term-input" && req.text && req.text.length <= 8192) pty.write(req.text)
    } catch {
      this.close("Терминал недоступен. Не удалось открыть оболочку или передать данные.")
    }
  }

  private start(req: TerminalCommand) {
    if (this.current) return
    const { argv, env } = shell(this.home)
    const decoder = new TextDecoder()
    this.outstanding = 0
    const proc = Bun.spawn(argv, {
      cwd: this.cwd,
      env,
      terminal: {
        ...size(req),
        name: "xterm-256color",
        data: (_, bytes) => {
          if (this.current !== proc) return
          const text = decoder.decode(bytes, { stream: true })
          if (!text) return
          this.outstanding += text.length
          if (this.outstanding > 512 * 1024)
            return this.close("Слишком большой поток вывода. Оболочка остановлена.")
          this.emit({ type: "pty", event: "data", text })
        },
      },
    })
    this.current = proc
    this.emit({ type: "pty", event: "open", text: argv[0].split(/[\\/]/).at(-1) })
    void proc.exited.then((code) => {
      if (this.current === proc) this.close(`Оболочка завершена · код ${code}`)
    })
  }

  close(text = "Терминал закрыт") {
    const proc = this.current
    this.current = undefined
    if (proc) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill()
      if (!proc.terminal?.closed) proc.terminal?.close()
    }
    this.emit({ type: "pty", event: "exit", text })
  }

  dispose() {
    if (this.current) this.close()
  }
}
