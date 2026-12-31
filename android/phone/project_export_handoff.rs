//! Single-use in-memory archive/manifest handoff. No filesystem, URI, network,
//! logging or persistent grants. The lease is kept until the preview Activity
//! closes, even after it takes the packet. Unclaimed launch expires on the
//! next claim/reap, with only one bounded packet retained (no background timer).
use std::time::{Duration, Instant};

pub(crate) const MAX_ARCHIVE: usize = 32 * 1024 * 1024;
pub(crate) const MAX_MANIFEST: usize = 8 * 1024 * 1024;
const CLAIM_TTL: Duration = Duration::from_secs(60);

pub(crate) fn valid_token(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) struct Packet {
    manifest: Vec<u8>,
    archive: Vec<u8>,
}
impl Packet {
    pub(crate) fn new(manifest: Vec<u8>, archive: Vec<u8>) -> Option<Self> {
        if manifest.is_empty() || manifest.len() > MAX_MANIFEST
            || std::str::from_utf8(&manifest).is_err()
            || archive.is_empty() || archive.len() > MAX_ARCHIVE {
            return None;
        }
        Some(Self { manifest, archive })
    }
    pub(crate) fn header(&self) -> [u8; 4] { (self.manifest.len() as u32).to_le_bytes() }
    pub(crate) fn manifest(&self) -> &[u8] { &self.manifest }
    pub(crate) fn archive(&self) -> &[u8] { &self.archive }
    pub(crate) fn len(&self) -> usize { 4 + self.manifest.len() + self.archive.len() }
}

pub(crate) trait HandoffLease {
    fn current(&self) -> bool;
    fn finish(&self);
}

struct Pending<T> {
    token: String,
    until: Instant,
    packet: Option<Packet>,
    lease: T,
}

pub(crate) struct Handoff<T> {
    pending: Option<Pending<T>>,
    retired: Vec<T>,
}
impl<T: HandoffLease> Handoff<T> {
    pub(crate) const fn new() -> Self { Self { pending: None, retired: Vec::new() } }

    // Only the atomic lease is finished while the registry is locked. The app
    // drains these exact retired leases after every mutating operation and
    // delivers tracked picker updates outside the lock, exactly once.
    fn retire(&mut self, lease: T) {
        lease.finish();
        self.retired.push(lease);
    }

    pub(crate) fn drain_retired(&mut self) -> Vec<T> {
        std::mem::take(&mut self.retired)
    }

    pub(crate) fn reap(&mut self, now: Instant) {
        if self.pending.as_ref().is_some_and(|p| p.packet.is_some() && (now >= p.until || !p.lease.current())) {
            if let Some(p) = self.pending.take() { self.retire(p.lease); }
        }
    }

    pub(crate) fn publish(&mut self, token: String, packet: Packet, lease: T, now: Instant) -> bool {
        self.reap(now);
        if !valid_token(&token) || !lease.current() || self.pending.is_some() { self.retire(lease); return false; }
        self.pending = Some(Pending { token, until: now + CLAIM_TTL, packet: Some(packet), lease });
        true
    }

    pub(crate) fn take(&mut self, token: &str, now: Instant) -> Option<Packet> {
        self.reap(now);
        if !valid_token(token) { return None; }
        let pending = self.pending.as_mut().filter(|p| p.token == token && p.lease.current())?;
        pending.packet.take()
    }

    pub(crate) fn can_save(&self, token: &str) -> bool {
        valid_token(token) && self.pending.as_ref().is_some_and(|p|
            p.token == token && p.packet.is_none() && p.lease.current())
    }

    pub(crate) fn release(&mut self, token: &str) -> bool {
        if !valid_token(token) || !self.pending.as_ref().is_some_and(|p| p.token == token) { return false; }
        if let Some(p) = self.pending.take() { self.retire(p.lease); }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
    impl HandoffLease for Arc<AtomicBool> {
        fn current(&self) -> bool { self.load(Ordering::Acquire) }
        fn finish(&self) { self.store(false, Ordering::Release); }
    }
    #[test]
    fn one_shot_exact_token_expiry_and_lease() {
        let mut handoff = Handoff::new();
        let now = Instant::now();
        let token = "a".repeat(32);
        let wrong = "b".repeat(32);
        let packet = || Packet::new(b"{}".to_vec(), b"PK fixture".to_vec()).unwrap();
        let lease = Arc::new(AtomicBool::new(true));
        let weak = Arc::downgrade(&lease);
        assert!(handoff.publish(token.clone(), packet(), lease, now));
        assert!(handoff.take(&wrong, now).is_none());
        assert!(!handoff.release(&wrong));
        let p = handoff.take(&token, now).unwrap();
        assert_eq!(p.header(), [2,0,0,0]);
        assert_eq!(p.manifest(), b"{}");
        assert_eq!(p.archive(), b"PK fixture");
        assert_eq!(p.len(), 16);
        assert!(handoff.take(&token, now).is_none());
        assert!(handoff.can_save(&token));
        assert!(!handoff.can_save(&wrong));
        assert!(weak.upgrade().is_some());
        // A claimed packet retains the lease until Activity termination.
        handoff.reap(now + CLAIM_TTL);
        assert!(weak.upgrade().is_some());
        assert!(handoff.can_save(&token));
        assert!(handoff.drain_retired().is_empty());
        assert!(!handoff.publish(wrong.clone(), packet(), Arc::new(AtomicBool::new(true)), now));
        let rejected = handoff.drain_retired();
        assert_eq!(rejected.len(), 1);
        assert!(!rejected[0].load(Ordering::Acquire));
        drop(rejected);
        weak.upgrade().unwrap().store(false, Ordering::Release);
        assert!(!handoff.can_save(&token));
        assert!(handoff.release(&token));
        let released = handoff.drain_retired();
        assert_eq!(released.len(), 1);
        assert!(!released[0].load(Ordering::Acquire));
        assert!(!handoff.release(&token));
        assert!(handoff.drain_retired().is_empty());
        drop(released);
        assert!(weak.upgrade().is_none());

        let lease = Arc::new(AtomicBool::new(true));
        let weak = Arc::downgrade(&lease);
        assert!(handoff.publish(wrong.clone(), packet(), lease, now));
        // Existing picker poll reaps unclaimed launch at the threshold; a
        // pre-deadline poll does not retire it or schedule another poll.
        handoff.reap(now + Duration::from_secs(59));
        assert!(handoff.drain_retired().is_empty());
        handoff.reap(now + CLAIM_TTL);
        assert!(handoff.take(&wrong, now + CLAIM_TTL).is_none());
        let expired = handoff.drain_retired();
        assert_eq!(expired.len(), 1);
        assert!(!expired[0].load(Ordering::Acquire));
        drop(expired);
        assert!(weak.upgrade().is_none());
        assert!(Packet::new(vec![], vec![1]).is_none());
        assert!(Packet::new(vec![0xff], vec![1]).is_none());
        assert!(Packet::new(vec![b'{'], vec![0; MAX_ARCHIVE + 1]).is_none());
        assert!(Packet::new(vec![b'a'; MAX_MANIFEST + 1], vec![1]).is_none());
    }
}
