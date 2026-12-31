//! Selection-only state for a prepared project ZIP. No archive bytes, destination
//! URI or user file is kept here. A ticket is bound to the exact live local
//! target plus a process-wide weak lease; stale work cannot release a newer scan.
use std::path::{Component, Path};
use std::sync::{Arc, Mutex, Weak, atomic::{AtomicBool, Ordering}};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ZipTarget {
    base: String,
    home: String,
    folder: String,
}

impl ZipTarget {
    /// The caller must pass the active embedded connection, not a typed URL.
    pub fn from_embedded(base: &str, expected_base: &str, home: &str, folder: &str, embedded: bool) -> Option<Self> {
        if !embedded || base != expected_base
            || !base.strip_prefix("http://127.0.0.1:").and_then(|port| port.parse::<u16>().ok()).is_some_and(|port| port != 0)
        {
            return None;
        }
        let home_path = Path::new(home);
        let folder_path = Path::new(folder);
        if !home_path.is_absolute() || !folder_path.is_absolute()
            || home_path.components().any(|c| matches!(c, Component::CurDir | Component::ParentDir)) {
            return None;
        }
        let mut relative = folder_path.strip_prefix(home_path.join("projects")).ok()?.components();
        if !matches!((relative.next(), relative.next()), (Some(Component::Normal(_)), None)) {
            return None;
        }
        Some(Self { base: base.into(), home: home.into(), folder: folder.into() })
    }

    pub fn base(&self) -> &str { &self.base }
    pub fn home(&self) -> &str { &self.home }
    pub fn folder(&self) -> &str { &self.folder }
}

struct Lease {
    current: AtomicBool,
    busy: AtomicBool,
}
#[derive(Clone)]
pub struct ZipTicket {
    lease: Arc<Lease>,
    target: ZipTarget,
}
impl ZipTicket {
    pub fn target(&self) -> &ZipTarget { &self.target }
    pub fn is_current(&self) -> bool { self.lease.current.load(Ordering::Acquire) && self.in_flight() }
    pub fn current_for_context(&self, home: Option<&str>, base: Option<&str>) -> bool {
        self.is_current() && home == Some(self.target.home()) && base == Some(self.target.base())
    }
    pub fn finish(&self) {
        self.invalidate();
        self.lease.busy.store(false, Ordering::Release);
    }
    fn invalidate(&self) { self.lease.current.store(false, Ordering::Release); }
    fn in_flight(&self) -> bool { self.lease.busy.load(Ordering::Acquire) }
    fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.lease, &other.lease) && self.target == other.target
    }
}

// One preparation/handoff/Activity at a time even across picker recreation.
// A canceled worker retains its ticket only until it returns, then releases it.
static ACTIVE: Mutex<Weak<Lease>> = Mutex::new(Weak::new());

#[derive(Default)]
pub struct ZipExportState {
    pending: Option<ZipTicket>,
    published: Option<ZipTicket>,
    error: Option<&'static str>,
}

