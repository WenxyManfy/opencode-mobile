import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { contextRawLayout } from "../scripts/context-raw-layout"

const plugin = "plugins/context/"
const source = (path: string) => readFileSync(
  new URL("../upstream/opencode/packages/desktop/" + path, import.meta.url), "utf8",
).replaceAll("\r\n", "\n")
const generated = new Map<string, string>()
contextRawLayout((path, change) => generated.set(path, change(source(path))))
const code = (name: string, adapted: boolean) =>
  adapted ? generated.get(plugin + name) ?? source(plugin + name) : source(plugin + name)

type Props = Record<string, any>
type Node = { kind: string; props: Props; children: Node[]; value?: string }
const ui = new Proxy({}, {
  get: (_target, key: string | symbol) => (first: any, second?: any): Node => {
    const kind = String(key)
    if (kind === "text" || kind === "icon") return { kind, props: second ?? {}, children: [], value: String(first) }
    return { kind, props: first ?? {}, children: (Array.isArray(second) ? second : second ? [second] : []).filter(Boolean) }
  },
})
function nodes(root: Node | null | undefined): Node[] {
  return root ? [root, ...root.children.flatMap(nodes)] : []
}
function must(root: Node, key: string): Node {
  const node = nodes(root).find((n) => n.props.key === key)
  if (!node) throw Error("Synthetic fixture missing " + key)
  return node
}
function list(root: Node): Node {
  const node = nodes(root).find((n) => n.kind === "virtualList")
  if (!node) throw Error("Synthetic fixture missing virtual list")
  return node
}
function row(root: Node, idx: number): Node {
  const v = list(root)
  for (let i = 0; i < v.props.count; i++) {
    if (v.props.rowKey(i) === "rr-i-" + idx) return v.props.renderRow(i)
  }
  throw Error("Synthetic fixture missing row " + idx)
}
const texts = (root: Node) => nodes(root).filter((n) => n.kind === "text").map((n) => n.value ?? "").join("\n")
function press(node: Node) {
  expect(typeof node.props.onPress).toBe("function")
  node.props.onPress()
}
const forbiddenFixedWidth = (root: Node, width: number) =>
  nodes(root).filter((n) => typeof n.props.w === "number" && n.props.w > width)
function signature(value: any): unknown {
  if (typeof value === "function") return "[handler]"
  if (Array.isArray(value)) return value.map(signature)
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => [key, signature(value[key])]))
  return value
}

