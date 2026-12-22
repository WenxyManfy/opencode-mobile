import { createCipheriv, createDecipheriv, createSecretKey, randomBytes, type KeyObject } from "node:crypto"

let key: KeyObject | undefined

// The Android launcher writes exactly one key to stdin before waiting for OCM_READY.
// Keep the pipe open: its EOF is also the lifetime signal for the service.
export async function initCredentials() {
  if (process.env.OCM_KEY_STDIN !== "1") {
    if (process.platform !== "win32") throw Error("Missing application key")
    return // The standalone Windows preview uses the normal Desktop storage format.
  }
  const bytes = Buffer.alloc(32)
  let offset = 0
  try {
    await new Promise<void>((resolve, reject) => {
      function finish(error?: Error) {
        process.stdin.off("data", receive).off("end", ended).off("error", finish)
        if (error) reject(error)
        else resolve()
      }
      function ended() {
        finish(Error("Launcher closed during setup"))
      }
      function receive(chunk: Buffer) {
        if (offset + chunk.length > bytes.length) return finish(Error("Unexpected launcher input"))
        offset += chunk.copy(bytes, offset)
        chunk.fill(0)
        if (offset === bytes.length) finish()
      }
      process.stdin.once("end", ended).once("error", finish).on("data", receive)
    })
    key = createSecretKey(bytes)
  } finally {
    bytes.fill(0)
  }
}

// Only the credential value is sealed. Bind its identity and integration to the ciphertext.
const associated = (id: string, integration: string) =>
  Buffer.from(JSON.stringify(["opencode.credential.v1", id, integration]))

export function seal(id: string, integration: string, value: unknown) {
  if (value === undefined || !key) return value
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(associated(id, integration))
  const data = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()])
  return { ocm1: data.toString("base64") }
}

export function unseal(id: string, integration: string, value: unknown) {
  if (!key) return value
  if (!value || typeof value !== "object" || !("ocm1" in value) || typeof value.ocm1 !== "string")
    throw Error("Unrecognized Android credential")
  const data = Buffer.from(value.ocm1, "base64")
  if (data.length <= 28) throw Error("Invalid Android credential")
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12))
  cipher.setAAD(associated(id, integration))
  cipher.setAuthTag(data.subarray(-16))
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString("utf8"))
}
