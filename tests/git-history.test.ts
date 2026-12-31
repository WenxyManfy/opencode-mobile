import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import versions from "../versions.json"

// Exercise the exact Rust reader used on Android using the host's Git binary,
// in a disposable local repository. No server, credentials, or network.
test("Git history is bounded, local, newest-first and leaves the working tree unchanged", async () => {
  const git = Bun.which("git")
  expect(git).toBeTruthy()
  const tmp = mkdtempSync(join(import.meta.dir, "../.git-history-test-"))
  try {
    const source = readFileSync(join(import.meta.dir,"../android/phone/git.rs"),"utf8")
    const from = source.indexOf("mod history_reader {")
    const to = source.indexOf("// UI and transport", from)
    expect(from).toBeGreaterThan(0)
    expect(to).toBeGreaterThan(from)
    const harness = join(tmp,"history.rs")
    const binary = join(tmp,process.platform === "win32" ? "history.exe" : "history")
    const stateStart=source.indexOf("#[derive(Default, Hash)]\npub struct History")
    const stateEnd=source.indexOf("fn local_history_target", stateStart)
    const resultStart=source.indexOf("pub(super) fn history_completed")
    expect(stateStart).toBeGreaterThan(to)
    expect(stateEnd).toBeGreaterThan(stateStart)
    expect(resultStart).toBeGreaterThan(stateEnd)
    await Bun.write(harness, source.slice(from,to) + source.slice(stateStart,stateEnd) +
      source.slice(resultStart).replace("pub(super) fn","fn") + `
use history_reader::{Commit, HistoryError};
struct Pane { git_history: History }
trait ReviewHost { fn review_mut(&mut self) -> &mut Pane; }
impl ReviewHost for Pane { fn review_mut(&mut self) -> &mut Pane { self } }
#[derive(Default)] struct Tx(usize);
impl Tx { fn instant(&mut self) { self.0+=1; } }
fn state_probe() {
    let entry = HistoryOpen { session_id:"a".into(), base:"b".into(), dir:"c".into(),
        generation:2, result:None };
    let mut host = Pane { git_history:History { next:2, open:Some(entry) } };
    let mut tx = Tx::default();
    history_completed(&mut host,"a","b","c",1,Ok(Vec::new()),&mut tx);
    history_completed(&mut host,"x","b","c",2,Ok(Vec::new()),&mut tx);
    history_completed(&mut host,"a","x","c",2,Ok(Vec::new()),&mut tx);
    history_completed(&mut host,"a","b","x",2,Ok(Vec::new()),&mut tx);
    assert_eq!(tx.0,0);
    assert!(host.git_history.for_session("a","b","c").unwrap().result.is_none());
    history_completed(&mut host,"a","b","c",2,Ok(Vec::new()),&mut tx);
    assert_eq!(tx.0,1);
    assert!(host.git_history.for_session("a","b","c").unwrap().result.as_ref().unwrap().is_ok());
    host.git_history.open=None;
    history_completed(&mut host,"a","b","c",2,Err(HistoryError::Failed),&mut tx);
    assert_eq!(tx.0,1);
    assert!(host.git_history.open.is_none());
}
fn main() {
    use std::{env, path::Path};
    let args: Vec<_> = env::args().skip(1).collect();
    if args[0] == "parse" {
        state_probe();
        use history_reader::*;
        let hash = "a".repeat(40);
        let row = format!("{hash}\\0{}\\0{}\\0", "2026-12-30", "A\\u{202e}B");
        assert_eq!(parse(row.as_bytes()).unwrap()[0].subject, "AB");
        assert!(parse(format!("not-a-hash\\0{}\\0{}\\0","2026-12-30","text").as_bytes()).is_err());
        assert!(parse(row.repeat(13).as_bytes()).is_err());
        assert!(parse(&row.as_bytes()[..row.len()-1]).is_err());
        return;
    }
    match history_reader::read(Path::new(&args[1]),Path::new(&args[2]),Path::new(&args[3])) {
        Ok(entries) => for entry in entries { println!("{}|{}|{}", entry.hash, entry.date, entry.subject) },
        Err(error) => { eprintln!("{error:?}"); std::process::exit(2); }
    }
}
`)
    const invoke = (args: string[], cwd=tmp) => {
      const result = Bun.spawnSync(args, {cwd, env: {...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_TERMINAL_PROMPT:"0",GIT_ALLOW_PROTOCOL:""}, stdout:"pipe", stderr:"pipe", timeout:20000})
      if (!result.success) throw Error(`${args[0]} returned ${result.exitCode}: ${result.stderr.toString()}`)
      return result.stdout.toString().trim()
    }
    invoke(["rustc",`+${versions.rust}`,"--edition=2024",harness,"-o",binary])
    invoke([binary,"parse"])
    const home = join(tmp,"home"), repo=join(home,"projects","Test Repo"), outside=join(tmp,"outside")
    mkdirSync(repo,{recursive:true})
    mkdirSync(outside)
    const gitAt = (cwd:string,args:string[])=>invoke([git!, "-C",cwd,"-c","user.name=Test","-c","user.email=test@example.invalid","-c","commit.gpgsign=false","-c","core.hooksPath=",...args])
    gitAt(repo,["init","--quiet","--template="])
    expect(invoke([binary,"read",git!,home,repo])).toBe("")
    gitAt(repo,["commit","--quiet","--allow-empty","-m","Initial checkpoint"])
    for(let i=1;i<=13;i++) gitAt(repo,["commit","--quiet","--allow-empty","-m",`Checkpoint ${i}`])
    writeFileSync(join(repo,"untracked.txt"),"untouched")
    const before = gitAt(repo,["status","--porcelain"])
    const head = gitAt(repo,["rev-parse","HEAD"])
    const rows = invoke([binary,"read",git!,home,repo]).split(/\r?\n/)
    expect(rows.length).toBe(12)
    expect(rows[0]).toStartWith(head+"|")
    expect(rows[0]).toEndWith("|Checkpoint 13")
    expect(rows.at(-1)).toEndWith("|Checkpoint 2")
    expect(gitAt(repo,["status","--porcelain"])).toBe(before)
    expect(readFileSync(join(repo,"untracked.txt"),"utf8")).toBe("untouched")
    expect(gitAt(repo,["rev-parse","HEAD"])).toBe(head)
    gitAt(outside,["init","--quiet","--template="])
    const denied=(path:string)=>Bun.spawnSync([binary,"read",git!,home,path],{cwd:tmp,stdout:"pipe",stderr:"pipe",timeout:10000})
    const bad=denied(outside)
    expect(bad.exitCode).toBe(2)
    expect(bad.stderr.toString()).toContain("Outside")
    const link=join(home,"projects","external")
    mkdirSync(link)
    writeFileSync(join(link,".git"),"gitdir: "+join(outside,".git").replaceAll("\\","/")+"\n")
    const moved=denied(link)
    expect(moved.exitCode).toBe(2)
    expect(moved.stderr.toString()).toContain("Outside")

    const rejected = (path: string) => {
      const probe = denied(path)
      expect(probe.exitCode).toBe(2)
      expect(probe.stderr.toString()).toContain("Outside")
    }
    const linkDir = (target: string, dest: string) =>
      symlinkSync(target, dest, process.platform === "win32" ? "junction" : "dir")
    // A linked document root must not authorize its target merely because the
    // target is also under the application's home.
    const hidden = join(home, "private")
    mkdirSync(hidden)
    gitAt(hidden,["init","--quiet","--template="])
    gitAt(hidden,["commit","--quiet","--allow-empty","-m","Synthetic private commit"])
    mkdirSync(join(home,"desktop"))
    linkDir(hidden,join(home,"desktop","Documents"))
    rejected(join(home,"desktop","Documents"))

    gitAt(outside,["commit","--quiet","--allow-empty","-m","Synthetic outside object"])
    const outsideHead = gitAt(outside,["rev-parse","HEAD"])
    const objectStore=join(outside,".git","objects")
    const make = (name:string) => {
      const dir=join(home,"projects",name)
      mkdirSync(dir)
      gitAt(dir,["init","--quiet","--template="])
      return dir
    }
    const alternates=make("alternates")
    writeFileSync(join(alternates,".git","objects","info","alternates"),objectStore.replaceAll("\\","/")+"\n")
    gitAt(alternates,["update-ref","HEAD",outsideHead])
    rejected(alternates)

    const redirect=make("object-link")
    const destStore=join(redirect,".git","objects")
    // The target being removed is the known, empty directory created by this
    // test repository, never a project path supplied by the user.
    rmSync(destStore,{recursive:true})
    linkDir(objectStore,destStore)
    gitAt(redirect,["update-ref","HEAD",outsideHead])
    rejected(redirect)

    const nested=make("nested-objects")
    const prefix=outsideHead.slice(0,2)
    linkDir(join(objectStore,prefix),join(nested,".git","objects",prefix))
    gitAt(nested,["update-ref","HEAD",outsideHead])
    rejected(nested)

    const http=make("http-alternates")
    writeFileSync(join(http,".git","objects","info","http-alternates"),"https://fixture.invalid/objects\n")
    rejected(http)

    // Local config may contain an include which Git would otherwise resolve
    // before object access. All file paths in this fixture are disposable.
    const include=make("config-include")
    const includeFile=join(outside,"fixture-config")
    writeFileSync(includeFile,"[core]\n\tbare = false\n")
    gitAt(include,["config","--local","include.path",includeFile])
    rejected(include)

    // Preserve an ordinary legacy Documents project and a real linked
    // worktree whose gitdir/commondir remain in approved project roots.
    const legacyHome=join(tmp,"old-home")
    const legacy=join(legacyHome,"desktop","Documents","legacy")
    mkdirSync(legacy,{recursive:true})
    gitAt(legacy,["init","--quiet","--template="])
    gitAt(legacy,["commit","--quiet","--allow-empty","-m","Legacy checkpoint"])
    expect(invoke([binary,"read",git!,legacyHome,legacy])).toEndWith("|Legacy checkpoint")
    const worktree=join(home,"projects","linked-worktree")
    gitAt(repo,["worktree","add","--quiet","-b","fixture-worktree",worktree])
    expect(invoke([binary,"read",git!,home,worktree]).split(/\r?\n/)[0]).toEndWith("|Checkpoint 13")
  } finally { rmSync(tmp,{recursive:true,force:true,maxRetries:3}) }
}, 60_000)