impl ZipExportState {
    pub fn busy(&self) -> bool { self.pending.is_some() || self.published.as_ref().is_some_and(ZipTicket::in_flight) }
    pub fn error(&self) -> Option<&'static str> { self.error }
    pub fn set_error(&mut self, error: &'static str) { self.error = Some(error); }

    pub fn begin(&mut self, target: ZipTarget) -> Option<ZipTicket> {
        if self.busy() { return None; }
        self.published = None;
        let mut active = ACTIVE.lock().ok()?;
        if active.upgrade().is_some_and(|lease| lease.busy.load(Ordering::Acquire)) { return None; }
        let lease = Arc::new(Lease { current: AtomicBool::new(true), busy: AtomicBool::new(true) });
        *active = Arc::downgrade(&lease);
        let ticket = ZipTicket { lease, target };
        self.pending = Some(ticket.clone());
        self.error = None;
        Some(ticket)
    }

    pub fn invalidate(&mut self) {
        if let Some(ticket) = self.pending.take() { ticket.invalidate(); }
        if let Some(ticket) = self.published.take() { ticket.invalidate(); }
        self.error = None;
    }

    pub fn invalidate_if_target(&mut self, current: Option<&ZipTarget>) -> bool {
        if self.pending.as_ref().or(self.published.as_ref())
            .is_some_and(|ticket| current != Some(ticket.target()))
        { self.invalidate(); true } else { false }
    }

    /// Consume the exact finished preview on the tracked app thread. The
    /// external Activity only invalidates the atomic lease; this state change
    /// is what makes a retained picker render its enabled Prepare button again.
    pub fn can_settle_preview(&self, ticket: &ZipTicket) -> bool {
        self.published.as_ref().is_some_and(|p| p.same(ticket) && !p.in_flight())
    }

    pub fn settle_preview(&mut self, ticket: &ZipTicket) -> bool {
        if self.can_settle_preview(ticket) {
            self.published = None;
            true
        } else { false }
    }

    /// Fallback for an already released lease if a wake was missed while the
    /// window was suspended. Never clear a running or newly published preview.
    /// Read-only gate: a tracked mutable Slot borrow itself increments the
    /// version, so unchanged polls must not enter the mutable path.
    pub fn needs_reconcile(&self, current: Option<&ZipTarget>) -> bool {
        self.published.as_ref().is_some_and(|p| !p.in_flight()) ||
            self.pending.as_ref().or(self.published.as_ref())
                .is_some_and(|ticket| current != Some(ticket.target()))
    }

    pub fn reconcile_released(&mut self) -> bool {
        if self.published.as_ref().is_some_and(|p| !p.in_flight()) {
            self.published = None;
            true
        } else { false }
    }

    /// The live target must still match. An old callback cannot clear the current
    /// preparation, publish a preview or trigger a destination picker.
    pub fn has_pending_ticket(&self, ticket: &ZipTicket) -> bool {
        self.pending.as_ref().is_some_and(|pending| pending.same(ticket))
    }

    pub fn complete(&mut self, ticket: &ZipTicket, current: Option<&ZipTarget>, error: Option<&'static str>) -> bool {
        if !self.has_pending_ticket(ticket) { return false; }
        self.pending = None;
        if current != Some(ticket.target()) || !ticket.is_current() {
            ticket.finish();
            self.error = None;
            return false;
        }
        self.error = error;
        if error.is_some() { ticket.finish(); } else { self.published = Some(ticket.clone()); }
        true
    }
}

impl Drop for ZipExportState {
    fn drop(&mut self) { self.invalidate(); }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_embedded_direct_child_and_ticket_lease() {
        let home = std::env::current_dir().unwrap().join("home");
        let p = home.join("projects").join("local");
        let make = |base: &str, expected: &str, dir: &Path, embedded| ZipTarget::from_embedded(
            base, expected, home.to_str().unwrap(), dir.to_str().unwrap(), embedded);
        let base = "http://127.0.0.1:8123";
        let target = make(base, base, &p, true).unwrap();
        assert_eq!(target.folder(), p.to_str().unwrap());
        for dir in [home.clone(), home.join("projects"), p.join("child"), home.join("projects/../profile"), home.join("other")] {
            assert!(make(base, base, &dir, true).is_none());
        }
        assert!(make(base, base, &p, false).is_none());
        assert!(make(base, "http://127.0.0.1:8124", &p, true).is_none());
        assert!(make("http://192.168.1.1:8123", "http://192.168.1.1:8123", &p, true).is_none());

        let mut state = ZipExportState::default();
        let ticket = state.begin(target.clone()).unwrap();
        assert!(state.busy());
        let mut reopened = ZipExportState::default();
        assert!(reopened.begin(target.clone()).is_none());
        state.invalidate();
        assert!(!state.complete(&ticket, Some(&target), None));
        // Closing the old picker does not permit a second worker to start.
        assert!(reopened.begin(target.clone()).is_none());
        drop(ticket);
        let latest = reopened.begin(target.clone()).unwrap();
        let other = make(base, base, &home.join("projects/other"), true).unwrap();
        assert!(!reopened.complete(&latest, Some(&other), None));
        drop(latest);
        let live = state.begin(target.clone()).unwrap();
        assert!(state.complete(&live, Some(&target), Some("failed")));
        assert_eq!(state.error(), Some("failed"));
        assert!(!state.complete(&live, Some(&target), None));
        assert!(!live.is_current());
        let published = reopened.begin(target.clone()).unwrap();
        assert!(reopened.complete(&published, Some(&target), None));
        assert!(published.is_current());
        assert!(published.current_for_context(Some(target.home()), Some(base)));
        assert!(!published.current_for_context(Some(target.home()), Some("http://127.0.0.1:8124")));
        assert!(!published.current_for_context(Some("other-home"), Some(base)));
        assert!(!published.current_for_context(None, Some(base)));
        assert!(published.is_current()); // context can be lost even while Rune is suspended
        assert!(state.begin(target.clone()).is_none());
        // A switch or close fences even the accepted/claimed immutable packet.
        reopened.invalidate_if_target(Some(&other));
        assert!(!published.is_current());
        assert!(state.begin(target.clone()).is_none());
        published.finish();
        let latest = state.begin(target.clone()).unwrap();
        assert!(state.complete(&latest, Some(&target), None));
        drop(state);
        assert!(!latest.is_current());
        latest.finish();
        assert!(reopened.begin(target).is_some());
    }
}
