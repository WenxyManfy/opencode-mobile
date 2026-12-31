import { test } from "bun:test"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { crc32, deflateSync, inflateSync } from "node:zlib"
import { make } from "../runtime/image"
import { checkScreenshots } from "../scripts/capture-source"
import { launch } from "../scripts/service"
import { scratch } from "../scripts/tools"
import { checkCatalog, config, events, request } from "./chat-client"
import { projectSession } from "./project-client"
import { bmp, imageCheck, imageConfig } from "./image-client"

const normalize = Effect.runSync(make)
const limits = {
  autoResize: true,
  maxWidth: 2000,
  maxHeight: 2000,
  maxBase64Bytes: 5 * 1024 * 1024,
}
function check(bytes: Buffer, format: string, custom: Partial<typeof limits> = {}) {
  const input = {
    uri: "fixture",
    encoding: "base64" as const,
    mime: `image/${format}`,
    content: bytes.toString("base64"),
  }
  return Effect.runPromise(normalize("fixture", input, { ...limits, ...custom }))
}

// Small RGBA fixtures with known alpha. Construct both APNG frames in memory.
function word(value: number) {
  const result = Buffer.alloc(4)
  result.writeUInt32BE(value)
  return result
}
function chunk(type: string, bytes = Buffer.alloc(0)) {
  const payload = Buffer.concat([Buffer.from(type), bytes])
  return Buffer.concat([word(bytes.length), payload, word(crc32(payload))])
}

function png(kind: "static" | "animated" | "icon" = "static") {
  const animated = kind === "animated"
  const [width, height] = kind === "icon" ? [256, 192] : [20, 10]
  const size = Buffer.concat([word(width), word(height)])
  const frame = (index: number) =>
    chunk("fcTL", Buffer.concat([word(index), size, Buffer.alloc(8), Buffer.from("000100020000", "hex")]))
  const pixels = (alpha: number) => {
    if (kind === "icon") {
      // A repeatable, detailed RGBA icon larger than the project data URL limit.
      const raw = Buffer.alloc((width * 4 + 1) * height)
      for (let i = 0; i < raw.length; i++) {
        if (i % (width * 4 + 1)) raw[i] = (i * (i % 233)) % 251
      }
      return deflateSync(raw)
    }
    const row = Buffer.concat([Buffer.of(0), Buffer.alloc(width * 4, Buffer.of(45, 115, 82, alpha))])
    return deflateSync(Buffer.concat(Array(height).fill(row)))
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([size, Buffer.of(8, 6, 0, 0, 0)])),
    ...(animated ? [chunk("acTL", Buffer.concat([word(2), word(0)])), frame(0)] : []),
    chunk("IDAT", pixels(80)),
    ...(animated ? [frame(1), chunk("fdAT", Buffer.concat([word(2), pixels(221)]))] : []),
    chunk("IEND"),
  ])
}
const pixelLimit = { maxWidth: 1, maxHeight: 1 }
const gif = Buffer.from("R0lGODlhAgACAIAAAAAAAP///ywAAAAAAgACAAACAoRRADs=", "base64")
// Same global palette and two 2x2 image descriptors. The comment between them
// contains a comma and a trailer byte, neither of which is a block boundary.
const animatedGif = Buffer.concat([
  gif.subarray(0, -1),
  Buffer.of(0x21, 0xfe, 2, 0x2c, 0x3b, 0),
  gif.subarray(19),
])

test("transparent PNG and WebP pixels survive shrinking", async () => {
  for (const format of ["png", "webp"] as const) {
    const input = await new Bun.Image(png())[format]().buffer()
    const output = await check(input, format, pixelLimit)
    assert.equal(output.mime, `image/${format}`)
    const data = await new Bun.Image(Buffer.from(output.content, "base64")).png().buffer()
    const pos = data.indexOf("IDAT")
    const raw = inflateSync(data.subarray(pos + 4, pos + 4 + data.readUInt32BE(pos - 4)))
    assert.equal(raw.length, 5)
    assert.equal(raw[4], 80)
  }
})

