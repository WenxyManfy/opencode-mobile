import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from "node:fs/promises"
import { join } from "node:path"

export type FileCommand = {
  op: string
  path?: string
  name?: string
  folder?: boolean
  id?: string
  revision?: string
  text?: string
  offset?: number
}

export class WorkspaceError extends Error {}

const maxSize = 128 * 1024
const pageSize = 150
const badName = "Проверьте имя. Укажите одно имя без разделителей пути, до 255 байт."
const duplicate = "Такое имя уже занято. Выберите другое."
const changed = "Файл изменился или удалён. Скопируйте свои правки и откройте файл заново."
const invalidFile = "Редактор поддерживает текст UTF-8 размером до 128 КБ."

function valid(name: string) {
  return (
    name &&
    name.trim() === name &&
    !name.endsWith(".") &&
    Buffer.byteLength(name) <= 255 &&
    !/[\u0000-\u001f<>:"/\\|?*]/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
  )
}

async function stat(path: string) {
  return lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
  })
}

// Check every directory component, including the workspace itself. A link created in the
// terminal must never turn a file-manager action into an operation on its target.
async function directory(root: string, path: string) {
  if (typeof path !== "string" || path.length > 4096) throw new WorkspaceError(badName)
  let dir = root
  const parts = path === "" ? [] : path.split("/")
  if (!parts.every(valid)) throw new WorkspaceError(badName)
  for (const part of ["", ...parts]) {
    dir = join(dir, part)
    if (!(await stat(dir))?.isDirectory()) throw new WorkspaceError("Папка недоступна. Проверьте путь.")
  }
  return dir
}

async function list(root: string, path: string, start = 0) {
  const dir = await directory(root, path)
  const entries = await readdir(dir, { withFileTypes: true })
  const items = entries
    .filter((e) => (e.isFile() || e.isDirectory()) && valid(e.name))
    .map((e) => ({ name: e.name, folder: e.isDirectory() }))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name))
  const offset = Number.isSafeInteger(start) && start >= 0 && start < items.length ? start : 0
  return {
    type: "files",
    path,
    items: items.slice(offset, offset + pageSize),
    offset,
    pageSize,
    total: items.length,
    skipped: entries.length - items.length,
  }
}

async function read(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxSize) throw new WorkspaceError(invalidFile)
    const bytes = Buffer.alloc(info.size + 1)
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used !== info.size) throw new WorkspaceError(changed)
    const data = bytes.subarray(0, used)
    if (data.includes(0)) throw new WorkspaceError(invalidFile)
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data)
    return { text, revision: digest(data), bom: data.toString("hex", 0, 3) === "efbbbf", mode: info.mode }
  } finally {
    await file.close()
  }
}

function digest(data: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex")
}

async function exclusive(path: string, data: Buffer, mode = 0o600) {
  const file = await open(path, "wx", mode)
  try {
    try {
      await file.writeFile(data)
    } finally {
      await file.close()
    }
  } catch (err) {
    await unlink(path).catch(() => {})
    throw err
  }
}

export async function workspace(root: string, req: FileCommand) {
  const path = req.path ?? ""
  if (req.op === "files") return list(root, path, req.offset)
  const slash = path.lastIndexOf("/")
  const name = path.slice(slash + 1)
  if (!valid(name) || slash === 0) throw new WorkspaceError(badName)
  const parent = slash < 0 ? "" : path.slice(0, slash)
  const dir = await directory(root, parent)
  const target = join(dir, name)
  const info = await stat(target)
  if (info && !info.isFile() && !info.isDirectory())
    throw new WorkspaceError("Ссылки и специальные файлы недоступны.")
  switch (req.op) {
    case "mkdir":
      if (info) throw new WorkspaceError(duplicate)
      await mkdir(target, { mode: 0o700 })
      break
    case "rename":
    case "remove": {
      if (!info || info.isDirectory() !== req.folder) throw new WorkspaceError(changed)
      if (req.op === "rename") {
        if (!req.name || !valid(req.name)) throw new WorkspaceError(badName)
        const destination = join(dir, req.name)
        if (await stat(destination)) throw new WorkspaceError(duplicate)
        await rename(target, destination)
      } else if (req.folder) {
        await rmdir(target).catch(() => {
          throw new WorkspaceError("Удалить можно только пустую папку.")
        })
      } else await unlink(target)
      break
    }
    case "read": {
      if (!info?.isFile()) throw new WorkspaceError(changed)
      const { text, revision } = await read(target)
      return { type: "file", path, text, revision, saved: false }
    }
    case "save": {
      if (typeof req.text !== "string" || req.text.includes("\0")) throw new WorkspaceError(invalidFile)
      if (req.id === "new" && info) throw new WorkspaceError(duplicate)
      if (req.id !== "new" && (req.id !== "edit" || !info?.isFile())) throw new WorkspaceError(changed)
      const old = req.id === "edit" ? await read(target) : undefined
      if (old && old.revision !== req.revision) throw new WorkspaceError(changed)
      const bytes = Buffer.from((old?.bom ? "\ufeff" : "") + req.text)
      if (bytes.length > maxSize) throw new WorkspaceError(invalidFile)
      if (!old) await exclusive(target, bytes)
      else {
        // Never truncate the original if writing the new content fails.
        const tmp = join(dir, `.ocm-${crypto.randomUUID()}.tmp`)
        await exclusive(tmp, bytes, old.mode & 0o777)
        try {
          if ((await read(target)).revision !== old.revision) throw new WorkspaceError(changed)
          await rename(tmp, target)
        } catch (err) {
          await unlink(tmp).catch(() => {})
          throw err
        }
      }
      return { type: "file", path, text: req.text, saved: true, revision: digest(bytes) }
    }
    default:
      throw new WorkspaceError("Неизвестная операция с файлом.")
  }
  return list(root, parent, req.offset)
}
