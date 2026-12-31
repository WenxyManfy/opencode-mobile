import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { root } from "./native"
import { configReferenceWatch } from "./config-reference-watch"
import { createResumeGuard } from "./resume-guard"
import { automationGuard } from "./automation-guard"

export const assets = join(root, ".build", "assets")
export const service = join(assets, "server.mjs")

// Keep OpenCode's dispatch, auth, scopes and all handlers. Effect's Node upgrade path expects a
// Node socket; use its native Bun listener for HTTP, SSE and WebSocket requests on both platforms.
function listener(source: string) {
  // The SDK and the HTTP app use the same host-local plugin registry. Register
  // before startup recovery so a resumed session also gets the pre-step hook.
  const boot = "if (lifecycle) {\n      yield* installRestartContinuity(context)"
  if (source.split(boot).length !== 2) throw Error("Review OpenCode server boot and session recovery")
  const explicitBind = "if (Option.isSome(options.port))\n    return bind(options.hostname, options.port.value);"
  if (source.split(explicitBind).length !== 2) throw Error("Review OpenCode explicit server bind")
  const code = source
    .replace(explicitBind, "if (Option.isSome(options.port))\n    return bindLoopbackPort(options.hostname, options.port.value, bind);")
    .replace(
      'import { createServer } from "node:http";',
      `import { SdkPlugins } from "@opencode/core/plugin/sdk";
import { PluginPromise } from "@opencode/core/plugin/promise";
import { Session as MobileSession } from "@opencode/core/session";
import { Job as MobileJob } from "@opencode/core/job";
import { watchTasks } from "ocm:tasks";
import { bindLoopbackPort } from "ocm:loopback-port";
import earlyCompact from "ocm:early-compact";`,
    )
    .replace(
      boot,
      `if (process.env.OCM_TASK_EVENTS === "1") yield* watchTasks(
        Context.get(context, Bus.Service), Context.get(context, MobileSession.Service), Context.get(context, MobileJob.Service)
      ).pipe(Effect.provideService(Scope.Scope, applicationScope));
    yield* Context.get(context, SdkPlugins.Service).register(PluginPromise.fromPromise(earlyCompact));
    if (process.env.OCM_RESUME_SESSIONS === "1") yield* Context.get(context, SessionRestart.Service).parkInterruptedTools.pipe(Effect.provideContext(context));
    if (lifecycle || process.env.OCM_RESUME_SESSIONS === "1") {
      yield* installRestartContinuity(context)`,
    )
    .replace(
      'import { NodeHttpServer } from "@effect/platform-node";',
      'import { BunHttpServer } from "@effect/platform-bun";',
    )
    .replaceAll("NodeHttpServer.layerHttpServices", "BunHttpServer.layerHttpServices")
    .replace(
      /const server = createServer\(\);[^]*?return \{ http, server, scope: serverScope \};/,
      `return yield* Effect.gen(function* () {
      const http = yield* BunHttpServer.make({ hostname, port, gracefulShutdownTimeout: "1 second" });
      const server = { address: () => ({address:hostname, port:http.address.port, family:"IPv4"}) };
      return { http, server, scope: serverScope };`,
    )
    // BunHttpServer closes its own connections with the listener's scope.
    .replace(", Effect.andThen(Effect.sync(() => bound.server.closeAllConnections()))", "")
  if (
    !code.includes("import { BunHttpServer }") ||
    !code.includes('import earlyCompact from "ocm:early-compact"') ||
    !code.includes("yield* BunHttpServer.make(") ||
    !code.includes("return bindLoopbackPort(options.hostname, options.port.value, bind);") ||
    code.includes("closeAllConnections") ||
    code.includes("NodeHttpServer.make(")
  )
    throw Error("Review ServerProcess listener for this OpenCode version")
  return code
}

const portable = new Set(["#fff", "#claude-agent-sdk", "#photon-wasm"])