const SID = "synthetic-context-session"
const SEQ = 77
const encryptedMarker = "\u0000__ctx:encryptedThinking__"
type Ref = { kind: string; messageID: string; partID?: string; index?: number; name?: string; source?: string; toolName?: string }
const reasoningRef: Ref = { kind: "part", messageID: "synthetic-message-1", index: 1, name: "reasoning" }
const makeItem = (idx: number, cat: string, slot = "messages",
  ref: Ref = { kind: "part", messageID: "synthetic-message-" + idx, partID: "synthetic-part-" + idx }) => ({
  idx, cat, slot, title: "Synthetic " + cat + " " + idx,
  chars: 10, estTok: 14, offsetTok: idx * 14, wire: "synthetic[" + idx + "]",
  ref,
})
const ledger = (item: ReturnType<typeof makeItem>) => ({ cat: item.cat, label: item.title, ref: item.ref })
const items = [
  makeItem(0, "baseline", "system"),
  makeItem(1, "reasoning", "messages", reasoningRef),
  makeItem(2, "shell"),
  makeItem(3, "media"),
  makeItem(4, "codemode", "tools"),
  makeItem(5, "notices"),
]
function reply(index: number): any {
  if (index === 1) return { ok: true, text: encryptedMarker, chars: 0, meta: "thinking" }
  if (index === 2) return {
    ok: true, text: "Synthetic complete tool output", chars: 42, meta: "synthetic tool",
    sections: [
      { kind: "input", text: "Synthetic tool input", tokens: 10 },
      { kind: "output", text: "Synthetic tool output", tokens: 20 },
      { kind: "error", text: "Synthetic tool error", tokens: 4 },
    ],
  }
  if (index === 3) return {
    ok: true, text: "Synthetic image caption", chars: 23, meta: "synthetic image",
    images: [{ name: "fixture.png", mime: "image/png", bytes: 42, width: 1200, height: 900,
      dataUrl: "data:image/png;base64,SYNTHETIC-NOT-DECODED" }],
  }
  if (index === 5) return { ok: false, error: "error.previewUnavailable" }
  return { ok: true, text: "Synthetic fixture body " + index, chars: 32, meta: "fixture" }
}
function deferred<T>() {
  let finish!: (value: T) => void
  const promise = new Promise<T>((resolve) => { finish = resolve })
  return { promise, finish }
}
function fixture(adapted: boolean, narrow = true, inventory = items, language = "en") {
  const tasks: Promise<unknown>[] = []
  const pending = new Map<number, { promise: Promise<any>; finish: (value: any) => void }>()
  const partReads: Array<{ sid: string; idx: number; throughSeq: number }> = []
  const indexReads: string[] = []
  let indexWait: ReturnType<typeof deferred<void>> | undefined
  const copied: string[] = []
  const loaded: Array<{ id: string; options: any }> = []
  const released: string[] = []
  const releaseAttempts: string[] = []
  const opened: string[] = []
  const memo = new Map<string, { version: string; node: Node }>()
  let refreshes = 0
  let route: { id: string; serverId: string } | null = { id: SID, serverId: "local" }
  const task = {
    spawn: (fn: () => Promise<unknown>) => tasks.push(fn()),
    // No hover/timer paths are exercised by the phone fixture.
    delay: () => { throw Error("Unexpected synthetic delay") },
    cancel: () => undefined,
  }
  const loadModule = (src: string, require: (name: string) => unknown) =>
    runInNewContext(src + "\nmodule.exports", { module: { exports: {} }, require, task })
  const noRequire = (name: string): never => { throw Error("Unexpected synthetic import " + name) }
  // Real pinned text-formatting/placeholder functions; replace ONLY the two
  // data reads with bounded in-memory replies. No local or network calls.
  const realAnalyze = loadModule(source(plugin + "analyze.js"), noRequire)
  const analyze = {
    ...realAnalyze,
    async fetchRawIndex(_env: unknown, sid: string) {
      indexReads.push(sid)
      if (indexWait) { const wait = indexWait; indexWait = undefined; await wait.promise }
      return { ok: true, items: inventory, throughSeq: SEQ, totalEstTok: inventory.length * 14, measuredPrompt: 0 }
    },
    async fetchItemText(_env: unknown, sid: string, part: any, throughSeq: number) {
      partReads.push({ sid, idx: part.idx, throughSeq })
      const wait = pending.get(part.idx)
      if (wait) { pending.delete(part.idx); return wait.promise }
      return reply(part.idx)
    },
  }
  const palette = { resolve: () => ({ key: "synthetic-palette" }),
    cat: () => ({ dotHex: "#ffffff", iconHex: "#ffffff" }) }
  const requires: Record<string, unknown> = {
    "@opencode/ui": ui, "./palette": palette, "./analyze": analyze,
  }
  const require = (name: string) => {
    if (!Object.hasOwn(requires, name)) return noRequire(name)
    return requires[name]
  }
  const shared = loadModule(source(plugin + "tab_shared.js"), require)
  const views = loadModule(code("raw_modal_views.js", adapted), require)
  requires["./raw_modal_views"] = views
  const modal = loadModule(code("raw_modal.js", adapted), require).create(shared)
  const locale = JSON.parse(code("locales/en.json", adapted))
  const ru = language === "ru" ? JSON.parse(code("locales/fill/ru.json", adapted)) : {}
  const env = {
    state: { rawModal: null, rawOpening: 0, rawOpenSeq: 0, lastSid: SID } as any,
    Layout: { Narrow: () => narrow },
    Sessions: { Routed: () => route },
    I18n: {
      Locale: () => ({ id: language }),
      T: (key: string, args?: Record<string, unknown>) => {
        let str = String(ru[key] ?? ru[key + ".other"] ?? locale[key] ?? locale[key + ".other"] ?? key)
        for (const [k, v] of Object.entries(args ?? {})) str = str.replaceAll("{{" + k + "}}", String(v))
        return str
      },
      Number: (n: unknown) => String(n),
    },
    Theme: {},
    refresh: () => { refreshes++ },
    Toast: { Error() {}, Info() {} },
    Dialog: { Open(id: string) { opened.push(id) } },
    System: { CopyText(value: string) { copied.push(value) } },
    Images: {
      Load(_data: string, options: any) {
        const id = "synthetic-img-" + (loaded.length + 1)
        loaded.push({ id, options })
        return id
      },
      State: () => ({ status: "loaded", width: 1200, height: 900 }),
      Release(id: string) {
        // Production tolerates release errors. Count even attempted duplicates
        // before throwing so the fixture cannot hide them in a catch block.
        releaseAttempts.push(id)
        if (released.includes(id)) throw Error("Duplicate synthetic image release")
        released.push(id)
      },
    },
  }
  const view = {
    Handler: (fn: unknown) => fn,
    // Preserve actual memo reuse (including captured old handler closures).
    Memo: (key: string, version: string, make: () => Node): Node => {
      const prior = memo.get(key)
      if (prior?.version === version) return prior.node
      const node = make()
      memo.set(key, { version, node })
      return node
    },
  }
  async function flush() {
    while (tasks.length) {
      const batch = tasks.splice(0)
      await Promise.all(batch)
    }
  }
  async function tick() {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  }
  return {
    env, modal, partReads, indexReads, copied, loaded, released, releaseAttempts, opened, memo,
    get refreshes() { return refreshes },
    setNarrow(value: boolean) { narrow = value },
    setRoute(value: typeof route) { route = value },
    defer(idx: number) { const d = deferred<any>(); pending.set(idx, d); return d },
    deferIndex() { const d = deferred<void>(); indexWait = d; return d },
    get rm() { return env.state.rawModal },
    tree: (): Node => modal.rawDialog(env, view),
    begin: (item?: any) => modal.openRawModal(env, SID, item),
    open: async (item?: any) => { modal.openRawModal(env, SID, item); await flush() },
    close: () => modal.closeRawModal(env),
    flush, tick,
  }
}