test("BMP converts to PNG at original dimensions even when auto-resize is disabled", async () => {
  const output = await check(bmp, "bmp")
  assert.equal(output.mime, "image/png")
  assert.deepEqual(await new Bun.Image(Buffer.from(output.content, "base64")).metadata(), {
    width: 2,
    height: 1,
    format: "png",
  })
  assert.deepEqual(await check(bmp, "bmp", { autoResize: false }), output)
  await assert.rejects(check(bmp, "bmp", { ...pixelLimit, autoResize: false }), /2x1/)
  await assert.rejects(
    check(bmp, "bmp", { maxBase64Bytes: output.content.length - 1, autoResize: false }),
    /2x1/,
  )
  assert.equal((await check(bmp, "bmp", pixelLimit)).mime, "image/png")
})

test("byte limits count base64 padding; auto-resize can be disabled", async () => {
  for (const format of ["png", "jpeg", "webp"] as const) {
    const bytes = await new Bun.Image(png()).resize(3000, 400)[format]().buffer()
    const normal = await check(bytes, format)
    const smaller = await check(bytes, format, {
      maxBase64Bytes: normal.content.length - 1,
    })
    assert.ok(smaller.content.length < normal.content.length)
    assert.equal(smaller.mime, normal.mime)
    await assert.rejects(check(bytes, format, { autoResize: false }), /3000x400/)
    await assert.rejects(check(bytes, format, { maxBase64Bytes: 4 }), /3000x400/)
    await assert.rejects(check(bytes.subarray(0, -19), format), /could not be decoded/)
  }
})

test("respect JPEG orientation and distinguish a thumbnail from a complete photo", async () => {
  const bytes = await new Bun.Image(png()).resize(801, 17).jpeg().buffer()
  const exif = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex")
  const thumb = await new Bun.Image(png()).jpeg().buffer()
  const app = Buffer.from("ffe20000", "hex")
  app.writeUInt16BE(2 + thumb.length, 2)
  const photo = Buffer.concat([bytes.subarray(0, 2), exif, app, thumb, bytes.subarray(2)])
  const output = await check(photo, "jpeg", { maxHeight: 100 })
  assert.deepEqual(await new Bun.Image(Buffer.from(output.content, "base64")).metadata(), {
    width: 2,
    height: 100,
    format: "jpeg",
  })
  await assert.rejects(check(photo.subarray(0, -18), "jpeg"), /could not be decoded/)
  const motion = Buffer.concat([photo, Buffer.from("trailing data")])
  assert.equal((await check(motion, "jpeg")).content, motion.toString("base64"))
})

test("a single full-canvas GIF may shrink to PNG while animation stays intact", async () => {
  const comment = Buffer.of(0x21, 0xfe, 2, 0x2c, 0x3b, 0)
  const still = Buffer.concat([gif.subarray(0, 19), comment, gif.subarray(19)])
  for (const bytes of [gif, still]) {
    assert.equal((await check(bytes, "gif")).content, bytes.toString("base64"))
    const output = await check(bytes, "gif", pixelLimit)
    assert.equal(output.mime, "image/png")
    assert.deepEqual(await new Bun.Image(Buffer.from(output.content, "base64")).metadata(), {
      width: 1,
      height: 1,
      format: "png",
    })
    await assert.rejects(check(bytes, "gif", { ...pixelLimit, autoResize: false }), /2x2/)
  }
  const cropped = Buffer.from(gif)
  cropped.writeUInt16LE(3, 6)
  await assert.rejects(check(cropped, "gif", pixelLimit), /3x2/)
  await assert.rejects(
    check(Buffer.concat([gif.subarray(0, -3), Buffer.of(0x3b)]), "gif"),
    /could not be decoded/,
  )
})

test("24 MP camera JPEGs shrink and over-limit photos report a size error", async () => {
  const photo = await new Bun.Image(png()).resize(5712, 4284).jpeg().buffer()
  const output = await check(photo, "jpeg")
  assert.deepEqual(await new Bun.Image(Buffer.from(output.content, "base64")).metadata(), {
    width: 2000,
    height: 1500,
    format: "jpeg",
  })
  const large = Buffer.from(photo)
  const header = large.indexOf(Buffer.of(0xff, 0xc0))
  assert.ok(header > 0)
  large.writeUInt16BE(6000, header + 7)
  await assert.rejects(check(large, "jpeg"), /25000000 pixels/)
}, 15000)

