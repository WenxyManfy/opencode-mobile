import { expect,test } from "bun:test"
import { existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync } from "node:fs"
import { dirname,join,relative } from "node:path"
import versions from "../versions.json"
import { phoneLayout } from "../scripts/phone-layout"
import { scratch } from "../scripts/tools"

test("local branch creation verifies current HEAD and creates only an absent direct ref",async()=>{
  const git=Bun.which("git")!;expect(git).toBeTruthy()
  const root=realpathSync(join(import.meta.dir,"..")), temp=realpathSync(scratch)
  for(let parent=temp;;parent=dirname(parent)){
    if(existsSync(join(parent,".git")))throw Error("Use scratch outside checkouts")
    if(dirname(parent)===parent)break
  }
  const tmp=realpathSync(mkdtempSync(join(temp,"git-branch-create-")))
  if(!relative(temp,tmp).startsWith("git-branch-create-"))throw Error("unsafe fixture root")
  try{
    const source=readFileSync(join(root,"android/phone/git.rs"),"utf8")
    const from=source.indexOf("mod history_reader {"),to=source.indexOf("// UI and transport",from)
    expect(from).toBeGreaterThan(0);expect(to).toBeGreaterThan(from)
    const harness=join(tmp,"branch.rs"),binary=join(tmp,process.platform==="win32"?"branch.exe":"branch")
    await Bun.write(harness,source.slice(from,to)+[
      'use history_reader::*;',
      'fn main(){',
      '    use std::{env,path::Path,process::Command};',
      '    let args:Vec<_>=env::args().skip(1).collect();',
      '    let mode=&args[0];let git=Path::new(&args[1]);let home=Path::new(&args[2]);let repo=Path::new(&args[3]);let name=&args[4];',
      '    if mode=="validate" {println!("{}",valid_branch_name(name));return;}',
      '    let run=|cmd:&[&str]| { assert!(Command::new(git).current_dir(repo).env("GIT_CONFIG_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL",if cfg!(windows){"NUL"}else{"/dev/null"}).env("GIT_ALLOW_PROTOCOL","").args(cmd).status().unwrap().success()); };',
      '    let read=|cmd:&[&str]| {let p=Command::new(git).current_dir(repo).args(cmd).output().unwrap();assert!(p.status.success());String::from_utf8(p.stdout).unwrap().trim().to_owned()};',
      '    let origin=match read_branch_base(git,home,repo){Ok(v)=>v,Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}};',
      '    if mode=="base"{println!("{}|{}",origin.branch,origin.parent);return;}',
      '    if mode=="stale-before-review" {run(&["branch","fixture-other"]);run(&["symbolic-ref","HEAD","refs/heads/fixture-other"]);}',
      '    let selection=BranchSelection{origin,name:name.clone()};',
      '    let preview=match preview_branch(git,home,repo,&selection){Ok(v)=>v,Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}};',
      '    if mode=="preview"{println!("{}|{}|{}",preview.origin.branch,preview.origin.parent,preview.target);return;}',
      '    match mode.as_str(){',
      '      "stale-head"|"alias-race"|"prepared"=>run(&["branch","fixture-other"]),',
      '      _=>{}',
      '    }',
      '    if mode=="stale-head"{run(&["symbolic-ref","HEAD","refs/heads/fixture-other"]);}',
      '    let earlier=read(&["rev-parse","HEAD^"]);',
      '    let result=create_branch_with(git,home,repo,&preview,|step,meta|{',
      '        match (mode.as_str(),step){',
      '          ("alias-race",BranchStep::BeforePrepare)=>run(&["symbolic-ref","refs/heads/main","refs/heads/fixture-other"]),',
      '          ("target-race",BranchStep::SourcePrepared)=>run(&["update-ref",&preview.target,&earlier]),',
      '          ("lock-race",BranchStep::SourcePrepared)=>std::fs::write(meta.join(format!("{}.lock",preview.target)),"foreign writer").unwrap(),',
      '          ("prepared",BranchStep::Prepared)=>{',
      '             for lock in ["HEAD.lock".to_owned(),format!("{}.lock",preview.origin.branch),format!("{}.lock",preview.target)] {assert!(meta.join(lock).is_file());}',
      '             let other=Command::new(git).current_dir(repo).args(["symbolic-ref","HEAD","refs/heads/fixture-other"]).output().unwrap();assert!(!other.status.success());',
      '             let other=Command::new(git).current_dir(repo).args(["update-ref",&preview.target,&earlier]).output().unwrap();assert!(!other.status.success());',
      '             let other=Command::new(git).current_dir(repo).args(["update-ref",&preview.origin.branch,&earlier]).output().unwrap();assert!(!other.status.success());',
      '          }',
      '          ("cancel-prepared",BranchStep::Prepared)=>return Err(BranchError::Stale),',
      '          ("config-race",BranchStep::Prepared)=>run(&["config","core.logallrefupdates","false"]),',
      '          ("log-race",BranchStep::Prepared)=>{let log=meta.join("logs").join(&preview.target);std::fs::create_dir_all(log.parent().unwrap()).unwrap();std::fs::write(log,"external orphan log").unwrap();},',
      '          _=>{}',
      '        }Ok(())',
      '    });',
      '    match result{Ok(v)=>println!("{}|{}",v.target,v.origin.parent),Err(e)=>{eprintln!("{e:?}");std::process::exit(2)}}',
      '}',''
    ].join("\n"))
    const nullFile=process.platform==="win32"?"NUL":"/dev/null"
    const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith("GIT_"))),GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:nullFile,GIT_ATTR_NOSYSTEM:"1",GIT_ALLOW_PROTOCOL:"",GIT_TERMINAL_PROMPT:"0"}
    const run=(args:string[],cwd=tmp)=>Bun.spawnSync(args,{cwd,env,stdout:"pipe",stderr:"pipe",timeout:60_000})
    const invoke=(args:string[],cwd=tmp)=>{const p=run(args,cwd);if(!p.success)throw Error(args[0]+" returned "+p.exitCode+": "+p.stderr.toString());return p.stdout.toString().trim()}
    invoke(["rustc","+"+versions.rust,"--edition=2024",harness,"-o",binary])
    const home=join(tmp,"home")
    const make=(name:string,dirty=false,under=join(home,"projects"))=>{
      const repo=join(under,name);mkdirSync(repo,{recursive:true})
      const at=(args:string[])=>invoke([git,"-C",repo,"-c","core.attributesFile="+nullFile,...args])
      at(["init","--quiet","-b","main","--template="]);at(["config","user.name","Fixture"]);at(["config","user.email","fixture@example.invalid"]);at(["config","core.logallrefupdates","true"]);at(["config","core.autocrlf","false"])
      for(const path of ["a.txt","b.txt","missing.txt","linked.txt"]){writeFileSync(join(repo,path),"base "+path+"\n");at(["add","--",path])}
      at(["commit","--quiet","-m","Baseline"]);writeFileSync(join(repo,"a.txt"),"committed second\n");at(["add","--","a.txt"]);at(["commit","--quiet","-m","Second"])
      if(dirty){
        writeFileSync(join(repo,"a.txt"),"staged synthetic\n");at(["add","--","a.txt"]);writeFileSync(join(repo,"a.txt"),"unstaged later\n")
        writeFileSync(join(repo,"b.txt"),"working b\n");writeFileSync(join(repo,"untracked.txt"),"untracked fixture\n");rmSync(join(repo,"missing.txt"))
        const outside=join(tmp,"outside");mkdirSync(outside,{recursive:true});writeFileSync(join(outside,"fixture.txt"),"outside synthetic")
        rmSync(join(repo,"linked.txt"));if(process.platform==="win32")symlinkSync(outside,join(repo,"linked.txt"),"junction");else symlinkSync(join(outside,"fixture.txt"),join(repo,"linked.txt"))
      }
      return {repo,at}
    }
    const call=(mode:string,f:ReturnType<typeof make>,name="feature/demo")=>run([binary,mode,git,home,f.repo,name])
    const result=(mode:string,f:ReturnType<typeof make>,name="feature/demo")=>{const p=call(mode,f,name);if(!p.success)throw Error(p.stderr.toString());return p.stdout.toString().trim()}
    const metadata=(repo:string)=>{
      const base=join(repo,".git")
      return Object.fromEntries(readdirSync(base,{recursive:true}).map(String).filter(name=>statSync(join(base,name)).isFile()).sort().map(name=>[name.replaceAll("\\","/"),readFileSync(join(base,name)).toString("base64")]))
    }
    const f=make("dirty",true)
    const current=f.at(["rev-parse","HEAD"]), before=metadata(f.repo)
    const working=["a.txt","b.txt","untracked.txt"].map(path=>readFileSync(join(f.repo,path)))
    const link=realpathSync(join(f.repo,"linked.txt")),outside=readFileSync(join(tmp,"outside","fixture.txt"))
    expect(result("base",f)).toBe("refs/heads/main|"+current)
    expect(result("preview",f)).toBe("refs/heads/main|"+current+"|refs/heads/feature/demo")
    expect(metadata(f.repo)).toEqual(before)
    for(const name of ["","-bad","../bad","foo/../x","foo//x","foo/.dot","foo.lock","foo.LOCK","HEAD","HEAD/a","refs/heads/demo","foo@{1}","foo\\bar","foo:bar","foo bar","foo\u200bbar","foo.","NUL","aux.txt","feature/COM1","a/b/c/d/e/f/g","a".repeat(81)]){
      expect(result("validate",f,name)).toBe("false")
    }
    for(const name of ["feature/demo","bugfix/a-2.0","release_1","v2","123"]){expect(result("validate",f,name)).toBe("true")}
    for(const name of ["../bad","HEAD","foo.lock"]){const p=call("preview",f,name);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain("InvalidName")}
    expect(result("create",f)).toBe("refs/heads/feature/demo|"+current)
    const after=metadata(f.repo)
    expect(Object.keys(after).filter(name=>!(name in before)).sort()).toEqual(["logs/refs/heads/feature/demo","refs/heads/feature/demo"])
    expect(Object.fromEntries(Object.entries(after).filter(([name])=>name in before))).toEqual(before)
    expect(f.at(["rev-parse","refs/heads/feature/demo"])).toBe(current)
    expect(f.at(["symbolic-ref","HEAD"])).toBe("refs/heads/main")
    expect(["a.txt","b.txt","untracked.txt"].map(path=>readFileSync(join(f.repo,path)))).toEqual(working)
    expect(existsSync(join(f.repo,"missing.txt"))).toBe(false);expect(realpathSync(join(f.repo,"linked.txt"))).toBe(link)
    expect(readFileSync(join(tmp,"outside","fixture.txt"))).toEqual(outside)
    const repeat=call("create",f);expect(repeat.exitCode).toBe(2);expect(repeat.stderr.toString()).toContain("Exists");expect(metadata(f.repo)).toEqual(after)
    // Ref namespace collision checks include packed names, prefix, case-only,
    // a dangling symbolic ref hidden from normal branch listings and locks.
    const conflicts=make("conflicts")
    conflicts.at(["branch","packed"]);conflicts.at(["pack-refs","--all","--prune"])
    conflicts.at(["branch","prefix"]);conflicts.at(["branch","other/sub"]);conflicts.at(["branch","CaseDir/One"])
    conflicts.at(["symbolic-ref","refs/heads/dangling","refs/heads/missing-target"])
    for(const name of ["orphan","orphanParent/sub","LogCase/existing"]){
      const log=join(conflicts.repo,".git/logs/refs/heads",name);mkdirSync(dirname(log),{recursive:true});writeFileSync(log,"synthetic orphan reflog")
    }
    const conflictBefore=metadata(conflicts.repo)
    for(const name of ["packed","PACKED","prefix/child","other","casedir/Two","CaseDir/one","dangling","DANGLING","orphan","ORPHAN","orphanParent","orphan/child","logcase/new"]){
      const p=call("preview",conflicts,name);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain("Exists")
    }
    expect(metadata(conflicts.repo)).toEqual(conflictBefore)
    // Packed active ref is also supported. No unrelated packed ref rewritten.
    const packed=make("packed-active");packed.at(["pack-refs","--all","--prune"])
    const packedBefore=metadata(packed.repo);expect(result("create",packed,"fresh")).toContain("refs/heads/fresh|")
    const packedAfter=metadata(packed.repo)
    expect(Object.fromEntries(Object.entries(packedAfter).filter(([name])=>name in packedBefore))).toEqual(packedBefore)
    expect(Object.keys(packedAfter).filter(name=>!(name in packedBefore)).sort()).toEqual(["logs/refs/heads/fresh","refs/heads/fresh"])
    const denied=(mode:string,reason:string,modify?:(f:ReturnType<typeof make>)=>void,name="fresh")=>{
      const f=make(mode);modify?.(f);const before=metadata(f.repo)
      const p=call(mode,f,name);expect(p.exitCode).toBe(2);expect(p.stderr.toString()).toContain(reason)
      const after=metadata(f.repo)
      const existingAllowed=mode==="stale-head"||mode==="stale-before-review"?["HEAD","logs/HEAD"]:mode==="alias-race"?["refs/heads/main","logs/refs/heads/main","logs/HEAD"]:mode==="config-race"?["config"]:[]
      const newAllowed=["stale-head","stale-before-review","alias-race"].includes(mode)?["refs/heads/fixture-other","logs/refs/heads/fixture-other"]:mode==="target-race"?["refs/heads/fresh","logs/refs/heads/fresh"]:mode==="lock-race"?["refs/heads/fresh.lock"]:mode==="log-race"?["logs/refs/heads/fresh"]:[]
      expect(Object.keys(before).filter(name=>!existingAllowed.includes(name)&&after[name]!==before[name])).toEqual([])
      expect(Object.keys(after).filter(name=>!(name in before)&&!newAllowed.includes(name))).toEqual([])
      for(const lock of [".git/HEAD.lock",".git/refs/heads/main.lock",".git/refs/heads/"+name+".lock"]){
        if(!["existing-lock","lock-race"].includes(mode))expect(existsSync(join(f.repo,lock))).toBe(false)
      }
      return f
    }
    denied("stale-before-review","Stale")
    const stale=denied("stale-head","Stale");expect(stale.at(["symbolic-ref","HEAD"])).toBe("refs/heads/fixture-other")
    const alias=denied("alias-race","Stale");expect(alias.at(["symbolic-ref","--no-recurse","refs/heads/main"])).toBe("refs/heads/fixture-other");expect(existsSync(join(alias.repo,".git/refs/heads/fresh"))).toBe(false)
    const target=denied("target-race","Busy");expect(target.at(["rev-parse","refs/heads/fresh"])).toBe(target.at(["rev-parse","HEAD^"]))
    const existingLock=denied("existing-lock","Busy",f=>writeFileSync(join(f.repo,".git/refs/heads/fresh.lock"),"foreign writer"))
    expect(readFileSync(join(existingLock.repo,".git/refs/heads/fresh.lock"),"utf8")).toBe("foreign writer")
    const lockRace=denied("lock-race","LockCleanupUncertain");expect(readFileSync(join(lockRace.repo,".git/refs/heads/fresh.lock"),"utf8")).toBe("foreign writer")
    const cancel=denied("cancel-prepared","Stale");expect(existsSync(join(cancel.repo,".git/refs/heads/fresh"))).toBe(false)
    const changed=denied("config-race","Stale");expect(changed.at(["config","core.logallrefupdates"])).toBe("false");expect(existsSync(join(changed.repo,".git/refs/heads/fresh"))).toBe(false)
    const orphanRace=denied("log-race","Exists");expect(readFileSync(join(orphanRace.repo,".git/logs/refs/heads/fresh"),"utf8")).toBe("external orphan log");expect(existsSync(join(orphanRace.repo,".git/refs/heads/fresh"))).toBe(false)
    denied("detached","Unsupported",f=>f.at(["update-ref","--no-deref","HEAD",f.at(["rev-parse","HEAD"])]))
    denied("source-alias","Unsupported",f=>{f.at(["branch","alias-target"]);f.at(["symbolic-ref","refs/heads/main","refs/heads/alias-target"])})
    denied("signing","Unsupported",f=>f.at(["config","commit.gpgsign","true"]))
    denied("hook","Unsupported",f=>{mkdirSync(join(f.repo,".git/hooks"),{recursive:true});writeFileSync(join(f.repo,".git/hooks/reference-transaction"),"synthetic forbidden hook")})
    const outsideRepo=make("not-owned",false,join(tmp,"outside-repos"))
    expect(call("preview",outsideRepo).exitCode).toBe(2)
    const prepared=make("prepared")
    const parent=prepared.at(["rev-parse","HEAD"]),index=readFileSync(join(prepared.repo,".git/index")),config=readFileSync(join(prepared.repo,".git/config")),preparedBefore=metadata(prepared.repo)
    expect(result("prepared",prepared,"fresh")).toBe("refs/heads/fresh|"+parent)
    expect(prepared.at(["rev-parse","refs/heads/main"])).toBe(parent);expect(prepared.at(["symbolic-ref","HEAD"])).toBe("refs/heads/main")
    expect(readFileSync(join(prepared.repo,".git/index"))).toEqual(index);expect(readFileSync(join(prepared.repo,".git/config"))).toEqual(config)
    const preparedAfter=metadata(prepared.repo)
    expect(Object.fromEntries(Object.entries(preparedAfter).filter(([name])=>name in preparedBefore))).toEqual(preparedBefore)
    expect(Object.keys(preparedAfter).filter(name=>!(name in preparedBefore)).sort()).toEqual(["logs/refs/heads/fixture-other","logs/refs/heads/fresh","refs/heads/fixture-other","refs/heads/fresh"])
    for(const lock of [".git/HEAD.lock",".git/refs/heads/main.lock",".git/refs/heads/fresh.lock"])expect(existsSync(join(prepared.repo,lock))).toBe(false)
  }finally{rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
},120_000)

