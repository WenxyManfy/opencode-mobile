import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { projectSkillPreview } from "../scripts/project-skill-preview"
import { run, scratch } from "../scripts/tools"
import versions from "../versions.json"

const desktop = "upstream/opencode/packages/desktop"
const app = "apps/desktop/src/dialogs/settings/mod.rs"
const host = "features/settings/src/host.rs"
const page = "features/settings/src/pages/project_extensions.rs"
function generate(changeInput = (_: string, value: string) => value) {
  const files = new Map<string, string>()
  projectSkillPreview((file, adapt) => files.set(file, adapt(changeInput(file, readFileSync(join(desktop, file), "utf8")))))
  return files
}
const files = generate()
function ordered(src: string, ...needles: string[]) {
  let pos = -1
  for (const needle of needles) {
    const next = src.indexOf(needle, pos + 1)
    expect(next, needle).toBeGreaterThan(pos)
    pos = next
  }
}
function section(src: string, start: string, end: string) {
  const i = src.indexOf(start), j = src.indexOf(end, i + start.length)
  if (i < 0 || j < 0) throw Error("Pinned adapter anchor changed: " + start)
  return src.slice(i, j)
}
test("skill draft: one exact Android settings boundary; pin drift fails closed", () => {
  expect([...generate((_, src) => src.replace(/\r?\n/g, "\r\n"))]).toEqual([...files])
  for (const [file, needle] of [[host, "fn settings(&self) -> &Settings;"], [app, "impl SettingsHost for App {"],
    [app, "fn set_settings_open(&mut self, open: bool);"]]) {
    expect(() => generate((f, src) => f === file ? src.replace(needle, "/* pin drift */") : src)).toThrow("adapter")
  }
  const screen = files.get(page)!
  const start = section(screen, "fn local_skill_request(", "pub(crate) fn apply_local_skill_preview(")
  ordered(start, "Request::Read(_)", "s.android_project_skill_scope(dir)", "names.contains(name)", "state.draft_gate.begin", "s.spawn_job(")
  const reply = section(screen, "pub(crate) fn apply_local_skill_preview(", "fn android_skill_panel")
  ordered(reply, "local_skill_target(s, dir)", "s.android_project_skill_scope(dir)", "state.pending != Some(generation)", "draft_gate.display")
  expect(screen).toContain("s.settings_pages_mut().project.extensions.android_skill_preview = AndroidSkillState::default();")
  const panel = section(screen, "fn android_skill_panel", "Some(Err(error)) =>")
  ordered(panel, "text(body.clone())", "state.draft_gate.action()", "if let Some(ticket)", "secrets or untrusted instructions",
    "project-local-skill-confirm-draft", "draft_scope_for_page", ".take(ticket", "s.android_project_skill_draft")
  ordered(panel, "project-local-skill-prepare-draft", "draft_scope_for_page", ".arm(generation")
  const appSource = files.get(app)!
  const scope = section(appSource, "fn skill_draft_scope(", "impl SettingsHost for App {")
  for (const rule of ["AppEnv::persists", ".hydrated()", "!s.live()", "window.id.is_empty()", "runtime::active",
    "is_sidecar()", "live_server_for_key(s, key)", "android_embedded()", "handle.base != base", "127.0.0.1:",
    'var("HOME")', 'join("projects")', "path.canonicalize()", "path.symlink_metadata()", "!meta.is_dir()",
    "p.id.is_empty() || p.directory != dir", "meta.dev()", "meta.ino()", "server == key"]) expect(scope).toContain(rule)
  const owner = section(appSource, "fn skill_draft_owner(", "#[cfg(target_os = \"android\")]")
  ordered(owner, "RestoreHost::restore(s)", "restore.hydrated()", "fixture_run.stage.is_some()", "match &*s.route",
    "t.is_draft()", "t.server == local", "Session { server, id } if server == local", "_ => return false",
    "restore.shown.as_deref()", "restore.shown_server() == Some(local)")
  expect(scope).toContain("!skill_draft_owner(s, key)")
  const apply = section(appSource, "fn android_project_skill_draft(&mut self", "    crate::kernel::impl_app_field_methods!")
  ordered(apply, "self.android_project_skill_scope", "draft_id()", "skill_draft_owner(self, &local)", "self.tab(&id).is_some()", "self.tabs.push",
    "self.select_tab", "skill_draft_owner(self, &local)", ".same_project(scope)", "self.draft_creates()", "self.draft_has_content", "self.composer.text.is_empty()",
    "*self.composer = rune::TextEdit::new(body)", "self.save_tabs()")
  expect(apply + panel).not.toMatch(/\b(?:submit|send_prompt|prompt_async|execute|upload|switch_server|new_draft_tab|apply_default_destination|clipboard|register_skill)\s*\(/)
  expect(appSource).toContain("if !open { pages::project_extensions::forget_android_skill_draft(self); }")
  const actions = readFileSync(join(desktop, "apps/desktop/src/shell/tabs/actions.rs"), "utf8")
  const select = section(actions, "    fn select_tab_mode_with_focus", "pub(crate) fn promote_draft")
  ordered(select, "switch(self, &tab.server)", "self.close_settings()", "Route::Draft(tab.id.clone())", "self.show_draft()")
  expect(select).not.toContain("self.apply_default_destination()")
})

const fixtures = String.raw`
use std::time::{Instant, Duration};
use policy::{Gate, Scope};
fn target() -> Scope {
    Scope { key:"sidecar".into(), base:"local".into(),home:"/home".into(),dir:"/home/projects/test".into(),project:"p".into(),origin:"draft:old".into(),device:1,inode:2 }
}
fn ready(scope:&Scope, text:&str) -> Gate {
    let mut g=Gate::default();
    g.begin(31,Some(scope.clone())); g.display(31,Some(scope),"demo",text); g
}
#[test]
fn exact_one_shot_snapshot() {
    let s=target(); let mut g=ready(&s,"  na\u{ef}ve \u{2014} \u{43f}\u{440}\u{438}\u{43c}\u{435}\u{440} \u{1f4ac}\r\nend  ");
    let now=Instant::now(); assert!(g.take(0,Some(&s),now).is_none());
    g.arm(29,Some(&s),now); assert!(g.action()==Some((31,None)));
    g.arm(31,Some(&s),now); let k=g.action().unwrap().1.unwrap();
    g.arm(31,Some(&s),now); assert_eq!(g.action().unwrap().1,Some(k));
    assert!(g.take(k+1,Some(&s),now).is_none());
    let (here,body)=g.take(k,Some(&s),now).unwrap();
    assert!(here==s); assert_eq!(body,"[Local skill text: .opencode/skills/demo/SKILL.md]\n\n  na\u{ef}ve \u{2014} \u{43f}\u{440}\u{438}\u{43c}\u{435}\u{440} \u{1f4ac}\r\nend  ");
    assert!(g.take(k,Some(&s),now).is_none());
}
#[test]
fn changed_missing_or_expired_scope() {
    let s=target();let now=Instant::now();
    for field in 0..9 {
        let mut other=s.clone();
        match field {0=>other.key.push('x'),1=>other.base.push('x'),2=>other.home.push('x'),3=>other.dir.push('x'),
            4=>other.project.push('x'),5=>other.origin.push('x'),6=>other.device+=1,7=>other.inode+=1,_=>{}}
        let mismatch=if field==8{None}else{Some(&other)};
        let mut g=Gate::default();g.begin(1,Some(s.clone()));g.display(1,mismatch,"demo","old");assert!(g.action().is_none());
        let mut g=ready(&s,"old");g.arm(31,mismatch,now);assert!(g.action().is_none());
        let mut g=ready(&s,"old");g.arm(31,Some(&s),now);let k=g.action().unwrap().1.unwrap();
        assert!(g.take(k,mismatch,now).is_none());assert!(g.take(k,Some(&s),now).is_none());
    }
    let mut g=ready(&s,"old");g.arm(31,Some(&s),now);let k=g.action().unwrap().1.unwrap();
    assert!(g.take(k,Some(&s),now+Duration::from_secs(120)).is_none());
}
#[test]
fn reload_cancel_stale_callbacks_and_bounds() {
    let s=target();let now=Instant::now();
    let mut g=ready(&s,"old");g.arm(31,Some(&s),now);let old=g.action().unwrap().1.unwrap();
    g.begin(32,Some(s.clone()));g.display(31,Some(&s),"demo","wrong");assert!(g.action().is_none());
    g.display(32,Some(&s),"demo","new");g.arm(31,Some(&s),now);assert_eq!(g.action(),Some((32,None)));
    g.arm(32,Some(&s),now);let new=g.action().unwrap().1.unwrap();assert_ne!(old,new);
    assert!(g.take(old,Some(&s),now).is_none());assert!(g.take(new,Some(&s),now).unwrap().1.ends_with("new"));
    let mut reset=Gate::default();assert!(reset.take(old,Some(&s),now).is_none());
    for (name,body,ok) in [("demo"," ".into(),false),("../private","file".into(),false),
        ("demo","a".repeat(16384),true),("demo","\u{44f}".repeat(8193),false)]{
        g.begin(1,Some(s.clone()));g.display(1,Some(&s),name,&body);assert_eq!(g.action().is_some(),ok);
    }
}
mod pages {pub mod project_extensions {pub mod android_skill_draft {pub use crate::policy::Scope;}}}
mod rune {#[derive(Default)] pub struct TextEdit {pub text:String,pub focused:bool} impl TextEdit {pub fn new(text:String)->Self{Self{text,focused:true}}}}
struct Tx;impl Tx{fn instant(&mut self){} fn settle(&mut self){}}
type ServerKey=String;
enum Route{Draft(String),Session{server:ServerKey,id:String},Home,Automations}
mod servers {pub mod runtime {pub fn active(a:&crate::App)->&String{&a.scope.key}}}
mod shell {pub mod tabs {
pub fn draft_id()->String{"fresh".into()}
pub struct Tab {pub id:String,pub directory:String,pub server:String} impl Tab{
pub fn draft(id:String,directory:String)->Self{Self{id,directory,server:String::new()}}
pub fn on(mut self,s:String)->Self{self.server=s;self}
pub fn is_draft(&self)->bool{true}}
}}
#[derive(Default)] struct Restore{shown:Option<String>,shown_server:Option<String>,hydrated:bool}
impl Restore{fn shown_server(&self)->Option<&ServerKey>{self.shown_server.as_ref()} fn hydrated(&self)->bool{self.hydrated}}
mod opencode_feature_restore {pub trait RestoreHost{fn restore(&self)->&crate::Restore;} impl RestoreHost for crate::App{fn restore(&self)->&crate::Restore{&self.restore}}}
#[derive(Default,Debug,PartialEq,Eq)]
struct Attachments{files:Vec<String>,paths:Vec<String>,contexts:Vec<String>,quote:bool}
#[derive(Default)] struct FixtureRun{stage:Option<()>}
struct App{scope:Scope,open:bool,tabs:Vec<shell::tabs::Tab>,route:Box<Route>, composer:Box<rune::TextEdit>,
    restore:Restore,fixture_run:FixtureRun,attachments:Attachments,parked:String,parked_attachments:Attachments,mode:u8,saved:bool}
__OWNER__
fn skill_draft_scope(s:&App,_:&str)->Option<Scope>{if s.mode==7{None}else{Some(s.scope.clone())}}
// Execute the exact pinned no-shown branch before modelling the normal parking path.
fn synthetic_show_draft(host:&mut App,key:Option<String>,next_server:Option<ServerKey>)->bool{
__PINNED_NO_SHOWN__
    host.parked=std::mem::take(&mut host.composer.text);
    host.parked_attachments=std::mem::take(&mut host.attachments);
    host.restore.shown=key;host.restore.shown_server=next_server;true
}
impl App{
fn new()->Self{Self{scope:target(),open:true,tabs:vec![shell::tabs::Tab::draft("old".into(),"previous".into()).on("sidecar".into())],
    route:Box::new(Route::Draft("old".into())),composer:Box::new(rune::TextEdit::new("not yet sent".into())),
    restore:Restore{shown:Some("old".into()),shown_server:Some("sidecar".into()),hydrated:true},fixture_run:FixtureRun::default(),
    attachments:Attachments::default(),parked:String::new(),parked_attachments:Attachments::default(),mode:0,saved:false}}
fn restore(&self)->&Restore{&self.restore}
fn restore_mut(&mut self)->&mut Restore{&mut self.restore}
fn composer(&self)->&rune::TextEdit{&self.composer}
fn attach_files(&self)->&[String]{&self.attachments.files}
fn attach_paths(&self)->&[String]{&self.attachments.paths}
fn quote_any(&self)->bool{self.attachments.quote}
fn settings_open(&self)->bool{self.open}
fn android_project_skill_scope(&self,dir:&str)->Option<Scope>{skill_draft_scope(self,dir)}
fn tab(&self,id:&str)->Option<&shell::tabs::Tab>{self.tabs.iter().find(|t|t.id==id)}
fn draft_has_content(&self,_:&str)->bool{self.mode==4 && !self.open}
fn select_tab(&mut self,id:&str,_:&mut Tx){
    self.open=false;
    self.route=Box::new(Route::Draft(if self.mode==5{"other".into()}else{id.into()}));
    self.scope.origin=format!("draft:{id}");
    let server=self.scope.key.clone();
    synthetic_show_draft(self,Some(id.into()),Some(server));
    if self.mode==1{self.scope.key="remote".into();}
    if self.mode==2{self.scope.inode+=1;}
    if self.mode==3{self.composer.text="preexisting".into();}
    if self.mode==9{self.restore.shown=Some("old".into());}
    if self.mode==10{self.restore.shown_server=Some("remote".into());}
    if self.mode==11{self.restore.shown=None;}
}
fn draft_dir(&self)->&str{if self.mode==8{"other"}else{&self.scope.dir}}
fn draft_creates(&self)->bool{self.mode==6}
fn save_tabs(&mut self){self.saved=true;}
__METHOD__
}
#[test]
fn fresh_draft_identity_and_existing_composer_preserved(){
    let original=target();let mut app=App::new();assert!(app.android_project_skill_draft(&original,"exact".into(),&mut Tx));
    assert_eq!(app.parked,"not yet sent");assert_eq!(app.tabs.len(),2);assert_eq!(app.composer.text,"exact");assert!(!app.composer.focused&&app.saved);
    assert!(!app.android_project_skill_draft(&original,"repeat".into(),&mut Tx));assert_eq!(app.tabs.len(),2);
    for mode in 1..=11 {let mut app=App::new();app.mode=mode;assert!(!app.android_project_skill_draft(&original,"private".into(),&mut Tx));
      assert_ne!(app.composer.text,"private");assert!(!app.saved);if mode==7{assert_eq!(app.composer.text,"not yet sent");}
        else {assert_eq!(app.parked,"not yet sent");} if mode==3{assert_eq!(app.composer.text,"preexisting");}}
    let mut app=App::new();let wrong={let mut o=original.clone();o.origin="other".into();o};
    assert!(!app.android_project_skill_draft(&wrong,"private".into(),&mut Tx));assert_eq!(app.tabs.len(),1);
    app.tabs.push(shell::tabs::Tab::draft("fresh".into(),"existing".into()));
    assert!(!app.android_project_skill_draft(&original,"private".into(),&mut Tx));assert_eq!(app.composer.text,"not yet sent");
}
fn full_attachments()->Attachments{Attachments{files:vec!["private-file".into()],paths:vec!["private-path".into()],contexts:vec!["private-context".into()],quote:true}}
#[test]
fn pinned_no_shown_relabels_without_parking_and_guard_prevents_it(){
    // Prove the real extracted fallback would relabel unsent private content.
    for field in 0..4 {
        let mut a=App::new();a.restore.shown=None;a.restore.shown_server=None;
        a.composer.text.clear();
        match field{0=>a.composer.text="private-text".into(),1=>a.attachments.files.push("private-file".into()),
            2=>a.attachments.paths.push("private-path".into()),_=>a.attachments.quote=true}
        assert!(!synthetic_show_draft(&mut a,Some("fresh".into()),Some("sidecar".into())));
        assert_eq!(a.restore.shown.as_deref(),Some("fresh"));
        assert!(a.parked.is_empty());assert_eq!(a.parked_attachments,Attachments::default());
        assert!(!a.composer.text.is_empty() || !a.attachments.files.is_empty() || !a.attachments.paths.is_empty() || a.attachments.quote);
    }
    let old=target();
    for state in 0..11 {
        let mut a=App::new();a.attachments=full_attachments();
        match state{0=>a.restore.shown=None,1=>a.restore.shown=Some("other".into()),2=>a.restore.shown_server=None,
            3=>a.restore.shown_server=Some("remote".into()),4=>a.route=Box::new(Route::Home),
            5=>a.route=Box::new(Route::Automations),6=>a.route=Box::new(Route::Session{server:"remote".into(),id:"old".into()}),
            7=>a.tabs.clear(),8=>a.restore.hydrated=false,9=>a.fixture_run.stage=Some(()),_=>a.tabs[0].server="remote".into()}
        let count=a.tabs.len();
        let owner=a.restore.shown.clone();let owner_server=a.restore.shown_server.clone();
        assert!(!a.android_project_skill_draft(&old,"new text".into(),&mut Tx),"state {state}");
        assert_eq!(a.tabs.len(),count);assert!(a.open);assert!(!a.saved);
        assert_eq!(a.restore.shown,owner);assert_eq!(a.restore.shown_server,owner_server);
        assert_eq!(a.composer.text,"not yet sent");assert_eq!(a.attachments,full_attachments());
        assert!(a.parked.is_empty());assert_eq!(a.parked_attachments,Attachments::default());
    }
    // Even an empty-looking unowned composer is refused before tab creation.
    let mut a=App::new();a.composer.text.clear();a.restore.shown=None;
    assert!(!a.android_project_skill_draft(&old,"new text".into(),&mut Tx));assert_eq!(a.tabs.len(),1);
    // Valid old session/draft ownership preserves full attachment and quote state.
    for session in [false,true] {
        let mut a=App::new();a.attachments=full_attachments();
        if session{a.route=Box::new(Route::Session{server:"sidecar".into(),id:"old".into()});a.scope.origin="session:old".into();}
        let scope=a.scope.clone();
        assert!(a.android_project_skill_draft(&scope,"new text".into(),&mut Tx));
        assert_eq!(a.parked,"not yet sent");assert_eq!(a.parked_attachments,full_attachments());
        assert_eq!(a.attachments,Attachments::default());
        assert_eq!(a.restore.shown.as_deref(),Some("fresh"));assert_eq!(a.restore.shown_server.as_deref(),Some("sidecar"));
    }
}

`

test("skill draft: compile actual confirmation policy and selected host writer against synthetic navigation", () => {
  const dir = mkdtempSync(join(scratch, "ocm-skill-draft-"))
  try {
    const adapter = section(files.get(app)!, "fn android_project_skill_draft(&mut self", "    crate::kernel::impl_app_field_methods!")
    const owner = section(files.get(app)!, "fn skill_draft_owner(", '#[cfg(target_os = "android")]')
    const restore = readFileSync(join(desktop, "features/restore/src/lib.rs"), "utf8")
    const noShown = section(restore, "    if host.restore().shown.is_none()", "    let old_shown = host.restore().shown.clone();")
    const src = "mod policy {\n" + readFileSync("android/project_skill_draft.rs", "utf8") + "\n}\n" + fixtures.replace("__OWNER__", () => owner).replace("__PINNED_NO_SHOWN__", () => noShown).replace("__METHOD__", () => adapter)
    const file = join(dir, "test.rs"), bin = join(dir, process.platform === "win32" ? "test.exe" : "test")
    writeFileSync(file, src)
    run(["rustc", "+" + versions.rust, "--edition=2024", "--test", file, "-o", bin])
    expect(run([bin])).toContain("5 passed; 0 failed")
  } finally { rmSync(dir, {recursive:true, force:true, maxRetries:3}) }
})