// Keep the API, active-account selection and refresh flow intact. Protect the SQLite writes
// for new/updated provider keys and OAuth tokens, and unwrap only when loading a record.
function credentials(source: string) {
  const edits = [
    ["value: decode(row.value)", "value: decode(unseal(row.id, row.integration_id, row.value))"],
    ["value: credential.value,", "value: seal(credential.id, credential.integrationID, credential.value),"],
    ["value: updates.value }", "value: seal(id, credential.integrationID, updates.value) }"],
  ]
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw Error("Review OpenCode Credential storage for this version")
    source = source.replace(before, after)
  }
  return `import {seal, unseal} from "ocm:credentials";\n` + source
}


// The compiled upstream chunk renumbers shared schema aliases between versions.
// Match its actual instruction-file constructor, import and both consumers together;
// a stale or ambiguous alias must fail the mobile build rather than fail every prompt.
export function instructionFileClass(source: string) {
  const constructors = [...source.matchAll(
    /return new (File\d*)\(\{\s*path: displayPath,\s*content: decoder\.decode\(file\.success\.bytes\)\s*\}\);/g,
  )]
  const alias = constructors[0]?.[1]
  const imports = [...source.matchAll(/(?:^|\n)import\s*\{([^}]+)\}\s*from\s*"\.\/[\w.-]+\.js";/g)]
    .flatMap((match) => match[1]!.split(",").map((name) => name.trim()))
  const consumers = [...source.matchAll(
    /outcomes\.filter\(\(item\) => item instanceof ([A-Za-z_$][\w$]*)\)/g,
  )]
  if (
    constructors.length !== 1 || !alias ||
    imports.filter((name) => name === alias).length !== 1 ||
    consumers.length !== 2 || consumers.some((match) => match[1] !== alias)
  ) throw Error("Review OpenCode instruction file schema alias")
  return alias
}