test("actual pinned adapter only adds raw-dialog layout/locales and rejects missing or duplicate anchors", () => {
  expect([...generated.keys()]).toEqual([
    plugin + "raw_modal.js", plugin + "raw_modal_views.js",
    plugin + "locales/en.json", plugin + "locales/fill/ru.json",
  ])
  const layout = readFileSync(new URL("../scripts/phone-layout.ts", import.meta.url), "utf8")
  expect(layout).toContain('import { contextRawLayout } from "./context-raw-layout"')
  expect(layout.match(/contextRawLayout\(adapt\)/g)).toHaveLength(1)
  expect(JSON.parse(code("locales/en.json", true))["rawModal.backToParts"]).toBe("Back to parts")
  expect(JSON.parse(code("locales/fill/ru.json", true))["rawModal.backToParts"]).toBe("К частям")
  for (const file of ["locales/en.json", "locales/fill/ru.json"]) {
    const next = JSON.parse(code(file, true))
    delete next["rawModal.backToParts"]
    expect(next).toEqual(JSON.parse(code(file, false)))
  }
  for (const replacement of [
    source(plugin + "raw_modal.js").replace("function loadRawPart(", "function moved("),
    source(plugin + "raw_modal.js") + "\n" + source(plugin + "raw_modal.js"),
    code("raw_modal.js", true),
  ]) expect(() => contextRawLayout((path, change) => {
    if (path === plugin + "raw_modal.js") change(replacement)
  })).toThrow("Review raw context layout")
  const actual = code("raw_modal.js", true)
  expect(actual).toContain("analyze.fetchItemText(env, rm.sid, part, rm.data && rm.data.throughSeq)")
  expect(actual).toContain("analyze.fetchRawIndex(env, sid)")
  expect(actual).not.toContain("RequestAsync(")
  expect(actual).toContain("rm.partSeq !== pSeq")
  expect(actual).toContain("route.serverId === serverId")
  expect(actual).toContain("rm.partCacheOrder.length > 8")
})

