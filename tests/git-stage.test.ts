import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import versions from "../versions.json"
import { phoneLayout } from "../scripts/phone-layout"

// Exact Android staging Rust path, real Git, only disposable fixture repos.
test("stage selected tracked files preserves other staged entries, flags, and working files", async () => {
  const git=Bun.which("git")!
  expect(git).toBeTruthy()
  const root=join(import.meta.dir,"..")
  const tmp=realpathSync(mkdtempSync(join(root,".git-stage-test-")))
  if (!relative(realpathSync(root),tmp).startsWith(".git-stage-test-")) throw Error("unsafe fixture path")
  try {
    const source=readFileSync(join(root,"android/phone/git.rs"),"utf8")
    const from=source.indexOf("mod history_reader {"), to=source.indexOf("// UI and transport",from)
    expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from)
    const harness=join(tmp,"stage.rs"), binary=join(tmp,process.platform==="win32"?"stage.exe":"stage")
    await Bun.write(harness,source.slice(from,to)+`
use history_reader::*;
fn main() {
    use std::{env,path::Path,process::Command};
    let args:Vec<_>=env::args().skip(1).collect();
    let mode=&args[0]; let git=Path::new(&args[1]); let home=Path::new(&args[2]); let repo=Path::new(&args[3]); let selected=&args[4..];
    let preview=match preview_stage(git,home,repo,selected) {Ok(v)=>v,Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}};
    if mode=="preview" {for f in preview.files {println!("{}|{}|{}|{}|{}",f.path,f.old_mode,f.old_oid,f.new_mode,f.new_oid);} return;}
    let run=|cmd:&[&str]| { assert!(Command::new(git).current_dir(repo).env("GIT_CONFIG_NOSYSTEM","1").env("GIT_ATTR_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL",if cfg!(windows){"NUL"}else{"/dev/null"}).env("GIT_ALLOW_PROTOCOL","").args(["-c",if cfg!(windows){"core.attributesFile=NUL"}else{"core.attributesFile=/dev/null"}]).args(cmd).status().unwrap().success()); };
    match mode.as_str() {
        "stale-index" => { std::fs::write(repo.join("b.txt"),"new b index").unwrap(); run(&["add","--","b.txt"]); }
        "stale-file" => { std::fs::write(repo.join("a.txt"),"new a after preview").unwrap(); }
        "stale-branch" | "alias" | "prepared" => { run(&["branch","fixture-other"]); }
        _ => {}
    }
    let result=stage_selected_with(git,home,repo,&preview,|step,path| {
        match (mode.as_str(),step) {
            ("stale-branch",StageStep::BeforeRefVerification)=>run(&["symbolic-ref","HEAD","refs/heads/fixture-other"]),
            ("alias",StageStep::BeforeRefVerification)=>run(&["symbolic-ref","refs/heads/main","refs/heads/fixture-other"]),
            ("prepared",StageStep::Prepared)=>{
                assert!(path.join("HEAD.lock").is_file()); assert!(path.join("refs/heads/main.lock").is_file());
                let other=Command::new(git).current_dir(repo).args(["symbolic-ref","HEAD","refs/heads/fixture-other"]).output().unwrap(); assert!(!other.status.success());
            }
            ("late-file",StageStep::BeforeInstall)=>std::fs::write(repo.join("a.txt"),"late file replacement").unwrap(),
            ("late-global-attrs",StageStep::BeforeInstall)=>{
                let attr=home.join(".config/git/attributes");
                std::fs::create_dir_all(attr.parent().unwrap()).unwrap();
                std::fs::write(attr,"*.txt text eol=lf\n").unwrap();
            }
            ("partial-marker",StageStep::IndexLocked) | ("partial-payload",StageStep::BeforeInstall)=>{
                std::fs::write(path,b"ocm-par").unwrap();
                return Err(StageError::Guard(CommitError::Failed));
            }
            ("owned-fail",StageStep::IndexLocked)=>return Err(StageError::Guard(CommitError::Failed)),
            ("replaced-file",StageStep::BeforeInstall)=>{
                let original=repo.join("a.txt"); let bytes=std::fs::read(&original).unwrap(); let other=repo.join("fixture-replacement.txt");
                std::thread::sleep(std::time::Duration::from_millis(50)); std::fs::write(&other,bytes).unwrap();
                std::fs::remove_file(&original).unwrap(); std::fs::rename(other,original).unwrap();
            }
            ("replace-lock",StageStep::IndexLocked)=>{
                let bytes=std::fs::read(path).unwrap(); let other=path.with_extension("fixture-replacement");
                std::thread::sleep(std::time::Duration::from_millis(50)); std::fs::write(&other,bytes).unwrap();
                std::fs::remove_file(path).unwrap(); std::fs::rename(other,path).unwrap();
            }
            _=>{}
        }
        Ok(())
    });
    match result {Ok(count)=>println!("staged {count}"),Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}}
}
`)
    const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith("GIT_"))),GIT_CONFIG_NOSYSTEM:"1",GIT_ATTR_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"}
    const run=(args:string[],cwd=tmp)=>Bun.spawnSync(args,{cwd,env,stdout:"pipe",stderr:"pipe",timeout:60_000})
    const invoke=(args:string[],cwd=tmp)=>{const p=run(args,cwd);if(!p.success)throw Error(`${args[0]} returned ${p.exitCode}: ${p.stderr.toString()}`);return p.stdout.toString().trim()}
    invoke(["rustc",`+${versions.rust}`,"--edition=2024",harness,"-o",binary])
    const home=join(tmp,"home")
    const make=(name:string)=>{
      const repo=join(home,"projects",name);mkdirSync(repo,{recursive:true});
      const at=(args:string[])=>invoke([git,"-C",repo,"-c",process.platform==="win32"?"core.attributesFile=NUL":"core.attributesFile=/dev/null",...args]);
      at(["init","--quiet","-b","main","--template="]);at(["config","user.name","Fixture"]);at(["config","user.email","fixture@example.invalid"]);at(["config","core.autocrlf","false"]);
      for(const path of ["a.txt","b.txt","c.txt",".env"]){writeFileSync(join(repo,path),`baseline ${path}\n`);at(["add","--",path])}
      at(["commit","--quiet","-m","Baseline"])
      writeFileSync(join(repo,"a.txt"),"partial a\n");at(["add","--","a.txt"]);writeFileSync(join(repo,"a.txt"),"current a with unstaged portion\n")
      writeFileSync(join(repo,"b.txt"),"staged b\n");at(["add","--","b.txt"]);writeFileSync(join(repo,"b.txt"),"later b working\n")
      at(["update-index","--assume-unchanged","--","c.txt"]);writeFileSync(join(repo,"c.txt"),"later c\n");writeFileSync(join(repo,".env"),"synthetic secret change\n");writeFileSync(join(repo,"new.txt"),"untracked fixture\n")
      return {repo,at};
    }
    const call=(mode:string,f:ReturnType<typeof make>,selected=["a.txt"])=>run([binary,mode,git,home,f.repo,...selected])
    const {repo,at}=make("main")
    const f={repo,at}
    const head=at(["rev-parse","HEAD"]), oldA=at(["rev-parse",":a.txt"]), oldB=at(["rev-parse",":b.txt"]), oldC=at(["rev-parse",":c.txt"])
    const indexBefore=readFileSync(join(repo,".git/index"))
    const unselectedDebug=at(["ls-files","--stage","--debug","-z","--","b.txt","c.txt",".env"])
    const preview=invoke([binary,"preview",git,home,repo,"a.txt"])
    expect(preview).toContain(`a.txt|100644|${oldA}|100644|`)
    expect(readFileSync(join(repo,".git/index"))).toEqual(indexBefore)
    expect(invoke([binary,"stage",git,home,repo,"a.txt"])).toBe("staged 1")
    expect(at(["show",":a.txt"])).toBe("current a with unstaged portion")
    expect(at(["rev-parse",":b.txt"])).toBe(oldB); expect(at(["rev-parse",":c.txt"])).toBe(oldC)
    expect(at(["ls-files","--stage","--debug","-z","--","b.txt","c.txt",".env"])).toBe(unselectedDebug)
    expect(at(["rev-parse","HEAD"])).toBe(head)
    expect(at(["ls-files","--","new.txt"])).toBe("")
    expect(readFileSync(join(repo,"a.txt"),"utf8")).toBe("current a with unstaged portion\n")
    expect(readFileSync(join(repo,"b.txt"),"utf8")).toBe("later b working\n")
    expect(readFileSync(join(repo,"c.txt"),"utf8")).toBe("later c\n")
    expect(readFileSync(join(repo,"new.txt"),"utf8")).toBe("untracked fixture\n")
    expect(readFileSync(join(repo,".env"),"utf8")).toBe("synthetic secret change\n")
    expect(existsSync(join(repo,".git/index.lock"))).toBe(false);expect(existsSync(join(repo,".git/HEAD.lock"))).toBe(false)
    expect(readdirSync(join(repo,".git")).some(x=>x.startsWith("ocm-stage-index-"))).toBe(false)
    expect(call("preview",f).stderr.toString()).toContain("NoChange")
    const deny=(mode:string,name:string,reason:string,modify?:(f:ReturnType<typeof make>)=>void,selected=["a.txt"])=>{
      const f=make(name);modify?.(f);const old=f.at(["rev-parse",":a.txt"]);const prev=f.at(["rev-parse","HEAD"]);
      const p=call(mode,f,selected);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain(reason)
      expect(f.at(["rev-parse",":a.txt"])).toBe(old);expect(f.at(["rev-parse","HEAD"])).toBe(prev)
      return f
    }
    deny("stage","untracked","NotTracked",undefined,["new.txt"])
    deny("stage","staged-new","NotTracked",f=>f.at(["add","--","new.txt"]),["new.txt"])
    deny("stage","secret","UnsafePath",undefined,[".env"])
    deny("stage","unsafe","UnsafePath",undefined,["../outside.txt"])
    // Already tracked files are still refused if any component is a known
    // sensitive name or would render ambiguously in the confirmation UI.
    const risky=make("risky-paths");
    const deniedPaths=["Credentials/cache.txt",".env.local/settings.txt","nested/.kube/config",".docker/config.json","nested/keys/source.txt","nested/token.json/part.txt","nested/name\u200b.txt","nested/name\u202e.txt","nested/name\u00ad.txt","nested/name\u034f.txt","nested/name\u2066.txt","nested/name\u061c.txt","nested/name\uFEFF.txt","nested/name\uFE0F.txt"];
    const safePath="nested/ordinary source.txt";
    risky.at(["reset","--hard","HEAD"])
    for(const path of [...deniedPaths,safePath]){
      const full=join(risky.repo,path);mkdirSync(dirname(full),{recursive:true});writeFileSync(full,"baseline synthetic\n");risky.at(["add","--",path])
    }
    risky.at(["commit","--quiet","-m","Tracked paths"])
    for(const path of [...deniedPaths,safePath])writeFileSync(join(risky.repo,path),"changed synthetic\n")
    const riskyIndex=readFileSync(join(risky.repo,".git/index")), riskyHead=risky.at(["rev-parse","HEAD"]);
    for(const path of deniedPaths){
      const p=call("stage",risky,[path]);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain("UnsafePath");
      expect(readFileSync(join(risky.repo,path),"utf8")).toBe("changed synthetic\n")
    }
    expect(readFileSync(join(risky.repo,".git/index"))).toEqual(riskyIndex);expect(risky.at(["rev-parse","HEAD"])).toBe(riskyHead)
    expect(call("preview",risky,[safePath]).success).toBe(true)
    deny("stage","skip-flag","NotTracked",undefined,["c.txt"])
    deny("stage","eol","Conversion",f=>f.at(["config","core.autocrlf","true"]))
    deny("stage","attrs","Conversion",f=>writeFileSync(join(f.repo,".gitattributes"),"*.txt text eol=lf\n"))
    deny("stage","filter-attr","Conversion",f=>writeFileSync(join(f.repo,".gitattributes"),"*.txt filter=external\n"))
    const writeInfo=(f:ReturnType<typeof make>,rules:string)=>{const attr=join(f.repo,".git/info/attributes");mkdirSync(dirname(attr),{recursive:true});writeFileSync(attr,rules)}
    deny("stage","info-attrs","Conversion",f=>writeInfo(f,"*.txt text eol=lf\n"))
    deny("stage","oversized-info-attrs","UnsafePath",f=>writeInfo(f,"#"+"x".repeat(96*1024+1)))
    // Default global attributes do not require a gitconfig. Refuse them
    // rather than disabling their conversions silently. Exercise both
    // HOME/.config and Android's app-owned XDG HOME/config convention.
    for(const config of [".config","config"]){
      const attr=join(home,config,"git","attributes");const rules="*.txt text eol=lf\n";
      mkdirSync(dirname(attr),{recursive:true});writeFileSync(attr,rules)
      try {
        const denied=deny("stage","global-"+config.replace(".","dot"),"Conversion")
        expect(readFileSync(attr,"utf8")).toBe(rules)
        expect(existsSync(join(denied.repo,".git/index.lock"))).toBe(false)
      } finally {rmSync(attr)}
    }
    const lateGlobal=deny("late-global-attrs","late-global-attrs","Conversion")
    const lateAttr=join(home,".config/git/attributes")
    expect(readFileSync(lateAttr,"utf8")).toBe("*.txt text eol=lf\n");rmSync(lateAttr)
    expect(existsSync(join(lateGlobal.repo,".git/index.lock"))).toBe(false)
    expect(existsSync(join(lateGlobal.repo,".git/HEAD.lock"))).toBe(false)
    deny("stage","filter-config","Unsupported",f=>f.at(["config","filter.external.clean","false"]))
    deny("stage","sign","Unsupported",f=>f.at(["config","commit.gpgsign","true"]))
    deny("stale-index","real-stale-index","Stale");deny("stale-file","real-stale-file","Stale")
    deny("late-file","late-file","Stale")
    deny("replaced-file","replaced-file","Stale")
    const moved=deny("stale-branch","stale-branch","Stale");expect(moved.at(["symbolic-ref","HEAD"])).toBe("refs/heads/fixture-other")
    const aliased=deny("alias","alias","Stale");expect(aliased.at(["symbolic-ref","--no-recurse","refs/heads/main"])).toBe("refs/heads/fixture-other")
    for(const f of [moved,aliased]){expect(existsSync(join(f.repo,".git/HEAD.lock"))).toBe(false);expect(existsSync(join(f.repo,".git/refs/heads/main.lock"))).toBe(false)}
    const busy=deny("stage","busy","Busy",f=>writeFileSync(join(f.repo,".git/index.lock"),"other-writer"));expect(readFileSync(join(busy.repo,".git/index.lock"),"utf8")).toBe("other-writer")
    const replaced=deny("replace-lock","replace-lock","LockCleanupUncertain");expect(readFileSync(join(replaced.repo,".git/index.lock"),"utf8")).toStartWith("ocm-stage-")
    for(const mode of ["partial-marker","partial-payload"]){
      const partial=deny(mode,mode,"LockCleanupUncertain");
      expect(readFileSync(join(partial.repo,".git/index.lock"),"utf8")).toBe("ocm-par")
      expect(existsSync(join(partial.repo,".git/HEAD.lock"))).toBe(false)
    }
    const ownedFailure=deny("owned-fail","owned-fail","Failed")
    expect(existsSync(join(ownedFailure.repo,".git/index.lock"))).toBe(false)
    const prepared=make("prepared"), prepHead=prepared.at(["rev-parse","HEAD"])
    expect(invoke([binary,"prepared",git,home,prepared.repo,"a.txt","b.txt"])).toBe("staged 2")
    expect(prepared.at(["rev-parse","HEAD"])).toBe(prepHead)
    expect(prepared.at(["show",":b.txt"])).toBe("later b working")
    expect(existsSync(join(prepared.repo,".git/HEAD.lock"))).toBe(false);expect(existsSync(join(prepared.repo,".git/refs/heads/main.lock"))).toBe(false)
    const link=make("link"); const outside=join(tmp,"outside");mkdirSync(outside);writeFileSync(join(outside,"private.txt"),"fixture outside")
    rmSync(join(link.repo,"a.txt"));
    if(process.platform!=="win32") {symlinkSync(join(outside,"private.txt"),join(link.repo,"a.txt"));expect(call("stage",link).exitCode).toBe(2)}
    else {symlinkSync(outside,join(link.repo,"a.txt"),"junction");expect(call("stage",link).exitCode).toBe(2)}
    expect(readFileSync(join(outside,"private.txt"),"utf8")).toBe("fixture outside")
  } finally {rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
},120_000)

