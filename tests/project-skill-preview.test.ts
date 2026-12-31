import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { projectSkillPreview } from "../scripts/project-skill-preview"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

const base = "upstream/opencode/packages/desktop"
const pagePath = "features/settings/src/pages/project_extensions.rs"
const jobsPath = "features/settings/src/jobs.rs"
const manifestPath = "features/settings/Cargo.toml"
function sources(crlf = false) {
  const files = new Map<string, string>()
  projectSkillPreview((file, change) => {
    const source = readFileSync(join(base, file), "utf8").replaceAll("\r\n", "\n")
    files.set(file, change(crlf ? source.replaceAll("\n", "\r\n") : source))
  })
  return files
}
function before(source: string, a: string, b: string) {
  expect(source.indexOf(a)).toBeGreaterThanOrEqual(0)
  expect(source.indexOf(b)).toBeGreaterThan(source.indexOf(a))
}

test("project skill preview uses only the Android Settings paths, never the active skill catalog", () => {
  const files = sources()
  expect([...files.keys()]).toEqual([manifestPath, pagePath, jobsPath, "features/settings/src/host.rs", "apps/desktop/src/dialogs/settings/mod.rs"])
  expect([...sources(true)]).toEqual([...files])
  const page = files.get(pagePath)!
  const jobs = files.get(jobsPath)!
  const manifest = files.get(manifestPath)!
  expect(manifest).toContain('[target.\'cfg(target_os = "android")\'.dependencies]\nrustix = { version = "=1.1.6", default-features = false, features = ["std", "fs", "process"] }')
  expect(page).toContain('let standard = ops.section(s, p, SectionArgs { kind: "skills", action: ops.skills_link(p)')
  expect(page).toContain("ops.local_skill_panel(s, p, &x.directory)")
  expect(page).toContain("No skill is installed, no code is run, and the text is not sent to the model.")
  const target = page.slice(page.indexOf("fn local_skill_target"), page.indexOf("fn local_skill_request"))
  for (const guard of ["!s.settings_open()", "!key.is_sidecar()", "st.server.as_ref() != Some(&key)",
    "st.dir != dir", "st.tab != Tab::Skills", "s.project_at(dir).is_none()", "Page::Project(open",
    'std::env::var("OPENCODE_SERVER_URL")', "android_skill_reader::project_name"]) expect(target).toContain(guard)
  const request = page.slice(page.indexOf("fn local_skill_request"), page.indexOf("fn apply_local_skill_preview"))
  before(request, "if base != expected_base { return; }", "s.spawn_job(")
  before(request, "if state.pending.is_some() { return; }", "s.spawn_job(")
  before(request, "names.contains(name)", "s.spawn_job(")
  const reply = page.slice(page.indexOf("fn apply_local_skill_preview"), page.indexOf("fn android_skill_panel"))
  before(reply, "local_skill_target(s, dir)", "state.pending = None;")
  before(reply, "state.pending != Some(generation)", "state.pending = None;")
  const panel = page.slice(page.indexOf("fn android_skill_panel"))
  expect(panel).toContain("Локальный текст навыка (не доверен)")
  expect(panel).not.toMatch(/\\u[0-9a-f]{4}/i)
  expect(panel).toContain('Request::List, tx')
  expect(panel).toContain('Request::Read(selected.clone()), tx')
  expect(panel).toContain('text(body.clone()).font(BODY).color(p.text).wrap()')
  expect(panel).not.toContain("prompt_async")
  expect(panel).not.toContain("clipboard")
  expect(panel).not.toContain("Markdown(")
  const worker = jobs.slice(jobs.indexOf("SettingsRequest::PreviewProjectSkill { server, base, dir, generation, request } =>"),
    jobs.indexOf("SettingsRequest::LoadExtensions { server, active_dir, default_dir } =>"))
  before(worker, "server.is_sidecar() && srv.android_embedded() && srv.base == base", "inspect(&home, &dir, request)")
  expect(worker).not.toContain("srv.get")
  expect(worker).not.toContain("srv.post")
  expect(jobs).toContain("apply_local_skill_preview(host, &server, &base, &dir, generation, result, tx)")
  // Every exact anchor fails closed on upstream drift, rather than silently dropping a guard.
  expect(() => projectSkillPreview((file, change) => {
    const src = readFileSync(join(base, file), "utf8").replaceAll("\r\n", "\n")
    change(file === pagePath ? src.replace("pub struct State {", "pub struct RenamedState {") : src)
  })).toThrow("Review Android project skill preview adapter")
})

test("project skill reader compiles its exact policy and redacts preview debug", () => {
  const dir = mkdtempSync(join(scratch, "ocm-skill-policy-"))
  try {
    const file = join(dir, "project_skills.rs")
    const bin = join(dir, process.platform === "win32" ? "policy.exe" : "policy")
    const source = readFileSync("android/project_skills.rs", "utf8")
    // Host fixture exercises the exact platform-independent lexical and UTF-8 policy.
    // The Android/Linux descriptor reader has separate Rust filesystem tests and is
    // compiled by the native Android build; a Windows host is NOT device evidence.
    testPolicySource(source, file, bin)
    expect(source).toContain("OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::DIRECTORY")
    expect(source).toContain("AtFlags::SYMLINK_NOFOLLOW")
    expect(source).toContain("OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK")
    expect(source).toContain("raw.st_nlink != 1")
    expect(source).toContain("meta.nlink() != 1")
    expect(source).toContain("if count > MAX_ENTRIES")
    expect(source).toContain(".take((LIMIT + 1) as u64).read_to_end")
    expect(source).toContain("before != after || bytes.len() as u64 != before.size")
    expect(source).toContain("entry_stamp(&fresh_dir, fresh.owner)? != before")
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
})

function testPolicySource(source: string, file: string, bin: string) {
  // Only for the host policy test, remove the POSIX-only module/function/integration
  // test through their precise cfg, including on Linux hosts with no Cargo deps.
  const gate = '#[cfg(any(target_os = "android", target_os = "linux"))]'
  const host = source.replaceAll(gate, '#[cfg(any())]')
  if (host === source || source.split(gate).length !== 4) throw Error("Review native skill reader fixture gates")
  writeFileSync(file, host)
  run(["rustc", "+" + versions.rust, "--edition=2024", "--test", file, "-o", bin])
  expect(run([bin])).toContain("2 passed; 0 failed")
}