test("baseline red geometry: fixed side rail leaves negative/16pt detail; generated narrow ledger opens one full-width detail", async () => {
  const old = fixture(false, true)
  await old.open(items[1])
  const baseline = old.tree()
  const fixedRail = nodes(baseline).find((n) => n.props.w === 276 && n.props.shrink === false)!
  const split = nodes(baseline).find((n) => n.kind === "row" && n.children.includes(fixedRail))!
  expect(fixedRail.props.w).toBe(276)
  expect(split.props.gap).toBe(18)
  // Actual pinned XLarge dialog clamps width to viewport - 32; original
  // outer body horizontal padding is 24 on each side.
  for (const [viewport, expected] of [[360, -14], [390, 16]]) {
    expect(viewport - 32 - 24 * 2 - fixedRail.props.w - split.props.gap).toBe(expected)
  }
  expect(nodes(baseline).some((n) => n.kind === "virtualList")).toBe(true)
  expect(texts(baseline)).toContain("Encrypted provider thinking")
  const next = fixture(true, true, items, "ru")
  await next.open(ledger(items[1]))
  const current = next.tree()
  expect(must(current, "rm-mobile-detail")).toBeDefined()
  expect(must(current, "rm-back-parts").props.label).toBe("К частям")
  expect(must(current, "rm-back-parts").props.h).toBe(44)
  expect(nodes(current).some((n) => n.kind === "virtualList")).toBe(false)
  expect(texts(current)).toContain("Зашифрованные рассуждения провайдера")
  expect(texts(current)).not.toContain(encryptedMarker)
  for (const viewport of [360, 390]) expect(forbiddenFixedWidth(current, viewport - 32 - 16)).toEqual([])
  expect(next.partReads).toEqual([{ sid: SID, idx: 1, throughSeq: SEQ }])
  expect(next.opened).toEqual(["raw"])

  expect(items[1].ref.partID).toBeUndefined() // actual encrypted reasoning ledger ref
})

test("exact ledger references never fetch a neighboring part; missing target survives a width change", async () => {
  // Real core writes reasoning/text with index, not partID. Nearby rows
  // deliberately collide on message ID, index, name or category.
  const neighbors = [
    items[0],
    makeItem(1, "chat", "messages", { ...reasoningRef }),
    makeItem(2, "reasoning", "messages", { ...reasoningRef, index: 2 }),
    makeItem(3, "reasoning", "messages", { ...reasoningRef, name: "different" }),
    makeItem(4, "reasoning", "messages", { ...reasoningRef, kind: "message" }),
    makeItem(5, "reasoning", "messages", { ...reasoningRef, messageID: "synthetic-other-message" }),
  ]
  const missingReason = ledger(items[1])
  const vanished = fixture(true, true, neighbors)
  await vanished.open(missingReason)
  expect(must(vanished.tree(), "rm-mobile-parts")).toBeDefined()
  expect(vanished.rm.selectedIdx).toBe(-1)
  expect(vanished.partReads).toEqual([])
  vanished.setNarrow(false)
  const wideMissing = vanished.tree()
  expect(texts(wideMissing)).toContain("Select a part to inspect.")
  expect(texts(wideMissing)).not.toContain("Loading")
  expect(nodes(wideMissing).some((n) => n.props.key === "rp-copy")).toBe(false)
  expect(vanished.rm.selectedIdx).toBe(-1)
  vanished.setNarrow(true)
  expect(must(vanished.tree(), "rm-mobile-parts")).toBeDefined()
  expect(vanished.partReads).toEqual([])

  // A rotation while the raw index is in flight must not change the
  // stable-reference rule or accidentally fetch the first row.
  const rotated = fixture(true, true, neighbors)
  const index = rotated.deferIndex()
  rotated.begin(missingReason)
  await rotated.tick()
  expect(rotated.indexReads).toEqual([SID])
  rotated.setNarrow(false)
  index.finish(undefined)
  await rotated.flush()
  expect(rotated.rm.selectedIdx).toBe(-1)
  expect(texts(rotated.tree())).toContain("Select a part to inspect.")
  expect(rotated.partReads).toEqual([])

  const toolRef: Ref = { kind: "part", messageID: "synthetic-tool-message", partID: "synthetic-tool-id", toolName: "bash" }
  const userRef: Ref = { kind: "message", messageID: "synthetic-user-message", index: 0, name: "fixture.txt" }
  const mixed = [
    makeItem(0, "files", "messages", userRef),
    items[1],
    makeItem(2, "shell", "messages", toolRef),
    makeItem(3, "media", "messages", { ...toolRef, index: 0, name: "fixture.png" }),
    makeItem(4, "shell", "messages", toolRef), // same grouped tool result
    makeItem(5, "instructions", "messages", { kind: "message", messageID: "synthetic-system-update", source: "core/instructions" }),
  ]
  // Tool media shares messageID/partID with the earlier tool-call row.
  // Its exact category/index/name must be respected.
  for (const [target, selected] of [
    [ledger(mixed[3]), 3],
    [ledger(mixed[4]), 2], // existing grouped tool preview returns input/result
    [ledger(mixed[0]), 0],
    [ledger(mixed[5]), 5],
  ] as const) {
    const h = fixture(true, true, mixed)
    await h.open(target)
    expect(h.rm.selectedIdx).toBe(selected)
    expect(h.partReads).toEqual([{ sid: SID, idx: selected, throughSeq: SEQ }])
    expect(must(h.tree(), "rm-mobile-detail")).toBeDefined()
    h.close()
  }
  for (const target of [
    { ...ledger(mixed[2]), ref: { ...toolRef, partID: "synthetic-removed-tool" } },
    { ...ledger(mixed[2]), ref: { ...toolRef, toolName: "different" } },
    { ...ledger(mixed[3]), ref: { ...mixed[3].ref, index: 1 } },
    { ...ledger(mixed[3]), ref: { ...mixed[3].ref, name: "removed.png" } },
    { ...ledger(mixed[0]), ref: { ...userRef, index: 1 } },
    { ...ledger(mixed[0]), ref: { ...userRef, messageID: "synthetic-removed-message" } },
    { ...ledger(mixed[5]), ref: { ...mixed[5].ref, source: "other/instructions" } },
    { cat: "compaction", label: "Removed checkpoint", ref: { kind: "compaction", messageID: "synthetic-removed-compaction" } },
  ]) {
    const h = fixture(true, false, mixed)
    await h.open(target)
    expect(h.rm.selectedIdx).toBe(-1)
    expect(texts(h.tree())).toContain("Select a part to inspect.")
    expect(h.partReads).toEqual([])
  }
  const ambiguous = fixture(true, true, [...items.slice(0, 5), { ...items[1], idx: 5 }])
  await ambiguous.open(ledger(items[1]))
  expect(ambiguous.rm.selectedIdx).toBe(-1)
  expect(ambiguous.partReads).toEqual([])
})

