import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { basename, resolve } from "node:path"

export function localRule(path: string) {
  const name = basename(path)
  return name === "AGENTS.md" || name === "CLAUDE.md"
}

// A checkout may contain links. Never turn a linked rules file into automatic model input.
// Read the same descriptor that was inspected, with OpenCode's own size limit.
export async function readRule(path: string, limit: number) {
  try {
    const target = resolve(path)
    const info = await lstat(target)
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || (await realpath(target)) !== target) return
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > limit ||
        stat.ino !== info.ino ||
        stat.dev !== info.dev
      )
        return
      const bytes = Buffer.alloc(stat.size + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      // Skip malformed UTF-8 instead of expanding invalid bytes into replacement
      // characters. Discovery can still use the next valid file in this directory.
      if (length === stat.size)
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))
    } finally {
      await file.close()
    }
  } catch {
    // Optional instructions may be absent or unreadable.
    return undefined
  }
}
