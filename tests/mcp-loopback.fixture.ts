// Fixed test-only preload. The child receives origin data, never a path or code
// from its temporary profile. Reject all requests except its own loopback peer.
const origin = process.env.OCM_TEST_LOOPBACK_ORIGIN
if (!origin) throw Error("Missing synthetic MCP fixture origin")
const url = new URL(origin)
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || Number(url.port) < 1024) throw Error("Invalid synthetic loopback fixture origin")
const original = globalThis.fetch
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const target = new URL(request.url)
  if (target.origin !== origin || target.username || target.password)
    throw Error("Synthetic MCP fixture blocked external request")
  return original(request, { redirect: "error" })
}, original)

export {}
