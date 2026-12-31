import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import versions from "../versions.json"
import { phoneLayout } from "../scripts/phone-layout"

// Real host Git and the exact Android Rust commit reader/writer, exclusively
// disposable fixture repositories. No account, remotes or real checkout writes.
test("local commit confirms the exact staged snapshot without touching unstaged or untracked content", async () => {
  const git = Bun.which("git")!
  expect(git).toBeTruthy()
  const tmp = mkdtempSync(join(import.meta.dir, "../.git-commit-test-"))
  try {
    const source = readFileSync(join(import.meta.dir, "../android/phone/git.rs"), "utf8")
    const from = source.indexOf("mod history_reader {")
    const to = source.indexOf("// UI and transport", from)
    expect(from).toBeGreaterThan(0)
    expect(to).toBeGreaterThan(from)
    const harness = join(tmp, "commit.rs")
    const binary = join(tmp, process.platform === "win32" ? "commit.exe" : "commit")
    await Bun.write(harness, source.slice(from, to) + `
use history_reader::*;
fn main() {
    use std::{env, path::Path, process::Command};
    let args: Vec<_> = env::args().skip(1).collect();
    let home=Path::new(&args[2]); let repo=Path::new(&args[3]); let git=Path::new(&args[1]);
    let preview=match preview_commit(git,home,repo) {Ok(v)=>v, Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}};
    if args[0]=="preview" { for file in preview.files {println!("{}|{}",file.status,file.path);} return; }
    if args[0]=="snapshot" { println!("{}|{}",preview.parent,preview.author); for file in preview.files {println!("{}|{}|{}|{}|{}|{}",file.status,file.path,file.old_mode,file.new_mode,file.old_oid,file.new_oid);} return; }
    let run=|cmd: &[&str]| { assert!(Command::new(git).current_dir(repo).env("GIT_CONFIG_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL",if cfg!(windows){"NUL"}else{"/dev/null"}).env("GIT_ALLOW_PROTOCOL","").args(cmd).status().unwrap().success()); };
    match args[0].as_str() {
        "stale-index" => { run(&["add","--","extra.txt"]); }
        "stale-identity" => { run(&["config","user.name","Changed Fixture"]); }
        "stale-branch" => { run(&["branch","fixture-other"]); run(&["symbolic-ref","HEAD","refs/heads/fixture-other"]); }
        "stale-head" => { run(&["-c","commit.gpgsign=false","commit","--allow-empty","-m","Other fixture commit"]); }
        "stale-mode" => { run(&["update-index","--chmod=+x","--","file.txt"]); }
        "stale-rename" => { run(&["update-index","--force-remove","--","file.txt"]); run(&["add","--","extra.txt"]); }
        "before-race" | "alias-before-prepare" | "prepared-race" | "prepared-abort" => { run(&["branch","fixture-other"]); }
        _ => {}
    }
    let request=CommitRequest {preview,message:args[4].clone()};
    let replace_same_bytes=|path: &Path| {
        let bytes=std::fs::read(path).unwrap();
        let replacement=path.with_extension("fixture-replacement");
        std::thread::sleep(std::time::Duration::from_millis(50));
        std::fs::write(&replacement,bytes).unwrap();
        std::fs::remove_file(path).unwrap();
        std::fs::rename(replacement,path).unwrap();
    };
    let result=commit_staged_with(git,home,repo,&request,|step,path| {
        match (args[0].as_str(),step) {
            ("replace-lock",CommitStep::IndexLocked) => replace_same_bytes(path),
            ("replace-temp",CommitStep::BeforeRefTransaction) => replace_same_bytes(path),
            ("before-race",CommitStep::BeforeRefTransaction) => run(&["symbolic-ref","HEAD","refs/heads/fixture-other"]),
            ("alias-before-prepare",CommitStep::BeforeRefTransaction) => run(&["symbolic-ref","refs/heads/main","refs/heads/fixture-other"]),
            ("prepared-race" | "prepared-abort",CommitStep::Prepared) => {
                assert!(path.join("HEAD.lock").is_file());
                assert!(path.join("refs/heads/main.lock").is_file());
                let other=Command::new(git).current_dir(repo).env("GIT_CONFIG_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL",if cfg!(windows){"NUL"}else{"/dev/null"}).args(["symbolic-ref","HEAD","refs/heads/fixture-other"]).output().unwrap();
                assert!(!other.status.success(),"symbolic HEAD changed during prepared transaction");
                if args[0]=="prepared-abort" { return Err(CommitError::Stale); }
            }
            _ => {}
        }
        Ok(())
    });
    match result {
        Ok(id)=>println!("{id}"), Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}
    }
}
`)
    const env = {...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith("GIT_"))), GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:process.platform === "win32" ? "NUL" : "/dev/null", GIT_ALLOW_PROTOCOL:"", GIT_TERMINAL_PROMPT:"0"}
    const run = (args:string[], cwd=tmp) => Bun.spawnSync(args,{cwd,env,stdout:"pipe",stderr:"pipe",timeout:30_000})
    const invoke = (args:string[], cwd=tmp) => {
      const p=run(args,cwd); if (!p.success) throw Error(`${args[0]} returned ${p.exitCode}: ${p.stderr.toString()}`)
      return p.stdout.toString().trim()
    }
    invoke(["rustc", `+${versions.rust}`, "--edition=2024", harness, "-o", binary])
    const home=join(tmp,"home"); const make=(name:string)=>{
      const repo=join(home,"projects",name); mkdirSync(repo,{recursive:true});
      const at=(args:string[])=>invoke([git,"-C",repo,...args]);
      at(["init","--quiet","-b","main","--template="]); at(["config","user.name","Fixture"]); at(["config","user.email","fixture@example.invalid"]);
      writeFileSync(join(repo,"file.txt"),"base\n"); at(["add","--","file.txt"]); at(["commit","--quiet","-m","Baseline"]);
      writeFileSync(join(repo,"file.txt"),"staged\n"); at(["add","--","file.txt"]); writeFileSync(join(repo,"file.txt"),"working\n");
      writeFileSync(join(repo,"extra.txt"),"untracked fixture\n");
      return {repo,at};
    };
    const fixture=make("Test Repo"), {repo,at}=fixture;
    const call=(mode:string,dir=repo,message="Test commit")=>run([binary,mode,git,home,dir,message]);
    const index=readFileSync(join(repo,".git/index")); const old=at(["rev-parse","HEAD"]);
    expect(invoke([binary,"preview",git,home,repo])).toBe("M|file.txt");
    const snapshot=invoke([binary,"snapshot",git,home,repo]).split(/\r?\n/);
    expect(snapshot[0]).toBe(`${old}|Fixture <fixture@example.invalid>`);
    expect(snapshot[1]).toBe(`M|file.txt|100644|100644|${at(["rev-parse","HEAD:file.txt"])}|${at(["rev-parse",":file.txt"])}`);
    expect(readFileSync(join(repo,".git/index"))).toEqual(index);
    const id=invoke([binary,"commit",git,home,repo,"Safe $(fixture) message"]);
    expect(at(["rev-parse","HEAD"])).toBe(id);
    expect(at(["rev-parse","HEAD^"])).toBe(old);
    expect(at(["log","-1","--format=%s"])).toBe("Safe $(fixture) message");
    expect(at(["show","HEAD:file.txt"])).toBe("staged");
    expect(readFileSync(join(repo,"file.txt"),"utf8")).toBe("working\n");
    expect(readFileSync(join(repo,"extra.txt"),"utf8")).toBe("untracked fixture\n");
    expect(at(["diff","--cached","--name-only"])).toBe("");
    expect(at(["ls-files","--","extra.txt"])).toBe("");
    expect(readFileSync(join(repo,".git/index"))).toEqual(index);
    expect(existsSync(join(repo,".git/index.lock"))).toBe(false);
    expect(readdirSync(join(repo,".git")).some(x=>x.startsWith("ocm-commit-index-"))).toBe(false);
    expect(call("preview").stderr.toString()).toContain("NoStaged");
    const intent=make("intent-to-add");
    intent.at(["add","-N","--","extra.txt"]);
    expect(invoke([binary,"preview",git,home,intent.repo])).toBe("M|file.txt");
    invoke([binary,"commit",git,home,intent.repo,"Intent fixture"]);
    expect(intent.at(["ls-tree","--name-only","HEAD"])).toBe("file.txt");

    const deny = (mode:string, name:string, modify?:(f:ReturnType<typeof make>)=>void, reason="Unsupported")=>{
      const f=make(name); modify?.(f); const previous=f.at(["rev-parse","HEAD"]);
      const p=call(mode,f.repo); expect(p.exitCode).toBe(2); expect(p.stderr.toString()).toContain(reason);
      if(mode!=="stale-head") expect(f.at(["rev-parse","HEAD"])).toBe(previous);
      expect(readdirSync(join(f.repo,".git")).some(x=>x.startsWith("ocm-commit-index-"))).toBe(false);
      return f;
    };
    deny("stale-index","stale-index",undefined,"Stale");
    deny("stale-identity","stale-identity",undefined,"Stale");
    deny("stale-branch","stale-branch",undefined,"Stale");
    deny("stale-head","stale-head",undefined,"Stale");
    deny("stale-mode","stale-mode",undefined,"Stale");
    deny("stale-rename","stale-rename",undefined,"Stale");
    const beforeRace=deny("before-race","before-race",undefined,"Stale");
    expect(beforeRace.at(["symbolic-ref","HEAD"])).toBe("refs/heads/fixture-other");
    expect(beforeRace.at(["rev-parse","main"])).toBe(beforeRace.at(["rev-parse","fixture-other"]));
    expect(existsSync(join(beforeRace.repo,".git/HEAD.lock"))).toBe(false);
    expect(existsSync(join(beforeRace.repo,".git/refs/heads/main.lock"))).toBe(false);
    const alias=deny("alias-before-prepare","alias-before-prepare",undefined,"Stale");
    expect(alias.at(["symbolic-ref","--no-recurse","refs/heads/main"])).toBe("refs/heads/fixture-other");
    expect(alias.at(["symbolic-ref","--no-recurse","HEAD"])).toBe("refs/heads/main");
    expect(alias.at(["rev-parse","main"])).toBe(alias.at(["rev-parse","fixture-other"]));
    expect(existsSync(join(alias.repo,".git/HEAD.lock"))).toBe(false);
    expect(existsSync(join(alias.repo,".git/refs/heads/main.lock"))).toBe(false);
    const packed=make("packed"); const packedParent=packed.at(["rev-parse","HEAD"]);
    packed.at(["pack-refs","--all","--prune"]);
    expect(existsSync(join(packed.repo,".git/refs/heads/main"))).toBe(false);
    const packedId=invoke([binary,"commit",git,home,packed.repo,"Packed ref fixture"]);
    expect(packed.at(["rev-parse","HEAD"])).toBe(packedId);
    expect(packed.at(["rev-parse","HEAD^"])).toBe(packedParent);
    expect(existsSync(join(packed.repo,".git/HEAD.lock"))).toBe(false);
    expect(existsSync(join(packed.repo,".git/refs/heads/main.lock"))).toBe(false);
    const preparedAbort=deny("prepared-abort","prepared-abort",undefined,"Stale");
    expect(preparedAbort.at(["symbolic-ref","HEAD"])).toBe("refs/heads/main");
    expect(existsSync(join(preparedAbort.repo,".git/HEAD.lock"))).toBe(false);
    expect(existsSync(join(preparedAbort.repo,".git/refs/heads/main.lock"))).toBe(false);
    const preparedRace=make("prepared-race");
    const raceId=invoke([binary,"prepared-race",git,home,preparedRace.repo,"Atomic fixture"]);
    expect(preparedRace.at(["rev-parse","HEAD"])).toBe(raceId);
    expect(preparedRace.at(["symbolic-ref","HEAD"])).toBe("refs/heads/main");
    expect(existsSync(join(preparedRace.repo,".git/HEAD.lock"))).toBe(false);
    expect(existsSync(join(preparedRace.repo,".git/refs/heads/main.lock"))).toBe(false);
    const replacedLock=deny("replace-lock","replaced-lock",undefined,"Stale");
    expect(readFileSync(join(replacedLock.repo,".git/index.lock"),"utf8")).toStartWith("ocm-commit-");
    const replacedTemp=make("replaced-temp");
    const beforeTemp=replacedTemp.at(["rev-parse","HEAD"]);
    expect(call("replace-temp",replacedTemp.repo).stderr.toString()).toContain("Stale");
    expect(replacedTemp.at(["rev-parse","HEAD"])).toBe(beforeTemp);
    const leftover=readdirSync(join(replacedTemp.repo,".git")).find(x=>x.startsWith("ocm-commit-index-"));
    expect(leftover).toBeTruthy();
    expect(existsSync(join(replacedTemp.repo,".git",leftover!,"index"))).toBe(true);
    expect(existsSync(join(replacedTemp.repo,".git/index.lock"))).toBe(false);
    deny("commit","normalized-author",f=>f.at(["config","user.name","  Fixture  "]),"Identity");
    deny("commit","signed",f=>f.at(["config","commit.gpgsign","true"]));
    deny("commit","filter",f=>f.at(["config","filter.fixture.clean","false"]));
    deny("commit","hooks",f=>{mkdirSync(join(f.repo,".git/hooks"),{recursive:true});writeFileSync(join(f.repo,".git/hooks/reference-transaction"),"fixture hook must not execute")});
    deny("commit","hooks-path",f=>f.at(["config","core.hooksPath","fixture-hooks"]));
    deny("commit","merge",f=>writeFileSync(join(f.repo,".git/MERGE_HEAD"),f.at(["rev-parse","HEAD"])));
    const busy=deny("commit","busy",f=>writeFileSync(join(f.repo,".git/index.lock"),"other-writer"),"Busy");
    expect(readFileSync(join(busy.repo,".git/index.lock"),"utf8")).toBe("other-writer");
    deny("commit","missing-author",f=>f.at(["config","--unset","user.email"]),"Identity");
    expect(call("preview",tmp).stderr.toString()).toContain("Outside");
    const global=make("global-policy");
    writeFileSync(join(home,".gitconfig"),"[commit]\n gpgsign = true\n");
    expect(call("preview",global.repo).stderr.toString()).toContain("Unsupported");
    rmSync(join(home,".gitconfig"));
    const invalid=make("invalid-message");
    expect(call("commit",invalid.repo,"   ").stderr.toString()).toContain("Invalid");
  } finally {
    rmSync(tmp,{recursive:true,force:true,maxRetries:3})
  }
}, 90_000)

