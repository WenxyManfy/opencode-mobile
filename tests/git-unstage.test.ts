import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import versions from "../versions.json"
import { phoneLayout } from "../scripts/phone-layout"

// Execute the actual extracted Android Rust backend with disposable Git repos.
// No network, real project, credentials, hooks, user configuration or worktree writes by unstage.
test("unstage exactly selected tracked index entries to HEAD, preserving worktree and other index records", async () => {
  const git=Bun.which("git")!
  expect(git).toBeTruthy()
  const root=realpathSync(join(import.meta.dir,".."))
  const tmp=realpathSync(mkdtempSync(join(root,".git-unstage-test-")))
  if(!relative(root,tmp).startsWith(".git-unstage-test-")) throw Error("unsafe fixture path")
  try {
    const source=readFileSync(join(root,"android/phone/git.rs"),"utf8")
    const from=source.indexOf("mod history_reader {"),to=source.indexOf("// UI and transport",from)
    expect(from).toBeGreaterThan(0);expect(to).toBeGreaterThan(from)
    const harness=join(tmp,"unstage.rs"),binary=join(tmp,process.platform==="win32"?"unstage.exe":"unstage")
    await Bun.write(harness,source.slice(from,to)+[
      'use history_reader::*;',
      'fn main() {',
      '    use std::{env,path::Path,process::Command};',
      '    let args:Vec<_>=env::args().skip(1).collect();',
      '    let mode=&args[0]; let git=Path::new(&args[1]); let home=Path::new(&args[2]); let repo=Path::new(&args[3]); let selected=&args[4..];',
      '    if mode=="list" { match unstage_candidates(git,home,repo) {Ok(v)=>for p in v {println!("{p}");},Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}} return; }',
      '    let preview=match if mode=="wrong-unstage" {preview_stage(git,home,repo,selected)}else{preview_unstage(git,home,repo,selected)} {Ok(v)=>v,Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}};',
      '    if mode=="preview" {for f in preview.files {println!("{}|{}|{}|{}|{}",f.path,f.old_mode,f.old_oid,f.new_mode,f.new_oid);} return;}',
      '    let run=|cmd:&[&str]| { assert!(Command::new(git).current_dir(repo).env("GIT_CONFIG_NOSYSTEM","1").env("GIT_ATTR_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL",if cfg!(windows){"NUL"}else{"/dev/null"}).env("GIT_ALLOW_PROTOCOL","").args(["-c",if cfg!(windows){"core.attributesFile=NUL"}else{"core.attributesFile=/dev/null"}]).args(cmd).status().unwrap().success()); };',
      '    if mode=="wrong-stage" { match stage_selected(git,home,repo,&preview) {Ok(_)=>panic!("wrong action accepted"),Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}} }',
      '    if mode=="wrong-unstage" { match unstage_selected(git,home,repo,&preview) {Ok(_)=>panic!("wrong action accepted"),Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}} }',
      '    match mode.as_str() {',
      '        "stale-index"=>{std::fs::write(repo.join("b.txt"),"external index edit").unwrap();run(&["add","--","b.txt"]);}',
      '        "stale-branch"|"alias"|"prepared"=>run(&["branch","fixture-other"]),',
      '        _=>{}',
      '    }',
      '    let before=std::fs::read(repo.join(".git/index")).unwrap();',
      '    let result=unstage_selected_with(git,home,repo,&preview,|step,path| {',
      '        match (mode.as_str(),step) {',
      '            ("stale-branch",StageStep::BeforeRefVerification)=>run(&["symbolic-ref","HEAD","refs/heads/fixture-other"]),',
      '            ("alias",StageStep::BeforeRefVerification)=>run(&["symbolic-ref","refs/heads/main","refs/heads/fixture-other"]),',
      '            ("prepared",StageStep::Prepared)=>{',
      '                assert!(path.join("HEAD.lock").is_file());assert!(path.join("refs/heads/main.lock").is_file());',
      '                let other=Command::new(git).current_dir(repo).args(["symbolic-ref","HEAD","refs/heads/fixture-other"]).output().unwrap();assert!(!other.status.success());',
      '            }',
      '            ("late-file",StageStep::BeforeInstall)=>std::fs::write(repo.join("a.txt"),"late external working edit").unwrap(),',
      '            ("replace-lock",StageStep::IndexLocked)=>{',
      '                let bytes=std::fs::read(path).unwrap();let other=path.with_extension("fixture-replacement");',
      '                std::thread::sleep(std::time::Duration::from_millis(50));std::fs::write(&other,bytes).unwrap();',
      '                std::fs::remove_file(path).unwrap();std::fs::rename(other,path).unwrap();',
      '            }',
      '            ("partial-lock",StageStep::BeforeInstall)=>{std::fs::write(path,b"ocm-par").unwrap();return Err(StageError::Guard(CommitError::Failed));}',
      '            _=>{}',
      '        } Ok(())',
      '    });',
      '    match result {Ok(count)=>println!("unstaged {count}"),Err(e)=>{assert_eq!(before,std::fs::read(repo.join(".git/index")).unwrap());eprintln!("{e:?}");std::process::exit(2)}}',
      '}',
      ''
    ].join("\n"))
    const nullFile=process.platform==="win32"?"NUL":"/dev/null"
    const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith("GIT_"))),GIT_CONFIG_NOSYSTEM:"1",GIT_ATTR_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:nullFile,GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"}
    const run=(args:string[],cwd=tmp)=>Bun.spawnSync(args,{cwd,env,stdout:"pipe",stderr:"pipe",timeout:60_000})
    const invoke=(args:string[],cwd=tmp)=>{const p=run(args,cwd);if(!p.success)throw Error(args[0]+" returned "+p.exitCode+": "+p.stderr.toString());return p.stdout.toString().trim()}
    invoke(["rustc","+"+versions.rust,"--edition=2024",harness,"-o",binary])
    const home=join(tmp,"home")
    const make=(name:string,mixed=true)=>{
      const repo=join(home,"projects",name);mkdirSync(repo,{recursive:true})
      const argv=(args:string[])=>[git,"-C",repo,"-c","core.attributesFile="+nullFile,...args]
      const at=(args:string[])=>invoke(argv(args))
      const bytes=(args:string[])=>{const p=run(argv(args));if(!p.success)throw Error(p.stderr.toString());return p.stdout}
      at(["init","--quiet","-b","main","--template="]);at(["config","user.name","Fixture"]);at(["config","user.email","fixture@example.invalid"]);at(["config","core.autocrlf","false"])
      for(const path of ["a.txt","b.txt","flag.txt","deleted.txt","mode.txt","only-wt.txt",".env"]){writeFileSync(join(repo,path),"base "+path+"\n");at(["add","--",path])}
      at(["commit","--quiet","-m","Baseline"])
      if(mixed){
        writeFileSync(join(repo,"a.txt"),"index-only version of a\n");at(["add","--","a.txt"]);writeFileSync(join(repo,"a.txt"),"different worktree a\n")
        writeFileSync(join(repo,"b.txt"),"staged b\n");at(["add","--","b.txt"]);writeFileSync(join(repo,"b.txt"),"worktree b\n")
        writeFileSync(join(repo,"flag.txt"),"staged flag\n");at(["add","--","flag.txt"]);at(["update-index","--assume-unchanged","--","flag.txt"])
        at(["rm","--quiet","--","deleted.txt"]);writeFileSync(join(repo,"new.txt"),"staged new\n");at(["add","--","new.txt"])
        writeFileSync(join(repo,"only-wt.txt"),"unprepared worktree only\n")
        writeFileSync(join(repo,".env"),"synthetic secret change\n");at(["add","--",".env"])
        at(["update-index","--chmod=+x","--","mode.txt"])
        writeFileSync(join(repo,"untracked.txt"),"untracked fixture\n")
      }else{
        writeFileSync(join(repo,"a.txt"),"index a\n");at(["add","--","a.txt"]);writeFileSync(join(repo,"a.txt"),"later working a\n")
      }
      return {repo,at,bytes}
    }
    const call=(mode:string,f:ReturnType<typeof make>,selected=["a.txt"])=>run([binary,mode,git,home,f.repo,...selected])
    const invokeCall=(mode:string,f:ReturnType<typeof make>,selected=["a.txt"])=>{const p=call(mode,f,selected);if(!p.success)throw Error(p.stderr.toString());return p.stdout.toString().trim()}
    const objects=(repo:string)=>{
      const path=join(repo,".git/objects")
      return readdirSync(path,{recursive:true}).map(String).filter(name=>statSync(join(path,name)).isFile()).sort().map(name=>[name,readFileSync(join(path,name)).toString("base64")])
    }
    const f=make("mixed")
    const head=f.at(["rev-parse","HEAD"]), oldA=f.at(["rev-parse",":a.txt"]), parentA=f.at(["rev-parse","HEAD:a.txt"]), parentMode=f.at(["rev-parse","HEAD:mode.txt"])
    const before=readFileSync(join(f.repo,".git/index")), objectBefore=objects(f.repo)
    const other=["b.txt","flag.txt","deleted.txt","new.txt","only-wt.txt",".env"]
    const otherIndex=f.bytes(["ls-files","--stage","--debug","-z","--",...other])
    const worktreeNames=["a.txt","b.txt","flag.txt","new.txt","only-wt.txt",".env","mode.txt","untracked.txt"]
    const worktreeBefore=worktreeNames.map(path=>readFileSync(join(f.repo,path)))
    expect(invokeCall("list",f,[]).split(/\r?\n/)).toEqual(["a.txt","b.txt","mode.txt"])
    expect(invokeCall("preview",f,["a.txt","mode.txt"])).toBe("a.txt|100644|"+oldA+"|100644|"+parentA+"\nmode.txt|100755|"+parentMode+"|100644|"+parentMode)
    expect(readFileSync(join(f.repo,".git/index"))).toEqual(before)
    expect(objects(f.repo)).toEqual(objectBefore)
    const refuse=(mode:string,selected:string[],reason:string)=>{
      const p=call(mode,f,selected);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain(reason)
      expect(readFileSync(join(f.repo,".git/index"))).toEqual(before)
    }
    refuse("preview",["new.txt"],"NotTracked");refuse("preview",["untracked.txt"],"NotTracked")
    refuse("preview",["deleted.txt"],"NotTracked");refuse("preview",["flag.txt"],"NotTracked")
    refuse("preview",[".env"],"UnsafePath");refuse("preview",["../outside"],"UnsafePath")
    refuse("preview",["only-wt.txt"],"NoChange");refuse("preview",["a.txt","a.txt"],"Selection")
    refuse("preview",Array.from({length:21},(_,i)=>"path"+i),"Selection")
    refuse("wrong-stage",["a.txt"],"Selection");refuse("wrong-unstage",["a.txt"],"Selection")
    expect(invokeCall("unstage",f,["a.txt","mode.txt"])).toBe("unstaged 2")
    expect(f.at(["rev-parse",":a.txt"])).toBe(parentA)
    expect(f.at(["ls-files","--stage","--","mode.txt"])).toBe("100644 "+parentMode+" 0\tmode.txt")
    expect(f.bytes(["ls-files","--stage","--debug","-z","--",...other])).toEqual(otherIndex)
    expect(f.at(["rev-parse","HEAD"])).toBe(head)
    expect(f.at(["symbolic-ref","HEAD"])).toBe("refs/heads/main")
    expect(worktreeNames.map(path=>readFileSync(join(f.repo,path)))).toEqual(worktreeBefore)
    expect(existsSync(join(f.repo,"deleted.txt"))).toBe(false)
    expect(objects(f.repo)).toEqual(objectBefore)
    expect(invokeCall("list",f,[])).toBe("b.txt")
    expect(existsSync(join(f.repo,".git/index.lock"))).toBe(false)
    expect(readdirSync(join(f.repo,".git")).some(name=>name.startsWith("ocm-stage-index-"))).toBe(false)
    const deny=(mode:string,reason:string,modify?:(f:ReturnType<typeof make>)=>void)=>{
      const f=make(mode,false);modify?.(f);const a=f.at(["rev-parse",":a.txt"]),head=f.at(["rev-parse","HEAD"])
      const before=readFileSync(join(f.repo,".git/index")),ob=objects(f.repo)
      const p=call(mode,f);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain(reason)
      expect(f.at(["rev-parse",":a.txt"])).toBe(a);expect(f.at(["rev-parse","HEAD"])).toBe(head)
      if(mode!=="stale-index"){expect(readFileSync(join(f.repo,".git/index"))).toEqual(before);expect(objects(f.repo)).toEqual(ob)}
      expect(existsSync(join(f.repo,".git/HEAD.lock"))).toBe(false)
      expect(existsSync(join(f.repo,".git/refs/heads/main.lock"))).toBe(false)
      return f
    }
    const stale=deny("stale-index","Stale");expect(stale.at(["show",":b.txt"])).toBe("external index edit")
    const moved=deny("stale-branch","Stale");expect(moved.at(["symbolic-ref","HEAD"])).toBe("refs/heads/fixture-other")
    const alias=deny("alias","Stale");expect(alias.at(["symbolic-ref","--no-recurse","refs/heads/main"])).toBe("refs/heads/fixture-other")
    // The logical unstage snapshot depends on index/HEAD, not working
    // file metadata. An independent edit even during the prepared transaction
    // must remain exactly as written, without changing approved index action.
    const indexOnly=(f:ReturnType<typeof make>,mode="unstage")=>{
      const head=f.at(["rev-parse","HEAD"]),branch=f.at(["symbolic-ref","HEAD"]),parent=f.at(["rev-parse","HEAD:a.txt"]),ob=objects(f.repo)
      const other=f.bytes(["ls-files","--stage","--debug","-z","--","b.txt","flag.txt","deleted.txt","mode.txt","only-wt.txt",".env"])
      expect(f.at(["rev-parse",":a.txt"])).not.toBe(parent)
      expect(invokeCall("list",f,[])).toBe("a.txt")
      expect(invokeCall(mode,f)).toBe("unstaged 1")
      expect(f.at(["rev-parse",":a.txt"])).toBe(parent)
      expect(f.at(["rev-parse","HEAD"])).toBe(head);expect(f.at(["symbolic-ref","HEAD"])).toBe(branch)
      expect(objects(f.repo)).toEqual(ob)
      expect(f.bytes(["ls-files","--stage","--debug","-z","--","b.txt","flag.txt","deleted.txt","mode.txt","only-wt.txt",".env"])).toEqual(other)
      expect(invokeCall("list",f,[])).toBe("")
      expect(existsSync(join(f.repo,".git/index.lock"))).toBe(false)
    }
    const late=make("late-file",false);indexOnly(late,"late-file")
    expect(readFileSync(join(late.repo,"a.txt"),"utf8")).toBe("late external working edit")
    const busy=deny("busy","Busy",f=>writeFileSync(join(f.repo,".git/index.lock"),"other writer"))
    expect(readFileSync(join(busy.repo,".git/index.lock"),"utf8")).toBe("other writer")
    const replaced=deny("replace-lock","LockCleanupUncertain");expect(readFileSync(join(replaced.repo,".git/index.lock"),"utf8")).toStartWith("ocm-stage-")
    const partial=deny("partial-lock","LockCleanupUncertain");expect(readFileSync(join(partial.repo,".git/index.lock"),"utf8")).toBe("ocm-par")
    const prepared=make("prepared",false),preparedHead=prepared.at(["rev-parse","HEAD"]),preparedObjects=objects(prepared.repo),preparedWt=readFileSync(join(prepared.repo,"a.txt"))
    expect(invokeCall("prepared",prepared)).toBe("unstaged 1")
    expect(prepared.at(["rev-parse","HEAD"])).toBe(preparedHead);expect(prepared.at(["symbolic-ref","HEAD"])).toBe("refs/heads/main")
    expect(readFileSync(join(prepared.repo,"a.txt"))).toEqual(preparedWt);expect(objects(prepared.repo)).toEqual(preparedObjects)
    expect(invokeCall("list",prepared,[])).toBe("")
    const missing=make("missing",false);rmSync(join(missing.repo,"a.txt"))
    indexOnly(missing);expect(existsSync(join(missing.repo,"a.txt"))).toBe(false)
    const linked=make("linked",false),outside=join(tmp,"outside");mkdirSync(outside);writeFileSync(join(outside,"fixture.txt"),"outside synthetic")
    rmSync(join(linked.repo,"a.txt"))
    if(process.platform==="win32")symlinkSync(outside,join(linked.repo,"a.txt"),"junction");else symlinkSync(join(outside,"fixture.txt"),join(linked.repo,"a.txt"))
    const target=realpathSync(join(linked.repo,"a.txt")),outsideBefore=readFileSync(join(outside,"fixture.txt"))
    indexOnly(linked)
    expect(realpathSync(join(linked.repo,"a.txt"))).toBe(target)
    expect(readFileSync(join(outside,"fixture.txt"))).toEqual(outsideBefore)
  }finally{rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
},120_000)

