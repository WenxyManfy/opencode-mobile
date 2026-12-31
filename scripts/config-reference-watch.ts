// ConfigWatch.inputs recognizes {file:...} substitutions, but the mobile
// bundle has no recursive Parcel watcher. Watch only the explicitly referenced
// global paths, including their directory edges so a missing/deleted parent can
// be rediscovered. The actual config reads/real-target resolution stay upstream.
export const referenceWatchHelpers = String.raw`
const ocmReferenceLimit = 64;
const ocmReferenceKey = (file) => path.normalize(file).toLowerCase();
const ocmReferenceName = (name) => process.platform === "win32" ? name.toLowerCase() : name;
const ocmReferenceSlots = new Map();
const ocmReferenceWaiters = new Set();
let ocmReferenceWakeQueued = false;

// A configuration retarget can leave an older location's subscriptions alive
// until it independently reloads. Re-attempt a capacity-blocked plan only
// after an actual release, not with a readiness/error retry loop. Waiters
// themselves have no native handles and are separately bounded.
function ocmReferenceWait(wake) {
  if (ocmReferenceWaiters.size >= ocmReferenceLimit) return;
  ocmReferenceWaiters.add(wake);
  return () => ocmReferenceWaiters.delete(wake);
}
function ocmReferenceCapacityReleased() {
  if (ocmReferenceWakeQueued || ocmReferenceWaiters.size === 0) return;
  ocmReferenceWakeQueued = true;
  queueMicrotask(() => {
    ocmReferenceWakeQueued = false;
    const pending = [...ocmReferenceWaiters];
    for (const wake of pending)
      if (ocmReferenceWaiters.delete(wake)) wake();
  });
}

function ocmReferenceRelative(root, file) {
  if (!root || !path.isAbsolute(root) || !path.isAbsolute(file)) return;
  const relative = path.relative(root, file);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  return relative.split(path.sep);
}

function ocmConfigReferenceEdges(root, files, discoveryNames) {
  const edges = new Set();
  for (const file of files) {
    if (edges.size >= ocmReferenceLimit) break;
    const parts = ocmReferenceRelative(root, file);
    if (!parts || parts.length > ocmReferenceLimit ||
        (parts.length === 1 && discoveryNames.includes(parts[0]))) continue;
    const chain = [];
    let current = root;
    for (const part of parts) {
      current = path.join(current, part);
      chain.push(current);
    }
    // Reserve a complete chain or none, not a useless truncated path.
    if (edges.size + chain.filter((entry) => !edges.has(entry)).length > ocmReferenceLimit) continue;
    for (const entry of chain) edges.add(entry);
  }
  return [...edges];
}

function ocmReferenceInputs(upstream, edges) {
  const keys = new Set(edges.map(ocmReferenceKey));
  return (file) => upstream(file) || keys.has(ocmReferenceKey(file));
}

// Every directory component below the selected global root must be a real
// directory, with canonical location under that same verified root. lstat
// before realpath avoids deliberately following a symlink; normal Android
// aliases in the path *above* the global root do not change its identity.
// A path-based fs.watch has no atomic NOFOLLOW operation; verify immediately
// before/after attachment and retire a stale handle on any identity change.
function ocmReferenceParentIdentity(root, parent) {
  try {
    if (!root || !path.isAbsolute(root) || !path.isAbsolute(parent)) return;
    const parts = path.relative(root, parent) === "" ? [] : ocmReferenceRelative(root, parent);
    if (!parts || parts.length > ocmReferenceLimit) return;
    const identities = [];
    let current = root;
    let realRoot;
    for (let i = 0; i <= parts.length; i++) {
      if (i > 0) current = path.join(current, parts[i - 1]);
      const stat = ocmReferenceLstat(current, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() ||
          (stat.ino === 0n && stat.birthtimeNs === 0n)) return;
      const real = ocmReferenceRealpath(current);
      if (i === 0) realRoot = real;
      if (path.relative(path.join(realRoot, ...parts.slice(0, i)), real) !== "") return;
      identities.push([stat.dev, stat.ino, stat.birthtimeNs].map(String).join(":"));
    }
    return identities.join("/");
  } catch {
    // Missing, unreadable or ambiguous parent: wait for a verified ancestor.
  }
}

function ocmReferencePlan(plan, sources) {
  for (const [parent, files] of Map.groupBy(sources.ocmReferenceEdges, (file) => path.dirname(file))) {
    const identity = ocmReferenceParentIdentity(sources.global, parent);
    if (identity === undefined) continue;
    const target = { path: parent, type: "entries",
      names: [...new Set(files.map((file) => path.basename(file)))].toSorted(),
      ocmReference: { root: sources.global, identity } };
    // Parent inode (including its ancestors) is part of the FiberMap key, so
    // rename/recreate within one debounce interval still replaces the watch.
    plan.set(JSON.stringify(target), target);
  }
}

function ocmReferenceUpdates(target, file) {
  const names = file == null ? target.names :
    typeof file === "string" ? target.names.filter((name) => ocmReferenceName(name) === ocmReferenceName(file)) : [];
  return names.map((name) => ({ path: path.join(target.path, name), type: "update" }));
}

function ocmReferenceNames(slot, extra = []) {
  const names = new Set(extra.map(ocmReferenceName));
  for (const client of slot.clients)
    for (const name of client.target.names) names.add(ocmReferenceName(name));
  return names.size;
}

function ocmReferenceRetire(slot, reload) {
  if (!slot.active) return;
  slot.active = false;
  const owned = ocmReferenceSlots.get(slot.key) === slot;
  const released = owned && ocmReferenceNames(slot) > 0;
  if (owned) ocmReferenceSlots.delete(slot.key);
  try { slot.handle?.close(); } catch {}
  for (const client of slot.clients) {
    // A changed identity needs exactly one known-input event, not an
    // unbounded retry/error loop. The retained ancestor watches will rebind.
    if (reload) client.emit({ path: path.join(slot.parent, client.target.names[0]), type: "update" });
    client.end();
  }
  slot.clients.clear();
  if (released) ocmReferenceCapacityReleased();
}

// Share only these extra watches across active locations. Upstream entry
// watches cache by path/names (not inode); using a scoped identity-aware
// handle here avoids reattaching to a retired inode. No recursive watch and at
// most 64 distinct parent/name edges across all active extra subscriptions.
function ocmReferenceAttach(target, emit, end) {
  const { root, identity } = target.ocmReference;
  const key = JSON.stringify([ocmReferenceName(path.normalize(root)), ocmReferenceName(path.normalize(target.path))]);
  const actual = ocmReferenceParentIdentity(root, target.path);
  let slot = ocmReferenceSlots.get(key);
  if (slot && slot.identity !== actual) {
    ocmReferenceRetire(slot, true);
    slot = undefined;
  }
  if (actual === undefined || actual !== identity || target.names.length === 0) return;
  let count = 0;
  for (const active of ocmReferenceSlots.values()) {
    if (active !== slot) count += ocmReferenceNames(active);
  }
  count += slot ? ocmReferenceNames(slot, target.names) : new Set(target.names.map(ocmReferenceName)).size;
  if (count > ocmReferenceLimit) return "limit";
  if (!slot) {
    const created = { key, root, parent: target.path, identity, clients: new Set(), active: true, handle: undefined };
    const stale = () => ocmReferenceParentIdentity(root, target.path) !== identity;
    try {
      created.handle = ocmReferenceFsWatch(target.path, { recursive: false }, (_event, file) => {
        if (!created.active) return;
        const deliveries = [...created.clients].map((client) => [client, ocmReferenceUpdates(client.target, file)]);
        // Do not stat or reload on unrelated sibling-file events.
        if (deliveries.every(([, updates]) => updates.length === 0)) return;
        if (stale()) { ocmReferenceRetire(created, true); return; }
        for (const [client, updates] of deliveries)
          for (const update of updates) client.emit(update);
      });
      created.handle.on("error", () => ocmReferenceRetire(created, stale()));
      if (stale()) { ocmReferenceRetire(created, false); return; }
      ocmReferenceSlots.set(key, created);
      slot = created;
    } catch {
      ocmReferenceRetire(created, false);
      return;
    }
  }
  const client = { target, emit, end };
  slot.clients.add(client);
  const owned = slot;
  return () => {
    const before = ocmReferenceNames(owned);
    if (!owned.clients.delete(client)) return;
    if (owned.clients.size === 0) ocmReferenceRetire(owned, false);
    if (ocmReferenceNames(owned) < before) ocmReferenceCapacityReleased();
  };
}

function ocmReferenceSubscribe(target, ready) {
  return Effect.succeed(Stream.callback((queue) => Effect.gen(function* () {
    const subscription = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const emit = (update) => ocmReferenceQueue.offerUnsafe(queue, update);
        const end = () => ocmReferenceQueue.endUnsafe(queue);
        const detach = ocmReferenceAttach(target, emit, end);
        if (detach === "limit") {
          const release = ocmReferenceWait(() => {
            emit({ path: path.join(target.path, target.names[0]), type: "update" });
            end();
          });
          return release ? { release, waiting: true } : undefined;
        }
        return detach ? { release: detach, waiting: false } : undefined;
      }),
      (owned) => Effect.sync(() => owned?.release())
    );
    if (!subscription) { ocmReferenceQueue.endUnsafe(queue); return; }
    if (subscription.waiting) return;
    // Attach before requesting a rescan, including when a parent appeared
    // between the initial config load and installation of its exact watch.
    yield* ready;
  }), { bufferSize: ocmReferenceLimit, strategy: "sliding" }));
}
`

