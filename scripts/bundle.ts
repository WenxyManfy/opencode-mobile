import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { root } from "./native"

export const assets = join(root, ".build", "assets")
export const entry = join(assets, "runtime.mjs")

// The SDK exposes portable fallbacks for optional desktop native modules.
// Keep Bun's SQLite, JS runtime, HTTP and TLS adapters.
const portable = new Set(["#pty", "#persistent-pty-binary", "#fff", "#claude-agent-sdk", "#photon-wasm"])
export async function bundle() {
  const core = join(root, "node_modules", "@opencode", "core")
  const pkg = await Bun.file(join(core, "package.json")).json()
  mkdirSync(assets, { recursive: true })
  const build = await Bun.build({
    entrypoints: [join(root, "runtime", "main.ts")],
    target: "bun",
    format: "esm",
    minify: { whitespace: true, syntax: true, identifiers: false },
    plugins: [
      {
        name: "android-adapters",
        setup(builder) {
          builder.onResolve({ filter: /^#/ }, (args) => {
            if (!portable.has(args.path)) return
            return { path: join(core, pkg.imports[args.path].workerd) }
          })
        },
      },
    ],
  })
  if (!build.success || build.outputs.length !== 1)
    throw Error(`SDK bundle: ${build.logs.join("\n")} ${build.outputs.map((x) => x.path)}`)
  await Bun.write(entry, build.outputs[0])
  console.log(`OpenCode SDK ${pkg.version}: ${build.outputs[0].size} bytes`)
}

if (import.meta.main) await bundle()