test("Android tracked staging is an explicit selection → review → confirm workflow", () => {
  const base=join(import.meta.dir,"../upstream/opencode/packages/desktop")
  const targets=["features/review/src/lib.rs","features/review/src/engine.rs","features/review/src/mobile/mod.rs","apps/desktop/src/plugin_host/native/diff/versions.rs","apps/desktop/src/surfaces/review/mod.rs"]
  const files=new Map<string,string>()
  phoneLayout((path,change)=>{if(targets.includes(path)){expect(files.has(path)).toBe(false);files.set(path,change(readFileSync(join(base,path),"utf8")))}})
  expect(files.size).toBe(targets.length)
  const review=files.get(targets[0]!)!, engine=files.get(targets[1]!)!, view=files.get(targets[2]!)!, versions=files.get(targets[3]!)!
  expect(review).toContain("pub git_stage: android_git::StageUi")
  expect(review).toContain("git_stage: android_git::StageUi::default()")
  expect(review).toContain("selection: android_git::StageSelection")
  expect(review).toContain("fn android_stage_target_active(&self, _sid: &str) -> bool { false }")
  expect(files.get(targets[4]!)!).toContain("fn android_stage_target_active(&self, sid: &str) -> bool { self.active_session_id() == Some(sid) }")
  expect(engine).toContain("crate::android_git::read_stage_preview(server, &base, &dir, &selection)")
  expect(engine).toContain("crate::android_git::write_stage(server, &base, &dir, &request)")
  expect(engine).toContain("crate::android_git::stage_preview_completed(host, &session_id, &base, &dir, generation, result, tx)")
  expect(engine).toContain("crate::android_git::stage_completed(host, &session_id, &base, &dir, generation, result, tx)")
  expect(view).toContain("if let Some(stage_button) = crate::android_git::stage_button(s, p, id)")
  expect(view.indexOf("crate::android_git::stage_panel(s, p, id)")).toBeLessThan(view.indexOf("let body = if has"))
  expect(view).toContain("crate::android_git::commit_panel(s, p, id)")
  expect(versions.match(/\.git_stage\.hash\(&mut h\)/g)).toHaveLength(2)
  const source=readFileSync(join(import.meta.dir,"../android/phone/git.rs"),"utf8")
  const panel=source.slice(source.indexOf("fn stage_candidates("),source.indexOf("pub(super) fn stage_preview_completed"))
  expect(panel).toContain("meta.status!=FileStatus::Modified")
  expect(source).toContain("if !host.android_stage_target_active(sid) { return None; }")
  expect(panel).toContain("stage_target(s,&sid)!=Some((base.clone(),dir.clone()))")
  expect(panel).toContain("selected:Default::default()")
  expect(panel).toContain("selected.len()<20")
  expect(panel).toContain("Review selected files")
  expect(panel).toContain("Stage selected files")
  expect(panel).toContain("including unstaged hunks")
  expect(panel).toContain("Review secrets")
  expect(panel).toContain("let StagePhase::Choosing{selected,..}=&open.phase")
  expect(panel).toContain("let StagePhase::Ready(preview)=&open.phase")
  expect(panel).toContain("o.generation==generation")
  expect(panel).not.toContain(".on_submit(")
  expect(source).toContain('"hash-object", "-w", "--stdin", "--no-filters"')
  expect(source).toContain('"update-index","-z","--index-info"')
  expect(source).toContain('format!("start\\0verify {}\\0{}\\0prepare\\0", snapshot.branch, snapshot.parent)')
  expect(source).toContain('std::fs::rename(&lock.path,&index)')
  expect(source).toContain('new == old')
  expect(source).toContain('Modes and object IDs are shown, not content.')
  expect(source).toContain('An uncertain lock was left in place. Check the Git lock before retrying.')
})
