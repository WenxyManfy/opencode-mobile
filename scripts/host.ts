import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { entry } from "./bundle"
import { dirs, work, scratch, ensure } from "./tools"
import { root } from "./native"
import versions from "../versions.json"

const test = Bun.argv[2] === "test"
const home = test ? mkdtempSync(join(scratch, "ocmobile-host-")) : join(work, "desktop")
dirs(home)
ensure([entry])
const args = test ? ["test", "--lib"] : ["run", "--example", "preview", "--features", "preview"]
const extra = Bun.argv.slice(3)
const result = Bun.spawnSync(
  [
    "cargo",
    `+${versions.rust}`,
    ...args,
    "--jobs",
    "4",
    "--locked",
    "--message-format=short",
    "--",
    ...extra,
  ],
  {
    cwd: root,
    stdout: "inherit",
    stderr: "pipe",
    maxBuffer: 12 << 20,
    env: {
      ...process.env,
      OCM_HOME: home,
      OCM_RUNTIME: entry,
      OCM_TEST_HOME: test ? home : undefined,
      RUST_MIN_STACK: "12582912",
    },
  },
)
if (test) rmSync(home, { recursive: true, force: true })
const output = result.stderr.toString()
await Bun.write(join(work, "host-compile.log"), output)
console.log(
  output
    .split("\n")
    .filter(
      (x) =>
        !x.startsWith("   Compiling") &&
        !x.includes("warning:") &&
        !x.includes("upstream\\rune") &&
        !x.includes("warnings ("),
    )
    .join("\n")
    .slice(-1800),
)
if (!result.success) process.exit(result.exitCode || 1)