test("Android branch workflow explicitly reviews exact ref and commit before creating without checkout",()=>{
  const base=join(import.meta.dir,"../upstream/opencode/packages/desktop")
  const targets=["features/review/src/lib.rs","features/review/src/engine.rs","features/review/src/mobile/mod.rs","apps/desktop/src/plugin_host/native/diff/versions.rs"]
  const files=new Map<string,string>()
  phoneLayout((path,change)=>{if(targets.includes(path)){expect(files.has(path)).toBe(false);files.set(path,change(readFileSync(join(base,path),"utf8")))}})
  expect(files.size).toBe(targets.length)
  expect(files.get(targets[0]!)).toContain("pub git_branch: android_git::BranchUi")
  expect(files.get(targets[0]!)).toContain("git_branch: android_git::BranchUi::default()")
  expect(files.get(targets[0]!)).toContain("CreateLocalGitBranch { session_id: String")
  expect(files.get(targets[1]!)).toContain("crate::android_git::read_branch_base(server, &base, &dir)")
  expect(files.get(targets[1]!)).toContain("crate::android_git::read_branch_preview(server, &base, &dir, &selection)")
  expect(files.get(targets[1]!)).toContain("crate::android_git::write_branch(server, &base, &dir, &request)")
  expect(files.get(targets[1]!)).toContain("crate::android_git::branch_completed(host, &session_id, &base, &dir, generation, result, tx)")
  expect(files.get(targets[2]!)).toContain("crate::android_git::branch_button(s, p, id)")
  expect(files.get(targets[3]!)!.match(/\.git_branch\.hash\(&mut h\)/g)).toHaveLength(2)
  const source=readFileSync(join(import.meta.dir,"../android/phone/git.rs"),"utf8")
  const panel=source.slice(source.indexOf("pub fn branch_button"),source.indexOf("pub(super) fn history_completed"))
  expect(panel).toContain("stage_target(s,&sid)")
  expect(panel).toContain("origin.branch")
  expect(panel).toContain("origin.parent")
  expect(panel).toContain("preview.target")
  expect(panel).toContain("BranchPhase::Reviewing(selection.clone())")
  expect(panel).toContain("let BranchPhase::Ready(preview)=&open.phase")
  expect(panel).toContain("open.generation!=generation")
  expect(panel).toContain("Create branch (no checkout)")
  expect(panel).toContain("Current branch, index and working files stay unchanged")
  expect(panel).toContain("No push or remote tracking")
  expect(panel).not.toContain(".on_submit(")
  expect(panel).not.toContain("super::refresh(host,sid)")
  expect(source).toContain("other_git_write_busy(host)")
  expect(source).toContain("host.review().git_branch.busy()")
  const create=source.slice(source.indexOf("pub(super) fn create_branch_with"),source.indexOf("pub fn parse(bytes"))
  const protocol=source.slice(source.indexOf("enum BranchTxnKind"),source.indexOf("fn source_branch_held"))
  expect(protocol).toContain('BranchTxnKind::SourceGuard=>format!("start\\0verify {reference}\\0{parent}\\0prepare\\0")')
  expect(protocol).toContain('BranchTxnKind::TargetCreate=>format!("start\\0create {reference}\\0{parent}\\0prepare\\0")')
  expect(protocol).toContain('self.kind!=BranchTxnKind::TargetCreate')
  expect(protocol).toContain('write_all(b"commit\\0")')
  expect(protocol).toContain('write_all(b"abort\\0")')
  expect(create).toContain("source_branch_held")
  expect(create).toContain("path_identity(&target_lock,false)")
  expect(create).toContain("branch_absent(&fresh,&preview.target,Some(&target_lock),deadline)")
  expect(create).toContain("create.commit_target(deadline)")
  expect(create.indexOf("target.take().is_none_or(BranchTxn::finish)")).toBeLessThan(create.indexOf("source.finish()"))
  expect(create).not.toContain("source.commit_target(")
  expect(protocol).not.toContain("remove_file(")
  expect(create).not.toContain("remove_file(")
  expect(create).not.toContain("update-index")
  expect(create).not.toContain("write-tree")
  expect(create).not.toContain("commit-tree")
  expect(create).not.toContain('"checkout"')
})
