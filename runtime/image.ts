import { DecodeError, SizeError, type Limits, type Interface } from "@opencode/core/image"
import { Effect, Semaphore } from "effect"

type Attachment = Parameters<Interface["normalize"]>[1]

// Core prepares multiple attachments at once. Keep at most one native decode live,
// including when a prompt is interrupted during an asynchronous encode.
const memory = Semaphore.makeUnsafe(1)
// A 5712 × 4284 camera photo is marketed as 24 MP but contains 24,470,208 pixels.
const pixelLimit = (mime: string) => (mime === "image/jpeg" ? 25_000_000 : 24_000_000)
const encoded = (bytes: Uint8Array) => Math.ceil(bytes.length / 3) * 4

class PixelLimitError extends SizeError {
  constructor(
    error: SizeError,
    private readonly limit: number,
  ) {
    super(error)
  }
  override get message() {
    return `Image ${this.resource} exceeds the mobile limit of ${this.limit} pixels. Reduce its resolution before attaching it.`
  }
}

// Walk the GIF block lengths, not raw separator bytes inside palettes or compressed
// data. A single subframe on a larger canvas cannot be rescaled as a full image.
function gifKind(bytes: Buffer) {
  const palette = (flag: number) => (flag & 0x80 ? 6 << (flag & 7) : 0)
  let pos = 13 + palette(bytes[10])
  let frames = 0
  let full = false
  while (pos < bytes.length) {
    const tag = bytes[pos++]
    if (tag === 0x3b) return frames === 0 ? "incomplete" : frames === 1 && full ? "still" : "preserve"
    if (tag === 0x2c) {
      if (pos + 10 > bytes.length) return "incomplete"
      frames++
      full = bytes.readUInt32LE(pos) === 0 && bytes.readUInt32LE(pos + 4) === bytes.readUInt32LE(6)
      pos += 10 + palette(bytes[pos + 8])
      if (!bytes[pos]) return "incomplete"
    } else if (tag === 0x21) pos++
    else return "incomplete"
    while (pos < bytes.length && bytes[pos]) pos += 1 + bytes[pos]
    pos++
  }
  return "incomplete"
}

// Only the SHORT Orientation field from the first TIFF directory is needed.
// Ignore unsupported metadata; never follow an offset outside the EXIF chunk.
function orientation(data: Buffer) {
  if (data.toString("latin1", 0, 6) === "Exif\0\0") data = data.subarray(6)
  if (data.length < 8) return 1
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const le = view.getUint16(0) === 0x4949
  if ((!le && view.getUint16(0) !== 0x4d4d) || view.getUint16(2, le) !== 42) return 1
  const dir = view.getUint32(4, le)
  if (dir < 8 || dir + 2 > data.length) return 1
  const end = Math.min(data.length, dir + 2 + 12 * view.getUint16(dir, le))
  for (let at = dir + 2; at + 12 <= end; at += 12) {
    if (
      view.getUint16(at, le) !== 0x112 ||
      view.getUint16(at + 2, le) !== 3 ||
      view.getUint32(at + 4, le) !== 1
    )
      continue
    const value = view.getUint16(at + 8, le)
    if (value >= 1 && value <= 8) return value
  }
  return 1
}

function webpOrientation(bytes: Buffer) {
  const end = bytes.readUInt32LE(4) + 8
  for (let pos = 12; pos + 8 <= end; ) {
    const length = bytes.readUInt32LE(pos + 4)
    if (pos + 8 + length > end) return 1
    if (bytes.toString("latin1", pos, pos + 4) === "EXIF")
      return orientation(bytes.subarray(pos + 8, pos + 8 + length))
    pos += 8 + length + (length % 2)
  }
  return 1
}

function orient(image: Bun.Image, value: number) {
  if (value === 3) image.rotate(180)
  if (value === 8) image.rotate(270)
  if (value === 5 || value === 6 || value === 7) image.rotate(90)
  if (value === 2 || value === 5) image.flop()
  if (value === 4 || value === 7) image.flip()
}

// Camera JPEGs can contain another complete JPEG in the EXIF thumbnail. Only
// an end marker after the first full-size scan counts. Motion photos can have
// video after that marker, so checking just the last two bytes loses photos.
function completeJpeg(bytes: Buffer) {
  let pos = 2
  while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
    while (bytes[pos] === 0xff) pos++
    const marker = bytes[pos++]
    if (marker === 0xd9 || pos + 2 > bytes.length) return false
    const length = bytes.readUInt16BE(pos)
    if (length < 2) return false
    pos += length
    if (marker === 0xda) return bytes.includes(Buffer.of(0xff, 0xd9), pos)
  }
  return false
}

function pngKind(bytes: Buffer) {
  let angle = 1
  let animation = false,
    data = false
  for (let pos = 8; pos + 12 <= bytes.length; pos += bytes.readUInt32BE(pos) + 12) {
    const name = bytes.toString("latin1", pos + 4, pos + 8)
    if (name === "IDAT") data = true
    if (name === "acTL") animation = true
    if (name === "eXIf") {
      const end = pos + 8 + bytes.readUInt32BE(pos)
      if (end + 4 > bytes.length) return
      angle = orientation(bytes.subarray(pos + 8, end))
    }
    if (
      name === "IEND" &&
      data &&
      bytes.readUInt32BE(pos) === 0 &&
      bytes.readUInt32BE(pos + 8) === 0xae426082
    )
      return { animation, angle }
  }
}