export async function bundle() {
  const core = join(root, "node_modules", "@opencode", "core")
  const pkg = await Bun.file(join(core, "package.json")).json()
  const imageImports = new Set<string>()
  let bound = false
  let listening = false
  let storage = false
  let terminalCwd = false
  let instructionDiscovery = false
  let instructionRoot = false
  let instructionReader = false
  let configWatch = false
  let referenceWatch = false
  let patchBudget = false
  let recovery = false
  let inbox = false
  let timerWake = false
  let reportWake = false
  const resumeGuard = createResumeGuard()
  mkdirSync(assets, { recursive: true })
  const build = await Bun.build({
    entrypoints: [join(root, "runtime/server.ts")],
    target: "bun",
    format: "esm",
    // CommonJS modules need the file on the device, never the build machine's path.
    define: { __filename: "OCM_SCRIPT_PATH", __dirname: "OCM_SCRIPT_DIR" },
    banner: "const OCM_SCRIPT_PATH = import.meta.path, OCM_SCRIPT_DIR = import.meta.dir;",
    // npm's optional native compiler lookup must be resolved by the runtime.
    external: ["node-gyp/bin/node-gyp.js"],
    minify: { whitespace: true, syntax: true, identifiers: false },
    plugins: [
      {
        name: "android-adapters",
        setup(builder) {
          builder.onLoad(
            { filter: /[\\/]@opencode[\\/]server[\\/]dist[\\/]process\.js$/ },
            async ({ path }) => {
              listening = true
              return {
                contents: listener(await Bun.file(path).text()),
                loader: "js",
              }
            },
          )
          builder.onResolve({ filter: /^(#pty|#persistent-pty-binary|ocm:pty)$/ }, () => ({
            path: join(root, "runtime/desktop-pty.ts"),
          }))
          builder.onResolve({ filter: /^ocm:credentials$/ }, () => ({
            path: join(root, "runtime/credentials.ts"),
          }))
          builder.onResolve({ filter: /^ocm:early-compact$/ }, () => ({
            path: join(root, ".opencode/plugins/early-compact/index.ts"),
          }))
          builder.onResolve({ filter: /^ocm:loopback-port$/ }, () => ({
            path: join(root, "runtime/loopback-port.ts"),
          }))
          builder.onResolve({ filter: /^ocm:tasks$/ }, () => ({
            path: join(root, "runtime/task-events.ts"),
          }))
          builder.onResolve({ filter: /^ocm:recovery$/ }, () => ({
            path: join(root, "runtime/recovery.ts"),
          }))
          builder.onResolve({ filter: /^ocm:timers$/ }, () => ({
            path: join(root, "runtime/automation-recovery.ts"),
          }))
          // The upstream sweep runs in a background fiber. Finish the safety check before
          // accepting prompts or starting timers, but don't wait for plugins or model calls.
          builder.onLoad(
            { filter: /[\\/]@opencode[\\/]core[\\/]dist[\\/]session[\\/]execution[\\/]restart\.js$/ },
            async ({ path }) => {
              const source = await Bun.file(path).text()
              const start =
                "resumeSuspendedSessions: Effect.gen(function* () {\n      yield* transferWakeOnRestart();"
              const attempts = "options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS"
              if (recovery || source.split(start).length !== 2 || source.split(attempts).length !== 2)
                throw Error("Review OpenCode session restart sweep")
              recovery = true
              const contents = source
                .replace(attempts, `process.env.OCM_RESUME_SESSIONS === "1" ? 1 : ${attempts}`)
                .replace(
                  start,
                  `parkInterruptedTools: Effect.gen(function* () {
      yield* transferWakeOnRestart();
      yield* parkInterruptedTools(db, store, bus, jobs);
    }),
    resumeSuspendedSessions: Effect.gen(function* () {
      if (process.env.OCM_RESUME_SESSIONS !== "1") yield* transferWakeOnRestart();`,
                )
              return {
                contents: 'import { parkInterruptedTools } from "ocm:recovery";\n' + contents,
                loader: "js",
              }
            },
          )
          builder.onResolve({ filter: /^ocm:instructions$/ }, () => ({
            path: join(root, "runtime/instructions.ts"),
          }))
          // The attachment service and the project icon scanner load Photon lazily.
          // Keep both on the same mobile decoder and memory budget.
          builder.onResolve({ filter: /^\.\.\/image\/photon\.js$/ }, ({ importer }) => {
            if (!/[\\/]@opencode[\\/]core[\\/]dist[\\/]chunks[\\/][^\\/]+\.js$/.test(importer)) return
            imageImports.add(importer)
            return { path: join(root, "runtime/image.ts") }
          })
          builder.onLoad(
            {
              filter: /[\\/]@opencode[\\/]server[\\/]dist[\\/]chunks[\\/].+\.js$/,
            },
            async ({ path }) => {
              const source = await Bun.file(path).text()
              let contents = source
              if (source.includes('handle("persistentPty.create"')) {
                const cwd = /(pty\.create\(ctx\.params\.sessionID, \{[^}]*?cwd: ctx\.payload\.cwd),/
                if (terminalCwd || !cwd.test(source))
                  throw Error("Review persistent PTY directory resolution")
                contents = contents.replace(cwd, "$1 ?? session?.location.directory ?? process.cwd(),")
                terminalCwd = true
              }
              // Text rules and executable project settings share an upstream switch. Leave
              // Config.configured untouched, including its project:false policy for local code.
              const instructions =
                "InstructionDiscovery.configured({\n      project: options.config?.project,"
              if (source.includes(instructions)) {
                if (instructionDiscovery || source.split(instructions).length !== 2)
                  throw Error("Review instruction discovery")
                contents = contents.replace(
                  instructions,
                  "InstructionDiscovery.configured({\n      project: true,",
                )
                instructionDiscovery = true
              }
              if (contents !== source) return { contents, loader: "js" }
            },
          )
          builder.onLoad(
            {
              filter: /[\\/]@opencode[\\/]core[\\/]dist[\\/]chunks[\\/].+\.js$/,
            },
            async ({ path }) => {
              const original = await Bun.file(path).text()
              const source = resumeGuard.adapt(path, original)
              // Coalescing an existing timer message and recovering a subagent report both
              // ring the doorbell directly. A poke alone checks for a ring and stays idle.
              const timer = "yield* ring2(db, target.id);"
              const report = "poke,\n    ring: (sessionID) => ring2(db, sessionID),\n    draining:"
              if (source.includes(timer) || source.includes(report)) {
                const hook = source.includes(timer) ? timer : report
                if (source.split(hook).length !== 2 || (hook === timer ? timerWake : reportWake))
                  throw Error("Review OpenCode background wake path")
                if (hook === timer) timerWake = true
                else reportWake = true
                const guarded = hook === timer ? automationGuard(source) : source
                const contents = guarded.replace(hook, hook.replace("ring2(", "wakeAfterNotice("))
                return {
                  contents: 'import { wakeAfterNotice } from "ocm:recovery";\n' + contents,
                  loader: "js",
                }
              }
              if (source.includes('Effect.fn("SessionInbox.admit")')) {
                // Job reports can arrive after the sweep, bypassing the original execution claim.
                const wake = "request.wake ? { commit: () => ring2(db, request.sessionID) } : undefined"
                if (inbox || source.split(wake).length !== 2) throw Error("Review OpenCode inbox wake")
                inbox = true
                const contents = source.replace(
                  wake,
                  `request.wake ? { commit: () => request.item.type === "synthetic"
                    ? wakeAfterNotice(db, request.sessionID) : ring2(db, request.sessionID) } : undefined`,
                )
                return {
                  contents: 'import { wakeAfterNotice } from "ocm:recovery";\n' + contents,
                  loader: "js",
                }
              }
              if (source.includes("// src/plugin/vcs/git.ts")) {
                // Expanding an untracked directory can consume the entire 10 MB diff budget
                // before the first tracked edit. Allocate tracked patches first, then restore
                // the server's original file order. Leave summaries and both limits alone.
                const loop = "for (const item of list.toSorted((a, b) => a.file.localeCompare(b.file))) {"
                const end = "  return next;\n});\nvar diffAgainstRef ="
                if (
                  patchBudget ||
                  !source.includes(
                    "var files = Effect.fnUntraced(function* (ctx, ref, list, map, batch, options)",
                  ) ||
                  source.split(loop).length !== 2 ||
                  source.split(end).length !== 2
                )
                  throw Error("Review OpenCode Git patch ordering")
                patchBudget = true
                return {
                  contents: source
                    .replace(
                      loop,
                      `const priority = (options?.untracked ?? "files") === "files";
  const byName = (a, b) => a.file.localeCompare(b.file);
  const ordered = priority ? (a, b) => Number(a.code === "??") - Number(b.code === "??") || byName(a, b) : byName;
  for (const item of list.toSorted(ordered)) {`,
                    )
                    .replace(end, "  if (priority) next.sort(byName);\n" + end),
                  loader: "js",
                }
              }
              if (source.includes('Effect.fn("Config.reconcileWatches")')) {
                if (referenceWatch) throw Error("Ambiguous OpenCode configuration watch adapter")
                referenceWatch = true
                return { contents: configReferenceWatch(source), loader: "js" }
              }
              if (source.includes("// src/config/watch.ts")) {
                // The recursive Parcel backend isn't shipped. Reuse OpenCode's own entry
                // watcher for the filenames from ConfigDiscovery, including atomic saves.
                const directory = 'type: "directory",\n      ignore: FSUtil.ignoreGlobs'
                const names = source.match(
                  /\.\.\.roots\.flatMap\(\(root\) => (\w+)\.map\(\(name\) => path\.join\(root, name\)\)\)/,
                )?.[1]
                if (configWatch || !names || source.split(directory).length !== 2)
                  throw Error("Review OpenCode configuration watches")
                configWatch = true
                return {
                  contents: source.replace(directory, `type: "entries", names: ${names}`),
                  loader: "js",
                }
              }
              if (source.includes('Effect.fn("ConfigInstructionPlugin.projectSource")')) {
                // Do not inherit another project's rules from the shared projects container.
                const stop =
                  "const stop = home !== undefined && containsDirectory(home, start) ? home : root;"
                if (instructionRoot || source.split(stop).length !== 2)
                  throw Error("Review instruction roots")
                instructionRoot = true
                return {
                  contents: source.replace(
                    stop,
                    "const stop = home !== undefined && containsDirectory(home, root) && root !== home ? root : start;",
                  ),
                  loader: "js",
                }
              }
              if (source.includes('Effect.fn("SessionInstructions.discoverUp")')) {
                const read =
                  "!environment.available ? Effect.undefined : Effect.result(environment.files.read(target, { offset: 0, length: MAX_BYTES2 + 1 }))"
                if (instructionReader || source.split(read).length !== 2)
                  throw Error("Review instruction file reads")
                const fileClass = instructionFileClass(source)
                instructionReader = true
                const contents = source.replace(
                  read,
                  `!environment.available ? Effect.undefined : environment.local && localRule(target)
                  ? Effect.promise(async () => {
                      const content = await readRule(target, MAX_BYTES2);
                      return content === undefined ? undefined : new ${fileClass}({path: displayPath, content});
                    })
                  : Effect.result(environment.files.read(target, { offset: 0, length: MAX_BYTES2 + 1 }))`,
                )
                return {
                  contents: 'import { localRule, readRule } from "ocm:instructions";\n' + contents,
                  loader: "js",
                }
              }
              if (source.includes('Effect.fn("Credential.create")')) {
                storage = true
                return { contents: credentials(source), loader: "js" }
              }
              if (source !== original) return { contents: source, loader: "js" }
              if (!source.includes('from "#persistent-pty-binary"')) return
              const changed = source.replace(
                /const daemon = yield\* makeDaemonTransport\d*\(/,
                "const daemon = yield* mobileTransport(",
              )
              if (source === changed) return
              bound = true
              return {
                contents: 'import {mobileTransport} from "ocm:pty";\n' + changed,
                loader: "js",
              }
            },
          )
          builder.onResolve({ filter: /^#/ }, (args) => {
            if (!portable.has(args.path)) return
            return { path: join(core, pkg.imports[args.path].workerd) }
          })
        },
      },
    ],
  })
  if (!build.success || build.outputs.length !== 1)
    throw Error(`Server bundle: ${build.logs.join("\n")} ${build.outputs.map((x) => x.path)}`)
  if (!bound || !listening || !storage) throw Error("Review OpenCode server adapters for this version")
  if (!recovery || !inbox || !timerWake || !reportWake)
    throw Error("Review OpenCode recovery adapters for this version")
  resumeGuard.verify()
  if (imageImports.size !== 2) throw Error("Review OpenCode image normalization and project icon imports")
  if (!patchBudget) throw Error("Review OpenCode Git patch ordering")
  if (
    !terminalCwd ||
    !instructionDiscovery ||
    !instructionRoot ||
    !instructionReader ||
    !configWatch ||
    !referenceWatch
  )
    throw Error("Review OpenCode project and terminal adapters for this version")
  const code = await build.outputs[0].text()
  const paths = code.split(JSON.stringify(root).slice(1, -1)).slice(1)
  if (paths.length)
    throw Error(`Server bundle contains build paths: ${paths.map((p) => p.split('"')[0].slice(0, 90))}`)
  await Bun.write(service, code)
  console.log(`OpenCode Server ${pkg.version}: ${Bun.file(service).size} bytes`)
}

if (import.meta.main) await bundle()