test("Android Review exposes only an explicit staged commit with scoped off-thread replies", () => {
  const base = join(import.meta.dir, "../upstream/opencode/packages/desktop")
  const targets = ["features/review/src/lib.rs", "features/review/src/engine.rs", "features/review/src/mobile/mod.rs", "apps/desktop/src/surfaces/review/mod.rs", "apps/desktop/src/plugin_host/native/diff/versions.rs"]
  const files = new Map<string,string>()
  phoneLayout((path,change)=>{
    if (!targets.includes(path)) return
    expect(files.has(path)).toBe(false)
    files.set(path,change(readFileSync(join(base,path),"utf8")))
  })
  expect(files.size).toBe(targets.length)
  const review = files.get(targets[0]!)!
  const engine = files.get(targets[1]!)!
  const view = files.get(targets[2]!)!
  const host = files.get(targets[3]!)!
  const versions = files.get(targets[4]!)!
  expect(review).toContain("pub git_commit: android_git::CommitUi")
  expect(review).toContain("git_commit: android_git::CommitUi::default()")
  expect(review).toContain("fn android_git_writable(&self) -> bool { false }")
  expect(host).toContain("fn android_git_writable(&self) -> bool { self.can_write() }")
  expect(engine).toContain("crate::android_git::read_commit_preview(server, &base, &dir)")
  expect(engine).toContain("crate::android_git::write_commit(server, &base, &dir, &request)")
  expect(engine).toContain("crate::android_git::commit_preview_completed(host, &session_id, &base, &dir, generation, result, tx)")
  expect(engine).toContain("crate::android_git::commit_completed(host, &session_id, &base, &dir, generation, result, tx)")
  expect(view).toContain("if let Some(commit_button) = crate::android_git::commit_button(s, p, id)")
  expect(view.indexOf("crate::android_git::commit_panel(s, p, id)")).toBeLessThan(view.indexOf("let body = if has"))
  expect(view).toContain("crate::android_git::history_panel(s, p, id)")
  expect(versions.match(/\.git_commit\.hash\(&mut h\)/g)).toHaveLength(2)
  const local = readFileSync(join(import.meta.dir,"../android/phone/git.rs"),"utf8")
  const panel = local.slice(local.indexOf("pub fn commit_panel<"),local.indexOf("pub(super) fn commit_preview_completed"))
  expect(panel).toContain("Only staged changes")
  expect(panel).toContain("for file in &preview.files")
  expect(panel).toContain("file.old_mode")
  expect(panel).toContain("file.new_mode")
  expect(panel).toContain("&file.old_oid[..12]")
  expect(panel).toContain("&file.new_oid[..12]")
  expect(panel).toContain("preview.parent")
  expect(panel).toContain("preview.author")
  expect(panel).toContain("preview.branch")
  expect(panel).toContain("Create local commit")
  expect(panel).toContain("state.edit.preedit().is_some()")
  expect(panel).not.toContain(".on_submit(")
  expect(panel).toContain("commit_target(s, &sid) != Some((base.clone(), dir.clone()))")
  expect(panel).toContain("o.generation == generation")
  expect(panel).toContain("let CommitPhase::Ready(preview) = &open.phase else { return; }")
  expect(panel).toContain("s.spawn_job(ReviewJob::CommitStaged")
  expect(local).toContain('if tree_diff != snapshot.raw { return Err(CommitError::Stale); }')
  expect(local).toContain('"update-ref", "--no-deref", "-m", "OpenCode Mobile commit", "--stdin", "-z"')
  expect(local).toContain('format!("start\\0update {}\\0{new}\\0{}\\0prepare\\0", snapshot.branch, snapshot.parent)')
  expect(local).toContain('ack(b"prepare: ok")?')
  expect(local.match(/direct_branch_matches\(&repo.meta, snapshot\)/g)).toHaveLength(2)
  expect(local).toContain('"core.hooksPath=/dev/null"')
})
