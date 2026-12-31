import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { root, llvm, target, android, sdk } from "./native"
import { documents } from "./documents"
import { phoneLayout } from "./phone-layout"
import { mobileLocale } from "./mobile-locale"
import { mobileAttachments } from "./mobile-attachments"
import { taskLinks } from "./task-links"
import { projectSkillPreview } from "./project-skill-preview"
import { projectExportDocuments, projectExportLayout } from "./project-export-ui"
import { touchFixes } from "./touch-fixes"
import versions from "../versions.json"

// Build the actual Desktop workspace. Platform changes apply only to the disposable copy.
const base = join(root, "upstream/opencode/packages/desktop")
// Same shipping features as apps/desktop/scripts/release.ps1 (the developer Storybook is separate).
const shipping = "embed-plugins,knobs,office,perf-monitor"
const staging = join(root, ".build/port")
export const desktop = join(staging, "packages/desktop")
export const artifacts = join(root, "target/desktop")
export const output = join(artifacts, target, "debug", "libopencode_desktop.so")
export const client = join(root, "target/pc/debug/opencode-desktop.exe")
const read = (path: string) => readFileSync(path, "utf8")
function put(path: string, value: string) {
  if (!existsSync(path) || read(path) !== value) writeFileSync(path, value)
}

// Android has only 128 pthread keys per process. Desktop alone declares hundreds of thread
// locals. Use Rune's single-key TLS bank; its macro expands to std::thread_local! on the host.
function threadLocals(path: string, src: string) {
  if (!src.includes("thread_local!") && !src.includes("thread::LocalKey")) return src
  const crate = path.split("/", 2).join("/")
  const manifest = read(join(base, crate, "Cargo.toml"))
  const tls = /^rune[.\s]/m.test(manifest) ? "rune::tls" : "rune_core::tls"
  if (tls === "rune_core::tls" && !/^rune-core[.\s]/m.test(manifest)) {
    // The standalone telemetry transport has no Rune dependency and just one key.
    if (crate === "crates/otlp-lite") return src
    throw Error(`Review thread local storage in ${path}`)
  }
  return src
    .replace(/^(\s*)(?:std::)?thread_local!/gm, `$1${tls}::thread_local!`)
    .replaceAll("std::thread::LocalKey", `${tls}::LocalKey`)
    .replace(", thread::LocalKey};", `};\nuse ${tls}::LocalKey;`)
}

// Rust's default Android TLS implementation lazily consumes one Bionic key for each of
// these statics. Count the symbols before stripping and leave at least half for ART, the
// graphics driver and other native libraries. Zero would indicate a changed symbol format.
export function checkThreadLocals(file: string) {
  const bytes = readFileSync(file)
  const marker = Buffer.from("__RUST_STD_INTERNAL_VAL")
  let count = 0
  for (let pos = bytes.indexOf(marker); pos >= 0; pos = bytes.indexOf(marker, pos + marker.length)) count++
  if (!count || count > 64) throw Error(`Review Android TLS usage: ${count} Rust thread locals`)
  console.log(`Android: ${count} Rust thread locals outside Rune's shared bank`)
}

function adapt(path: string, change: (src: string) => string) {
  const src = read(join(base, path))
  const result = change(src)
  if (result === src) throw Error(`Review Desktop platform adapter: ${path}`)
  put(join(desktop, path), threadLocals(path, result))
}


// Rune's updater cannot expose tar_zst on mobile. Reuse its exact pinned portable
// extractor AND its crate-root confinement module, with the feature and Unicode
// dependency needed by the original case-folded and on-disk symlink checks.
export function portableTarZstManifest(source: string, rune: string) {
  const reexportDependency = 'rune-update = { workspace = true, features = ["tar-zst"] }'
  if (
    source.split(reexportDependency).length !== 2 ||
    source.includes("[features]") ||
    source.includes(`[target.'cfg(target_os = "android")'.dependencies]`)
  ) throw Error("Review portable tar-zst manifest")
  return source +
    `\n[features]\ndefault = ["tar-zst"]\ntar-zst = ["dep:rune-zstd", "dep:rune-unicode"]\n` +
    `\n[target.'cfg(target_os = "android")'.dependencies]\nrune-zstd = { path = "../../${rune}/crates/rune-zstd", optional = true }\nrune-unicode = { path = "../../${rune}/crates/rune-unicode", optional = true }\n`
}