test("oversized canvases, missing data and incorrect MIME are rejected", async () => {
  const huge = Buffer.from(gif)
  huge.writeUInt16LE(6000, 6)
  huge.writeUInt16LE(4001, 8)
  await assert.rejects(check(huge, "gif", { maxWidth: 6000, maxHeight: 4001 }), /24000000 pixels/)
  huge.writeUInt16LE(4000, 8)
  await assert.rejects(check(huge, "gif"), /6000x4000/)
  assert.equal(
    (await check(huge, "gif", { maxWidth: 6000, maxHeight: 4000 })).content,
    huge.toString("base64"),
  )
  await assert.rejects(check(png(), "jpeg"), /could not be decoded/)
  await assert.rejects(check(Buffer.alloc(0), "png"), /could not be decoded/)
  for (const [format, bytes] of [
    ["gif", gif],
    ["bmp", bmp],
    ["png", png("animated")],
  ] as const)
    await assert.rejects(check(bytes.subarray(0, -3), format), /could not be decoded/)
})

function riff(type: string, data: Buffer) {
  const header = Buffer.alloc(8)
  header.write(type)
  header.writeUInt32LE(data.length, 4)
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)])
}
test("apply PNG and WebP orientation before checking asymmetric dimensions", async () => {
  const tiff = Buffer.from("4d4d002a00000008000101120003000000010006000000000000", "hex")
  const raw = png()
  const oriented = Buffer.concat([raw.subarray(0, 33), chunk("eXIf", tiff), raw.subarray(33)])
  const webp = await new Bun.Image(gif).resize(20, 10).webp().buffer()
  const extended = riff(
    "RIFF",
    Buffer.concat([
      Buffer.from("WEBP"),
      riff("VP8X", Buffer.from("08000000130000090000", "hex")),
      webp.subarray(12),
      riff("EXIF", Buffer.concat([Buffer.from("Exif\0\0"), tiff])),
    ]),
  )
  for (const [format, bytes] of [
    ["png", oriented],
    ["webp", extended],
  ] as const) {
    assert.equal((await check(bytes, format)).content, bytes.toString("base64"))
    const output = await check(bytes, format, { maxHeight: 12 })
    assert.deepEqual(await new Bun.Image(Buffer.from(output.content, "base64")).metadata(), {
      width: 6,
      height: 12,
      format,
    })
    await assert.rejects(check(bytes, format, { autoResize: false, maxHeight: 12 }), /10x20/)
  }
})
test("retain complete animations within limits, never replace them with a single frame", async () => {
  const parts = [riff("VP8X", Buffer.from("12000000020000010000", "hex")), riff("ANIM", Buffer.alloc(6))]
  for (const brightness of [1, 1.7]) {
    const image = await new Bun.Image(png())
      .resize(3, 2)
      .modulate({ brightness })
      .webp({ lossless: true })
      .buffer()
    assert.equal(image.toString("ascii", 12, 16), "VP8L")
    parts.push(
      riff(
        "ANMF",
        Buffer.concat([Buffer.from("00000000000002000001000064000002", "hex"), image.subarray(12)]),
      ),
    )
  }
  const webp = riff("RIFF", Buffer.concat([Buffer.from("WEBP"), ...parts]))
  for (const [format, bytes] of [
    ["gif", animatedGif],
    ["png", png("animated")],
    ["webp", webp],
  ] as const) {
    assert.equal((await check(bytes, format)).content, bytes.toString("base64"))
    await assert.rejects(check(bytes, format, pixelLimit), /exceeding configured limits/)
  }
})

