import assert from "node:assert/strict"
import { auth, config, events, request, type Endpoint } from "./chat-client"
import { projectSession } from "./project-client"

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)
export const bmp = Buffer.from(
  "424d3e0000000000000036000000280000000200000001000000010018000000000008000000000000000000000000000000000000003344556677880000",
  "hex",
)
const formats = ["png", "png", "jpeg", "webp"] as const
const sizes = [
  [3000, 400],
  [61, 61],
  [400, 3000],
  [2700, 900],
] as const
export type ImageMode = "default" | "custom" | "disabled"
export function imageConfig(mode: ImageMode) {
  const cfg = JSON.parse(config)
  if (mode === "custom") cfg.media = { image: { max_width: 360, max_height: 480, max_base64_bytes: 20000 } }
  if (mode === "disabled") cfg.media = { image: { auto_resize: false } }
  return JSON.stringify(cfg)
}

export async function imageCheck(
  api: Endpoint,
  directory: string,
  mode: ImageMode,
  save: (bytes: Buffer) => Promise<string>,
  read: () => Promise<Buffer>,
  bmpUri?: string,
) {
  const images = await Promise.all(
    formats.map((fmt, i) => new Bun.Image(pixel).resize(sizes[i][0], sizes[i][1])[fmt]().buffer()),
  )
  const local = await save(images[0])
  const attachments = (mode === "disabled" ? [] : images).map((bytes, i) => ({
    name: `test-${i}.${formats[i]}`,
    uri: i === 0 ? local : `data:image/${formats[i]};base64,` + bytes.toString("base64"),
  }))
  if (bmpUri) attachments.push({ name: "test.bmp", uri: bmpUri })
  const route = `session/${(await projectSession(api, directory)).id}`
  const reject = async (uri: string, reason: string) => {
    const reply = await fetch(`${api.url}/api/${route}/prompt`, {
      method: "POST",
      headers: { ...auth(api), "content-type": "application/json" },
      body: JSON.stringify({
        text: "check-image",
        files: [{ uri, name: "check.png" }],
      }),
      timeout: false,
      signal: AbortSignal.timeout(api.timeout ?? 18000),
    })
    const error = await reply.text()
    assert.equal(reply.status, 400)
    assert.ok(error.includes(reason) && !error.includes("iVBOR"))
  }
  await reject(
    "data:image/png;base64," + images[0].subarray(0, 33).toString("base64"),
    "could not be decoded",
  )
  if (mode === "disabled") await reject(local, "3000x400")
  if (attachments.length) {
    const stream = await events(api)
    try {
      await (
        await request(api, `${route}/prompt`, {
          text: "check-image",
          files: attachments,
        })
      ).arrayBuffer()
      await stream.next("session.execution.succeeded")
      const messages = (await (await request(api, `${route}/message?order=asc`)).json()).data
      const reply = messages.findLast((message: { type: string }) => message.type === "assistant")
      const expected =
        mode === "custom"
          ? [
              [360, 48],
              [61, 61],
              [64, 480],
              [360, 120],
            ]
          : [
              [2000, 267],
              [61, 61],
              [267, 2000],
              [2000, 667],
            ]
      const sizesAtProvider = (mode === "disabled" ? [] : expected).map((dims, i) => [
        ...dims,
        formats[i],
        "data:image/" + formats[i],
      ])
      if (bmpUri) sizesAtProvider.push([2, 1, "png", "data:image/png"])
      const text = reply?.content.find((part: { type: string }) => part.type === "text")?.text
      assert.equal(text, "SIZES" + JSON.stringify(sizesAtProvider))
    } finally {
      stream.close()
    }
  }
  assert.deepEqual(await read(), images[0])
  console.log("Images:", mode, "provider limits, rejected truncation and original bytes verified")
}
