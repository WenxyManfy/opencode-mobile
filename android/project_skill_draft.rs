// Pure state machine for the optional, explicit Android preview-to-draft handoff.
// Neither the payload nor context implements Debug. Nothing here opens a file,
// executes instructions, installs a skill, or talks to a model.
use std::time::{Duration, Instant};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, PartialEq, Eq)]
pub struct Scope {
    pub key: String, pub base: String, pub home: String, pub dir: String,
    pub project: String, pub origin: String, pub device: u64, pub inode: u64,
}
impl Scope {
    pub fn same_project(&self, other: &Self) -> bool {
        self.key == other.key && self.base == other.base && self.home == other.home
            && self.dir == other.dir && self.project == other.project
            && self.device == other.device && self.inode == other.inode
    }
}
struct Snapshot {
    generation: u64, scope: Scope, name: String, text: String,
    confirmation: Option<(u64, Instant)>,
}
#[derive(Default)]
pub(super) struct Gate {
    requested: Option<(u64, Scope)>, shown: Option<Snapshot>,
}
impl Gate {
    pub(super) fn begin(&mut self, generation: u64, scope: Option<Scope>) {
        self.shown = None;
        self.requested = scope.map(|scope| (generation, scope));
    }
    pub(super) fn display(&mut self, generation: u64, scope: Option<&Scope>, name: &str, body: &str) {
        if self.requested.as_ref().map(|(g, _)| *g) != Some(generation) { return; }
        let Some((_, original)) = self.requested.take() else { return };
        if scope != Some(&original) || body.trim().is_empty() || body.len() > 16 * 1024
            || name.is_empty() || name.len() > 64 || !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_')) { return; }
        self.shown = Some(Snapshot { generation, scope: original, name: name.into(), text: body.into(), confirmation: None });
    }
    pub(super) fn action(&self) -> Option<(u64, Option<u64>)> {
        self.shown.as_ref().map(|s| (s.generation, s.confirmation.map(|(ticket, _)| ticket)))
    }
    pub(super) fn arm(&mut self, generation: u64, scope: Option<&Scope>, now: Instant) {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let Some(s) = &mut self.shown else { return };
        if s.generation != generation || s.confirmation.is_some() { return; }
        if scope != Some(&s.scope) { self.shown = None; return; }
        if let Ok(ticket) = NEXT.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1)) {
            s.confirmation = now.checked_add(Duration::from_secs(120)).map(|deadline| (ticket, deadline));
        }
    }
    pub(super) fn take(&mut self, ticket: u64, scope: Option<&Scope>, now: Instant) -> Option<(Scope, String)> {
        let (actual, deadline) = self.shown.as_ref()?.confirmation?;
        if ticket != actual { return None; }
        let s = self.shown.take()?;
        if now >= deadline || scope != Some(&s.scope) { return None; }
        Some((s.scope, format!("[Local skill text: .opencode/skills/{}/SKILL.md]\n\n{}", s.name, s.text)))
    }
}