test("generic raw opens parts; filter, exact selected row and cached Back stay in the same modal without a request", async () => {
  const h = fixture(true, true)
  await h.open()
  const first = h.tree()
  expect(must(first, "rm-mobile-parts")).toBeDefined()
  expect(h.partReads.map((x) => x.idx)).toEqual([0]) // original initial read
  expect(nodes(first).some((n) => n.props.key === "rp-copy")).toBe(false)
  press(must(first, "rm-f-msg"))
  const filtered = h.tree()
  expect(h.rm.filter).toBe("messages")
  expect(list(filtered).props.estimatedRowHeight).toBe(44)
  const selected = row(filtered, 1)
  expect(selected.props.h).toBe(44)
  press(selected)
  await h.flush()
  const detail = h.tree()
  expect(must(detail, "rm-mobile-detail")).toBeDefined()
  expect(h.partReads.map((x) => x.idx)).toEqual([0, 1])
  expect(must(detail, "rp-copy").props.h).toBe(44)
  const back = must(detail, "rm-back-parts")
  press(back)
  const parts = h.tree()
  expect(h.rm.mobilePage).toBe("parts")
  expect(h.rm.filter).toBe("messages")
  expect(h.rm.selectedIdx).toBe(1)
  expect(list(parts).props.rowKey(list(parts).props.scrollToIndex)).toBe("rr-i-1")
  expect(row(parts, 1).props.fill).toBe("surface-2")
  press(selected) // stale callback from the previous list epoch
  expect(h.rm.mobilePage).toBe("parts")
  press(row(parts, 1))
  const cached = h.tree()
  expect(must(cached, "rm-mobile-detail")).toBeDefined()
  expect(h.partReads.map((x) => x.idx)).toEqual([0, 1])
  press(back) // stale Back from the previous detail epoch
  expect(h.rm.mobilePage).toBe("detail")
  press(must(cached, "rm-back-parts"))
  expect(h.rm.mobilePage).toBe("parts")
  expect(h.indexReads).toEqual([SID])
  expect(h.opened).toEqual(["raw"])
})