test("Android unstage obtains actual staged candidates with separate explicit confirmation and warning",()=>{
  const base=join(import.meta.dir,"../upstream/opencode/packages/desktop")
  const targets=["features/review/src/lib.rs","features/review/src/engine.rs","features/review/src/mobile/mod.rs"]
  const files=new Map<string,string>()
  phoneLayout((path,change)=>{if(targets.includes(path)){expect(files.has(path)).toBe(false);files.set(path,change(readFileSync(join(base,path),"utf8")))}})
  expect(files.size).toBe(targets.length)
  expect(files.get(targets[0]!)).toContain("ListGitUnstage { session_id: String")
  expect(files.get(targets[0]!)).toContain("GitUnstageCandidates { session_id: String")
  expect(files.get(targets[1]!)).toContain("crate::android_git::read_unstage_candidates(server, &base, &dir)")
  expect(files.get(targets[1]!)).toContain("crate::android_git::unstage_candidates_completed(host, &session_id, &base, &dir, generation, result, tx)")
  expect(files.get(targets[2]!)).toContain("crate::android_git::unstage_button(s, p, id)")
  const source=readFileSync(join(import.meta.dir,"../android/phone/git.rs"),"utf8")
  const back=source.slice(source.indexOf("pub fn unstage_candidates("),source.indexOf("fn stage_snapshot("))
  expect(back).toContain('"diff","--cached","--raw"')
  expect(back).toContain("f.status!='M'")
  expect(back).toContain('entry.flags!="0"')
  expect(back).not.toContain("capture_stage_file(")
  expect(back).not.toContain("canonicalize(")
  const unstageBranch=source.slice(source.indexOf("StageOperation::Unstage => {"),source.indexOf("if new_oid == old.oid"))
  expect(unstageBranch).toContain('["cat-file","-t",&head_oid]')
  expect(unstageBranch).toContain("(head_mode,head_oid,None)")
  expect(unstageBranch).not.toContain("capture_stage_file(")
  expect(unstageBranch).not.toContain("raw_attributes(")
  expect(unstageBranch).not.toContain("raw_hash(")
  expect(unstageBranch).not.toContain("canonicalize(")
  expect(unstageBranch).not.toContain("metadata(")
  const panel=source.slice(source.indexOf("pub fn unstage_button"),source.indexOf("pub(super) fn stage_completed"))
  expect(panel).toContain("StageOperation::Unstage,phase:StagePhase::Discovering")
  expect(panel).toContain("ReviewJob::ListGitUnstage")
  expect(panel).toContain("open.generation!=generation||open.operation!=StageOperation::Unstage")
  expect(panel).toContain("selected:Default::default()")
  expect(panel).toContain("operation:open.operation")
  expect(panel).toContain("Unstage selected files (index only)")
  expect(panel).toContain("staged-only hunks not present in the working file")
  expect(panel).toContain("working files stay unchanged")
  expect(panel).toContain("if preview.operation!=open.operation{return;}")
  expect(panel).toContain("s.review().git_commit.busy()")
  expect(panel).not.toContain(".on_submit(")
  const dispatch=source.slice(source.indexOf("pub fn write_stage("),source.indexOf("fn stage_error("))
  expect(dispatch).toContain("StageOperation::Unstage=>history_reader::unstage_selected")
  const transaction=source.slice(source.indexOf("fn change_index_with("),source.indexOf("pub fn parse(bytes"))
  expect(transaction).toContain("if snapshot.operation==StageOperation::Stage")
  expect(transaction).toContain("repo.raw_hash(git,&data.bytes,true,deadline)")
  expect(transaction).toContain("else if !contents.is_empty()")
  expect(transaction).toContain("verify_stage_refs(&repo,git,&snapshot")
  expect(transaction).toContain("std::fs::rename(&lock.path,&index)")
})