async function resize(resource: string, input: Attachment, limits: Readonly<Limits>) {
  const { maxBase64Bytes, autoResize, maxWidth, maxHeight } = limits
  const sizeError = (width: number, height: number) =>
    new SizeError({
      resource,
      width,
      height,
      bytes: input.content.length,
      maxWidth,
      maxHeight,
      maxBytes: maxBase64Bytes,
    })
  if (!input.content.length) throw new DecodeError({ resource })
  if (!["image/png", "image/webp", "image/jpeg", "image/gif", "image/bmp"].includes(input.mime)) {
    if (input.content.length > maxBase64Bytes) throw sizeError(0, 0)
    return input
  }
  const bytes = Buffer.from(input.content, "base64")
  const maxPixels = pixelLimit(input.mime)
  const source = new Bun.Image(bytes, { maxPixels })
  const info = await source.metadata().catch((error) => {
    if (error?.code === "ERR_IMAGE_TOO_MANY_PIXELS") throw new PixelLimitError(sizeError(0, 0), maxPixels)
    throw error
  })
  const { format } = info
  if (input.mime !== `image/${format}`) throw new DecodeError({ resource })
  // Bun can report the first GIF subframe. The logical screen that the provider
  // receives may be much larger, even when that first frame is just a few pixels.
  const rawWidth = format === "gif" ? Math.max(info.width, bytes.readUInt16LE(6)) : info.width
  const rawHeight = format === "gif" ? Math.max(info.height, bytes.readUInt16LE(8)) : info.height
  if (!rawWidth || !rawHeight) throw new DecodeError({ resource })
  if (rawWidth * rawHeight > maxPixels) throw new PixelLimitError(sizeError(rawWidth, rawHeight), maxPixels)
  // The metadata reader accepts a truncated stream, and the JPEG decoder can
  // fill missing scan lines with grey. Reject missing end markers before reuse.
  const png = format === "png" ? pngKind(bytes) : undefined
  const gif = format === "gif" ? gifKind(bytes) : undefined
  if (
    (format === "jpeg" && !completeJpeg(bytes)) ||
    (format === "webp" && bytes.readUInt32LE(4) + 8 > bytes.length) ||
    (format === "bmp" && bytes.readUInt32LE(2) > bytes.length) ||
    gif === "incomplete" ||
    (format === "png" && !png)
  )
    throw new DecodeError({ resource })
  const webpAnimation =
    format === "webp" && bytes.toString("latin1", 12, 16) === "VP8X" && (bytes[20] & 2) !== 0
  // JPEG orientation is already applied by the decoder. Keep original metadata
  // on pass-through, and rotate PNG/WebP pixels before resizing an encoded copy.
  const angle = format === "webp" ? webpOrientation(bytes) : (png?.angle ?? 1)
  const [width, height] = angle >= 5 ? [rawHeight, rawWidth] : [rawWidth, rawHeight]
  const preserve = gif === "preserve" || webpAnimation || png?.animation
  const fits = width <= maxWidth && height <= maxHeight && input.content.length <= maxBase64Bytes
  // Model messages do not accept BMP, even when its dimensions and byte count fit.
  if (fits && format !== "bmp") {
    // Decode without replacing the original input. No thumbnails are kept.
    if (!preserve) await source.resize(1, 1).png().bytes()
    return input
  }
  if ((!fits && !autoResize) || preserve) throw sizeError(width, height)
  orient(source, angle)
  const target = format === "bmp" || format === "gif" ? "png" : format
  let w = Math.min(maxWidth, Math.max(width, height))
  let h = Math.min(maxHeight, Math.max(width, height))
  let image = source
  for (let attempt = 0; attempt < 8; attempt++) {
    if (!fits || attempt > 0) image.resize(w, h, { fit: "inside", withoutEnlargement: true })
    if (target === "png") image.png()
    else if (target === "webp") image.webp({ quality: 84 })
    else image.jpeg({ quality: 84 })
    const output = await image.bytes()
    const after = new Bun.Image(output, { maxPixels })
    const meta = await after.metadata()
    if (meta.format !== target || meta.width > maxWidth || meta.height > maxHeight)
      throw sizeError(width, height)
    if (encoded(output) <= maxBase64Bytes)
      return {
        ...input,
        mime: `image/${target}`,
        content: Buffer.from(output.buffer, output.byteOffset, output.byteLength).toString("base64"),
      }
    if (!autoResize || (meta.width === 1 && meta.height === 1)) break
    // Retry against the smaller copy to bound memory and preserve transparency.
    const factor = Math.min(0.8, Math.sqrt(maxBase64Bytes / encoded(output)) * 0.93)
    w = Math.max(1, Math.floor(meta.width * factor))
    h = Math.max(1, Math.floor(meta.height * factor))
    image = after
  }
  throw sizeError(width, height)
}

export const make = Effect.succeed((resource: string, input: Attachment, limits: Readonly<Limits>) =>
  Effect.tryPromise({
    try: () => resize(resource, input, limits),
    catch: (error) => (error instanceof SizeError ? error : new DecodeError({ resource })),
  }).pipe(Effect.uninterruptible, memory.withPermits(1)),
)

// The two existing consumers import either `make` or `Photon.make`.
export const Photon = { make }