export function configReferenceWatch(source: string) {
  const load =
    "const globalSupplementary = sources.global ? yield* loadDirectory(sources.global, references).pipe(Effect.orDie) : [];"
  const state = "sources: effective,\n      targets,\n      isInput: inputs2(effective, references, targets)"
  const plan = "const plan = plan3(sources, targets);"
  const watch = "yield* watcher.subscribe(target, ready).pipe("
  const names = source.match(
    /Effect\.forEach\((\w+), \(file\) => loadFile\(path\.join\(directory, file\), references\)\)/,
  )?.[1]
  if (!names || source.includes("ocmConfigReferenceEdges") ||
      [load, state, plan, watch].some((hook) => source.split(hook).length !== 2))
    throw Error("Review OpenCode config reference watches")

  return (
    'import { lstatSync as ocmReferenceLstat, realpathSync as ocmReferenceRealpath, watch as ocmReferenceFsWatch } from "node:fs";\n' +
    'import { Queue as ocmReferenceQueue } from "effect";\n' +
    referenceWatchHelpers + source
      .replace(
        load,
        `const globalInputs = new Set;
    ${load.replace("references", "globalInputs")}
    for (const file of globalInputs) references.add(file);
    const ocmReferenceEdges = ocmConfigReferenceEdges(sources.global, globalInputs, ${names});`,
      )
      .replace(state, `sources: { ...effective, ocmReferenceEdges },
      targets,
      isInput: ocmReferenceInputs(inputs2(effective, references, targets), ocmReferenceEdges)`)
      .replace(plan, `${plan}
    ocmReferencePlan(plan, sources);`)
      .replace(watch, `yield* (target.ocmReference ? ocmReferenceSubscribe(target, requestReload) : watcher.subscribe(target, ready)).pipe(`)
  )
}