test("pending swaps, rapid selection, Back and cached image keep exact ownership; old copy/tool handlers cannot act", async () => {
  const h = fixture(true, true)
  await h.open(items[1])
  const oldCopy = must(h.tree(), "rp-copy")
  const a = h.defer(2)
  press(must(h.tree(), "rp-next"))
  const loadingA = h.tree()
  expect(h.rm.selectedIdx).toBe(2)
  expect(texts(loadingA)).toContain("Loading")
  expect(texts(loadingA)).not.toContain("Encrypted provider thinking")
  expect(must(loadingA, "rp-copy").props.onPress).toBeUndefined()
  press(oldCopy)
  expect(h.copied).toEqual([])
  const b = h.defer(3)
  press(must(loadingA, "rp-next"))
  expect(h.rm.selectedIdx).toBe(3)
  const loadingB = h.tree()
  press(must(loadingB, "rm-back-parts"))
  const parts = h.tree()
  press(row(parts, 3)) // same pending row must not start a second request
  const pendingAgain = h.tree()
  press(must(pendingAgain, "rm-back-parts"))
  expect(h.partReads.map((x) => x.idx)).toEqual([1, 2, 3])
  b.finish(reply(3))
  await h.tick()
  a.finish(reply(2)) // out-of-order result is ignored; no stale tool or image
  await h.flush()
  expect(h.rm.mobilePage).toBe("parts")
  expect(h.rm.partState.idx).toBe(3)
  expect(h.loaded).toHaveLength(1)
  expect(h.loaded[0].options.maxSize).toBe(800)
  expect(h.released).toEqual([])
  expect(nodes(h.tree()).some((n) => n.kind === "image")).toBe(false)
  press(row(h.tree(), 3))
  const image = h.tree()
  const imageNode = nodes(image).find((n) => n.kind === "image")!
  expect(imageNode.props.w).toBe("full")
  expect(imageNode.props.h).toBeLessThanOrEqual(220)
  expect(imageNode.props.fit).toBe("contain")
  expect(forbiddenFixedWidth(image, 312)).toEqual([])
  expect(h.partReads.map((x) => x.idx)).toEqual([1, 2, 3])
  press(must(image, "rp-prev"))
  await h.flush()
  const tool = h.tree()
  expect(h.released).toEqual(["synthetic-img-1"])
  expect(h.rm.partState.idx).toBe(2)
  expect(texts(tool)).toContain("Synthetic tool input")
  expect(texts(tool)).toContain("Synthetic tool output")
  expect(texts(tool)).toContain("Synthetic tool error")
  const allCopy = must(tool, "rp-copy")
  const oldError = must(tool, "ts-err")
  for (const key of ["ts-all", "ts-in", "ts-out", "ts-err"]) expect(must(tool, key).props.h).toBe(44)
  press(must(tool, "ts-in"))
  const input = h.tree()
  expect(texts(input)).toContain("Synthetic tool input")
  expect(texts(input)).not.toContain("Synthetic tool output")
  press(allCopy)
  press(oldError)
  expect(h.copied).toEqual([])
  expect(h.rm.toolTab).toBe("input")
  press(must(input, "rp-copy"))
  expect(h.copied).toEqual(["Synthetic tool input"])
  press(must(input, "ts-out"))
  const output = h.tree()
  expect(texts(output)).toContain("Synthetic tool output")
  press(must(output, "rp-copy"))
  expect(h.copied).toEqual(["Synthetic tool input", "Synthetic tool output"])
  press(must(output, "ts-err"))
  const error = h.tree()
  expect(texts(error)).toContain("Synthetic tool error")
  press(must(error, "rp-copy"))
  expect(h.copied.at(-1)).toBe("Synthetic tool error")
  h.close()
  h.close()
  expect(h.released).toEqual(["synthetic-img-1"])
  expect(h.releaseAttempts).toEqual(h.released)
  expect(h.rm).toBeNull()
})