export function portableTarZstLib(source: string, rune: string) {
  const reexport = "pub use rune_update::tar_zst::*;"
  if (source.split(reexport).length !== 2) throw Error("Review portable tar-zst re-export")
  return source.replace(
    reexport,
    `#[cfg(not(target_os = "android"))]
pub use rune_update::tar_zst::*;
#[cfg(target_os = "android")]
#[path = "../../../${rune}/crates/rune-update/src/path_confinement.rs"]
pub(crate) mod path_confinement;
#[cfg(target_os = "android")]
#[path = "../../../${rune}/crates/rune-update/src/tar_zst/mod.rs"]
mod portable;
#[cfg(target_os = "android")]
pub use portable::*;`,
  )
}

export function prepare(device = true) {
  const stamp = join(staging, "revision")
  if (!existsSync(stamp) || read(stamp) !== versions.commit) {
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(desktop, { recursive: true })
    cpSync(base, desktop, {
      recursive: true,
      filter: (p) => !["target", "docs", "node_modules"].includes(relative(base, p)),
    })
  }
  const tls = join(staging, "tls-revision")
  if (!existsSync(stamp) || !existsSync(tls) || read(tls) !== versions.commit) {
    for (const entry of new Bun.Glob("**/*.rs").scanSync(base)) {
      const path = entry.replaceAll("\\", "/")
      if (!/^(apps\/desktop|(?:crates|features)\/[^/]+)\/src\//.test(path)) continue
      const src = read(join(base, path))
      const result = threadLocals(path, src)
      if (result !== src) put(join(desktop, path), result)
    }
    put(tls, versions.commit)
    put(stamp, versions.commit)
  }
  const rune = relative(desktop, join(root, "upstream/rune")).replaceAll("\\", "/")
  adapt("Cargo.toml", (source) =>
    source
      .replace(
        /^(\S+) = \{ (.*?)git = "https:\/\/github.com\/anomalyco\/rune", rev = "([0-9a-f]+)"/gm,
        (_, id, prefix, rev) => {
          if (rev !== versions.rune) throw Error("Rune revision changed")
          const dir =
            id === "rune-theme-opencode"
              ? "themes/opencode"
              : `crates/${id === "rune-kit" ? "rune-kit-core" : id}`
          return `${id} = { ${prefix}path = "${rune}/${dir}"`
        },
      )
      .replace(
        /\[profile.dev\][\s\S]*?(?=\[profile.release\])/,
        "[profile.dev]\ndebug = 0\nincremental = false\ndebug-assertions = false\n\n",
      ),
  )
  adapt("apps/desktop/Cargo.toml", (src) =>
    src
      .replace("[lib]", '[lib]\ncrate-type = ["rlib", "cdylib"]')
      .replace(
        'not(any(target_os = "windows", target_os = "macos"))',
        'not(any(target_os = "windows", target_os = "macos", target_os = "android"))',
      )
      .replace(
        "[dependencies]",
        `[target.'cfg(target_os = "android")'.dependencies]\nlibc = "0.2"\nrune-core.workspace = true\nrune = { workspace = true, features = ["gles"] }\n\n[dependencies]`,
      ),
  )
  adapt(
    "apps/desktop/src/lib.rs",
    (src) =>
      src.replaceAll(
        'any(target_os = "windows", target_os = "macos")',
        'any(target_os = "windows", target_os = "macos", target_os = "android")',
      ) + '\n#[cfg(target_os = "android")]\nmod android;\n',
  )
  // Android uses the system allocator. The monitor must skip mimalloc's Linux-only arena API.
  adapt("apps/desktop/src/shell/perf/process.rs", (src) =>
    src.replaceAll(
      'any(target_os = "windows", target_os = "macos"',
      'any(target_os = "windows", target_os = "macos", target_os = "android"',
    ),
  )
  put(join(desktop, "apps/desktop/src/android.rs"), read(join(root, "android/desktop.rs")))
  const androidModules = join(desktop, "apps/desktop/src/android")
  mkdirSync(androidModules, { recursive: true })
  put(join(androidModules, "project_zip.rs"), read(join(root, "android/project_zip.rs")))
  put(join(androidModules, "import.rs"), read(join(root, "android/phone/import.rs")))
  if (device) {
    put(join(androidModules, "project_export.rs"), read(join(root, "android/project_export.rs")))
    put(join(androidModules, "project_export_handoff.rs"), read(join(root, "android/phone/project_export_handoff.rs")))
    put(join(androidModules, "export.rs"), read(join(root, "android/phone/export.rs")))
  }
  documents(device ? projectExportDocuments(adapt) : adapt)
  // Android has one SurfaceView, so it cannot use Desktop's multi-window loop. Get the same
  // persistent first window ID as the desktop launcher. An empty ID drops every tab/draft write.
  adapt("features/windows/src/registry.rs", (src) =>
    src.replace("if host::harness_writes() {", 'if cfg!(target_os = "android") || host::harness_writes() {'),
  )
  adapt("apps/desktop/src/workspace/windows/open.rs", (src) =>
    src.replaceAll(
      "if !s.persists() || s.window.id.is_empty() {",
      'if cfg!(target_os = "android") || !s.persists() || s.window.id.is_empty() {',
    ),
  )
  // Both builds share the staging tree. Restore the upstream views when returning to Windows.
  const mobile = (path: string, change: (src: string) => string) => {
    if (device) adapt(path, change)
    else put(join(desktop, path), threadLocals(path, read(join(base, path))))
  }
  phoneLayout(mobileLocale(touchFixes(projectExportLayout(mobile))))
  mobileAttachments(mobile)
  taskLinks(mobile)
  projectSkillPreview(mobile)
  adapt("apps/desktop/src/workspace/lifecycle/launch/last_exit/os/unix.rs", (src) =>
    src.replace(/fn siginfo_fault_addr[^]*?\n}/, (fn) =>
      fn.replaceAll('target_os = "linux"', 'any(target_os = "linux", target_os = "android")'),
    ),
  )
  adapt("apps/desktop/src/app.rs", (src) =>
    src.replace(
      "let a = rune::extra_args();",
      `#[cfg(target_os = "android")]
    if name == "--directory" {
        return std::env::var("HOME").ok().map(|home| format!("{home}/projects/Workspace"));
    }
    let a = rune::extra_args();`,
    ),
  )
  // CEF has no Android sidecar. Keep Desktop's native panels, with their unsupported-engine state.
  adapt("crates/browser-pane/src/sidecar.rs", (src) =>
    src.replace(
      "if Self::engine_configured() {",
      'if cfg!(target_os = "android") { EngineStatus::Unsupported } else if Self::engine_configured() {',
    ),
  )
  adapt(
    "crates/browser-pane/src/installer.rs",
    (src) =>
      src +
      `\n#[cfg(target_os = "android")]\nfn short_socket_dir(tmp: &Path) -> PathBuf { tmp.join("browser") }\n`,
  )
  adapt("crates/browser-pane/src/transport/cpu_slots/os.rs", (src) =>
    src.replace(
      "#[cfg(unix)]\n#[allow(unsafe_code)]\nfn create_unlinked_posix_shm",
      `#[cfg(target_os = "android")]
fn create_unlinked_posix_shm(_: usize) -> Option<OwnedFd> { None }
#[cfg(all(unix, not(target_os = "android")))]
#[allow(unsafe_code)]
fn create_unlinked_posix_shm`,
    ),
  )
  // Rune's mobile updater excludes tar_zst; the portable extractor is also a browser dependency.
  adapt("crates/tar-zst/Cargo.toml", (src) => portableTarZstManifest(src, rune))
  adapt("crates/tar-zst/src/lib.rs", (src) => portableTarZstLib(src, rune))
  adapt("crates/opencode-kit/src/client.rs", (src) => {
    const client = src.replace(
      'std::env::var("OPENCODE_SERVER_PASSWORD")\n            .ok()',
      `std::env::var("OPENCODE_SERVER_PASSWORD")
            .ok().filter(|_| std::env::var("OPENCODE_SERVER_URL").as_deref() == Ok(clean.as_str()))`,
    )
    if (client === src) throw Error("Review Desktop server password scope")
    return device ? client + "\n" + read(join(root, "android/phone/vcs_client.rs")) : client
  })
  adapt("apps/desktop/src/shell/view/mod.rs", (src) =>
    src
      .replace(
        'cfg!(target_arch = "wasm32") && touch',
        'cfg!(any(target_arch = "wasm32", target_os = "android")) && touch',
      )
      .replace(
        'let root = el().key("zoom");',
        `let root = el().key("zoom");
    #[cfg(target_os = "android")]
    let root = if crate::android::intercepts_back(s) { root.on_back_gesture(crate::android::back) } else { root };`,
      ),
  )
  adapt("crates/win-install/src/product.rs", (src) =>
    src.replace(
      "use rune_update::win_install::folder_of;",
      `#[cfg(not(target_os = "android"))]\nuse rune_update::win_install::folder_of;
#[cfg(target_os = "android")]
fn folder_of(name: &str) -> String { name.replace(['(', ')'], "").split_whitespace().collect::<Vec<_>>().join(" ") }`,
    ),
  )
  adapt("crates/terminal/build.rs", (src) =>
    src
      .replace(
        "fn emit_link(archive: &Path, target: &str) {",
        `$&
    // Ghostty's freestanding Wuffs shim exports weak, hidden calloc/free stubs. On ELF they
    // otherwise intercept even Rust's allocations in this shared library. Keep them local to
    // their own object, including for an existing cache entry or an offline archive override.
    if target == "aarch64-linux-android" {
        let dir = cargo_out_dir().join("bionic");
        fs::create_dir_all(&dir).expect("create Android archive directory");
        let status = Command::new(cargo_env("OCM_OBJCOPY"))
            .args(["--localize-symbol=calloc", "--localize-symbol=free", "--localize-symbol=memset"])
            .arg(archive).arg(dir.join("libghostty-vt.a"))
            .status().expect("run NDK llvm-objcopy");
        assert!(status.success(), "prepare Android Ghostty library");
        println!("cargo:rerun-if-changed={}", archive.display());
        println!("cargo:rerun-if-env-changed=OCM_OBJCOPY");
        println!("cargo:rustc-link-search=native={}", dir.display());
        println!("cargo:rustc-link-lib=static=ghostty-vt");
        return;
    }`,
      )
      .replace(
        '"aarch64-apple-darwin" => Ok("aarch64-macos"),',
        '"aarch64-linux-android" => Ok("aarch64-linux-android"),\n        $&',
      )
      .replace(
        '!target.starts_with("wasm32")',
        '!target.starts_with("wasm32") && !target.contains("android") && !target.contains("windows")',
      )
      .replace(
        'if target.starts_with("wasm32") {\n        ("ReleaseSmall"',
        'if target.starts_with("wasm32") || target.contains("android") || target.contains("windows") {\n        ("ReleaseSmall"',
      )
      .replace(
        'let prefix = scratch.join("out");',
        `if target.contains("android") {
            // Only the static archive enters the APK. Avoid symlinking the unused .so on Windows.
            let file = build_src.join("build.zig");
            let recipe = fs::read_to_string(&file).map_err(|e| e.to_string())?;
            fs::write(file, recipe.replace("shared.install(b.getInstallStep());", "")).map_err(|e| e.to_string())?;
        }
        let prefix = scratch.join("out");`,
      ),
  )
}

export function compile(device: boolean) {
  if (device && !sdk) throw Error("Set ANDROID_HOME to the Android SDK directory")
  if (process.platform !== "win32") throw Error("This preview build targets a Windows x64 build host")
  prepare(device)
  const clang = join(llvm, "clang.exe")
  const arch = `--target=${target}${android.min}`
  const zig = "D:/tools/zig/zig-x86_64-windows-0.17.0/zig.exe"
  const p = Bun.spawnSync(
    [
      "cargo",
      `+${versions.rust}`,
      "build",
      "--keep-going",
      "--message-format=human",
      "-p",
      "opencode-desktop",
      "--no-default-features",
      "--features",
      device ? `${shipping},browser` : shipping,
      "--jobs",
      "4",
      ...(device ? ["--lib", "--target", target] : ["--bin", "opencode-desktop"]),
    ],
    {
      cwd: desktop,
      stderr: "pipe",
      stdout: "inherit",
      maxBuffer: 48 << 20,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: device ? artifacts : join(root, "target/pc"),
        CARGO_NET_GIT_FETCH_WITH_CLI: "true",
        OPENCODE_RUNE_EMBED_PLUGINS: "1",
        OPENCODE_RUNE_VERSION: versions.opencode,
        OPENCODE_RUNE_BUILD_CHANNEL: "stable",
        ...(device ? { CARGO_PROFILE_DEV_OPT_LEVEL: "1", CARGO_PROFILE_DEV_CODEGEN_UNITS: "64" } : {}),
        ZIG: process.env.ZIG ?? (existsSync(zig) ? zig : undefined),
        GHOSTTY_VT_LIB: device ? process.env.OCM_GHOSTTY_ANDROID : process.env.OCM_GHOSTTY_WINDOWS,
        OCM_OBJCOPY: join(llvm, "llvm-objcopy.exe"),
        CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: clang,
        CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: `-Clink-arg=${arch} -Clink-arg=-Wl,-z,max-page-size=16384 -Clink-arg=-Wl,-z,defs`,
        CC_aarch64_linux_android: clang,
        CFLAGS_aarch64_linux_android: arch,
        AR_aarch64_linux_android: join(llvm, "llvm-ar.exe"),
      },
    },
  )
  const log = p.stderr.toString()
  writeFileSync(join(staging, device ? "android.log" : "windows.log"), log)
  console.log(
    (p.success
      ? log.split("\n").filter((l) => l.includes("Finished"))
      : log
          .split("\n")
          .filter((l) => l.length < 1500 && !l.includes("warning:") && !l.startsWith("   Compiling"))
    )
      .join("\n")
      .slice(-3200),
  )
  if (!p.success) throw Error(`Desktop ${device ? "Android" : "Windows"} build failed`)
  if (device) checkThreadLocals(output)
}

if (import.meta.main) compile(!Bun.argv.includes("--host"))
