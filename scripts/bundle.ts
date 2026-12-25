import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { root } from "./native"

export const assets = join(root, ".build", "assets")
export const service = join(assets, "server.mjs")

// Keep OpenCode's dispatch, auth, scopes and all handlers. Effect's Node upgrade path expects a
// Node socket; use its native Bun listener for HTTP, SSE and WebSocket requests on both platforms.
function listener(source: string) {
  // The SDK and the HTTP app use the same host-local plugin registry. Register
  // before startup recovery so a resumed session also gets the pre-step hook.
  const boot = "if (lifecycle) {\n      yield* installRestartContinuity(context)"
  if (source.split(boot).length !== 2) throw Error("Review OpenCode server boot and session recovery")
  const code = source
    .replace(
      'import { createServer } from "node:http";',
      `import { SdkPlugins } from "@opencode/core/plugin/sdk";
import { PluginPromise } from "@opencode/core/plugin/promise";
import earlyCompact from "ocm:early-compact";`,
    )
    .replace(
      boot,
      `yield* Context.get(context, SdkPlugins.Service).register(PluginPromise.fromPromise(earlyCompact));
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

export async function bundle() {
  const core = join(root, "node_modules", "@opencode", "core")
  const pkg = await Bun.file(join(core, "package.json")).json()
  let bound = false
  let listening = false
  let storage = false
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
              return { contents: listener(await Bun.file(path).text()), loader: "js" }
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
          builder.onLoad(
            { filter: /[\\/]@opencode[\\/]core[\\/]dist[\\/]chunks[\\/].+\.js$/ },
            async ({ path }) => {
              const source = await Bun.file(path).text()
              if (source.includes('Effect.fn("Credential.create")')) {
                storage = true
                return { contents: credentials(source), loader: "js" }
              }
              if (!source.includes('from "#persistent-pty-binary"')) return
              const changed = source.replace(
                /const daemon = yield\* makeDaemonTransport\d*\(/,
                "const daemon = yield* mobileTransport(",
              )
              if (source === changed) return
              bound = true
              return { contents: 'import {mobileTransport} from "ocm:pty";\n' + changed, loader: "js" }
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
  const code = await build.outputs[0].text()
  const paths = code.split(JSON.stringify(root).slice(1, -1)).slice(1)
  if (paths.length)
    throw Error(`Server bundle contains build paths: ${paths.map((p) => p.split('"')[0].slice(0, 90))}`)
  await Bun.write(service, code)
  console.log(`OpenCode Server ${pkg.version}: ${Bun.file(service).size} bytes`)
}

if (import.meta.main) await bundle()