test("route/server changes, close before initial completion, and reopened modal ignore exact stale callbacks and release only their images", async () => {
  const pending = fixture(true, true)
  const delayed = pending.defer(3)
  pending.begin(items[3])
  await pending.tick()
  expect(pending.partReads.map((x) => x.idx)).toEqual([3])
  pending.close()
  delayed.finish(reply(3))
  await pending.flush()
  expect(pending.rm).toBeNull()
  expect(pending.loaded).toEqual([])
  expect(pending.opened).toEqual([])

  const switched = fixture(true, true)
  const lateRoute = switched.defer(3)
  switched.begin(items[3])
  await switched.tick()
  switched.setRoute({ id: SID, serverId: "synthetic-other-server" })
  lateRoute.finish(reply(3))
  await switched.flush()
  expect(switched.env.state.rawOpening).toBe(0)
  expect(switched.rm).toBeNull()
  expect(switched.loaded).toEqual([])
  expect(switched.opened).toEqual([])

  const h = fixture(true, true)
  await h.open(items[3])
  const old = h.tree()
  const oldCopy = must(old, "rp-copy")
  const oldBack = must(old, "rm-back-parts")
  expect(h.loaded).toHaveLength(1)
  // Same session id on a different server is not the inspected context.
  h.setRoute({ id: SID, serverId: "synthetic-other-server" })
  press(oldCopy)
  press(oldBack)
  expect(h.copied).toEqual([])
  expect(texts(h.tree())).toContain("No session selected")
  expect(h.rm).toBeNull()
  expect(h.released).toEqual(["synthetic-img-1"])
  h.setRoute({ id: SID, serverId: "local" })
  await h.open(items[3])
  expect(h.loaded.map((x) => x.id)).toEqual(["synthetic-img-1", "synthetic-img-2"])
  press(oldCopy)
  press(oldBack)
  expect(h.rm.mobilePage).toBe("detail")
  expect(h.copied).toEqual([])
  h.close()
  h.close()
  expect(h.released).toEqual(["synthetic-img-1", "synthetic-img-2"])
  expect(h.releaseAttempts).toEqual(h.released)
  expect(h.indexReads).toEqual([SID, SID])
  expect(h.partReads.every((x) => x.sid === SID && x.throughSeq === SEQ)).toBe(true)
})

test("settled wide tree/virtual rows unchanged; rotating across actual narrow fact reuses data and changes only mounted pane", async () => {
  for (const item of [items[1], items[2], items[3]]) {
    const old = fixture(false, false)
    const h = fixture(true, false)
    await old.open(item)
    await h.open(item)
    const wide = h.tree()
    expect(signature(wide)).toEqual(signature(old.tree()))
    expect(signature(row(wide, item.idx))).toEqual(signature(row(old.tree(), item.idx)))
    expect(nodes(wide).some((n) => n.props.w === 276)).toBe(true)
    h.setNarrow(true)
    const detail = h.tree()
    expect(nodes(detail).some((n) => n.kind === "virtualList")).toBe(false)
    expect(h.rm.selectedIdx).toBe(item.idx)
    const back = must(detail, "rm-back-parts")
    h.setNarrow(false)
    expect(signature(h.tree())).toEqual(signature(wide))
    press(back) // stale narrow callback after rotate
    expect(h.rm.mobilePage).toBe("detail")
    h.setNarrow(true)
    press(must(h.tree(), "rm-back-parts"))
    expect(must(h.tree(), "rm-mobile-parts")).toBeDefined()
    expect(h.partReads.map((x) => x.idx)).toEqual([item.idx])
    expect(h.indexReads).toEqual([SID])
    if (item.idx === 3) expect(h.loaded).toHaveLength(1)
    h.close()
    old.close()
    expect(h.releaseAttempts).toEqual(h.released)
  }
})

test("nothing or error is rendered honestly; narrow dense rail stays virtual and does not build the old width-dependent tape", async () => {
  const empty = fixture(true, true, [])
  await empty.open()
  expect(texts(empty.tree())).toContain("No parts in this section")
  expect(empty.partReads).toEqual([])
  const error = fixture(true, true)
  await error.open(items[5])
  expect(texts(error.tree())).toContain("unavailable")
  expect(must(error.tree(), "rp-copy").props.onPress).toBeUndefined()
  error.close()
  const dense = fixture(true, true, Array.from({ length: 512 }, (_, idx) => makeItem(idx, "chat")))
  await dense.open()
  const tree = dense.tree()
  expect(list(tree).props.count).toBe(513)
  expect(nodes(tree).some((n) => String(n.props.key ?? "").startsWith("rt-b-"))).toBe(false)
  expect(dense.memo.has("rm-rt-bar")).toBe(false)
  expect(row(tree, 511).props.h).toBe(44)
  expect(dense.partReads.map((x) => x.idx)).toEqual([0])
})