test("the bundled service scales a project icon to fit the data URL budget", async () => {
  const home = mkdtempSync(join(scratch, "ocm-icon-"))
  const dir = join(home, "projects/Значок")
  const file = join(dir, "app-icon.png")
  const bytes = png("icon")
  try {
    assert.ok(bytes.length > 64 * 1024, `fixture ${bytes.length}`)
    await Bun.write(file, bytes)
    await Bun.write(join(home, "config/opencode.json"), config)
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(["git", ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      })
      assert.ok(p.success, p.stderr.toString())
    }
    git("init", "--template=", "-b", "main")
    git("add", "--", "app-icon.png")
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "icon")
    const api = await launch(home, 0, true, randomBytes(32))
    try {
      const stream = await events({ ...api, timeout: 5000 })
      try {
        await checkCatalog(api, stream)
        const { projectID } = await projectSession(api, dir)
        assert.notEqual(projectID, "global")
        const read = async () => {
          const data = (await (await request(api, "project")).json()) as {
            id: string
            icon?: { url?: string }
          }[]
          return data.find((item) => item.id === projectID)?.icon?.url
        }
        let url = await read()
        for (let i = 0; !url && i < 5; i++) {
          await stream.next("project.updated")
          url = await read()
        }
        assert.ok(url && url.startsWith("data:image/png;base64,") && url.length <= 64 * 1024)
        const icon = await new Bun.Image(Buffer.from(url.split(",")[1], "base64")).metadata()
        assert.ok(icon.width <= 128 && icon.height <= 128 && icon.format === "png")
        assert.ok(Math.abs(icon.width * 3 - icon.height * 4) <= 2)
        assert.deepEqual(Buffer.from(await Bun.file(file).bytes()), bytes)
        console.log(
          "Project icon:",
          bytes.length,
          "bytes →",
          icon.width,
          icon.height,
          "URL bytes",
          url.length,
        )
      } finally {
        stream.close()
      }
    } finally {
      await api.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)

for (const mode of ["default", "custom", "disabled"] as const) {
  test(`provider image request and unmodified file on disk: ${mode}`, async () => {
    const home = mkdtempSync(join(scratch, "ocm-image-"))
    const directory = join(home, "projects/Workspace")
    const file = join(directory, "Мой снимок.png")
    const bitmap = join(directory, "Пара пикселей.bmp")
    try {
      await Bun.write(join(home, "config/opencode.json"), imageConfig(mode))
      const api = await launch(home, 0, true, randomBytes(32))
      try {
        const stream = await events(api)
        await checkCatalog(api, stream).finally(() => stream.close())
        await Bun.write(bitmap, bmp)
        await imageCheck(
          api,
          directory,
          mode,
          async (bytes) => {
            await Bun.write(file, bytes)
            return pathToFileURL(file).href
          },
          async () => Buffer.from(await Bun.file(file).bytes()),
          pathToFileURL(bitmap).href,
        )
        assert.deepEqual(Buffer.from(await Bun.file(bitmap).bytes()), bmp)
      } finally {
        await api.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 60000)
}

test("release screenshots reject the emulator keyboard but allow light backgrounds", async () => {
  const dir = mkdtempSync(join(scratch, "gallery-"))
  try {
    // Generate only the two background colors, with and without the button spacing.
    const image = (step: number) => {
      const width = 160
      const rows = Array.from({ length: 480 }, (_, y) => {
        const dy = 479 - y
        const button = dy < step * 3 && dy % step >= 9 && dy % step < step - 9
        const color = button ? "d6d7d7ff" : "d9dadcff"
        return Buffer.concat([Buffer.of(0), Buffer.alloc(width * 4, Buffer.from(color, "hex"))])
      })
      return Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk("IHDR", Buffer.concat([word(width), word(rows.length), Buffer.of(8, 6, 0, 0, 0)])),
        chunk("IDAT", deflateSync(Buffer.concat(rows))),
        chunk("IEND"),
      ])
    }
    const path = join(dir, "panel.png")
    await Bun.write(path, image(0))
    checkScreenshots([path, ...["chat", "git-diff", "terminal"].map((s) => `docs/screenshots/${s}.png`)])
    for (const step of [102, 136]) {
      await Bun.write(path, image(step))
      assert.throws(() => checkScreenshots([path]), /Hide the test keyboard/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
