//! The shell's handle table. Stream registration, tap changes and removal publish all
//! their indexes together under Inner::handles. Nothing here waits for a reader:
//! a reader can call the app with the tap locked, and the app can ACK immediately.

use std::collections::HashMap;
use std::sync::{Arc, Weak};

use crate::istream::{Halves, InputLine};
use crate::screen_tap::ScreenTap;
use crate::{Handle, Inner};

#[derive(Default)]
pub(crate) struct Handles {
    entries: HashMap<u64, Handle>,
    streams: HashMap<u64, Stream>,
    by_conn: HashMap<u64, Vec<u64>>,
    calls: HashMap<u64, Owners>,
    #[cfg(test)]
    scans: std::cell::Cell<usize>,
}

struct Stream {
    // Dense per-connection IDs. Removing by slot leaves no holes to scan after a peak.
    slot: usize,
    call: Option<u64>,
    input: Option<Arc<InputLine>>,
    // On A -> B -> A a writer may still have A's keys queued. Join it
    // without keeping an unbound queue alive, even across several retaps.
    draining: Weak<InputLine>,
}

#[derive(Default)]
struct Owners {
    count: usize,
    // XOR each ID in and out. Only read as an ID at count == 1, including
    // immediately after a duplicate goes away, regardless of removal order.
    xor: u64,
}

impl Handles {
    pub(crate) fn get(&self, id: &u64) -> Option<&Handle> {
        self.entries.get(id)
    }

    pub(crate) fn values(&self) -> impl Iterator<Item = &Handle> {
        self.entries.values()
    }

    #[cfg(test)]
    pub(crate) fn iter(&self) -> impl Iterator<Item = (&u64, &Handle)> {
        self.entries.iter()
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(crate) fn insert(&mut self, id: u64, handle: Handle) {
        // Only fresh streams enter the table (possibly already tapped). Once
        // published, their taps are changed exclusively through install_tap.
        let stream = match &handle {
            Handle::IStream(h) => {
                if self.owns(id, h) {
                    return;
                }
                let tap = h
                    .tap
                    .try_lock()
                    .expect("stream published before its first read");
                Some((h.conn, tap.as_ref().map(|t| t.call)))
            }
            _ => None,
        };
        if let Some(Handle::IStream(old)) = self.entries.insert(id, handle) {
            self.detach(id, old.conn);
        }
        if let Some((conn, call)) = stream {
            let ids = self.by_conn.entry(conn).or_default();
            let slot = ids.len();
            ids.push(id);
            self.streams.insert(
                id,
                Stream {
                    slot,
                    call: None,
                    input: None,
                    draining: Weak::new(),
                },
            );
            if let Some(call) = call {
                self.bind(id, call);
            }
        }
    }

    pub(crate) fn remove(&mut self, id: &u64) -> Option<Handle> {
        let handle = self.entries.remove(id)?;
        if let Handle::IStream(h) = &handle {
            self.detach(*id, h.conn);
        }
        Some(handle)
    }

    fn detach(&mut self, id: u64, conn: u64) {
        let stream = self.streams.remove(&id).unwrap();
        if let Some(call) = stream.call {
            self.unbind(id, call);
        }
        let ids = self.by_conn.get_mut(&conn).unwrap();
        let removed = ids.swap_remove(stream.slot);
        debug_assert_eq!(removed, id);
        if let Some(moved) = ids.get(stream.slot) {
            self.streams.get_mut(moved).unwrap().slot = stream.slot;
        }
        if ids.is_empty() {
            self.by_conn.remove(&conn);
        }
    }

    pub(crate) fn remove_stream(&mut self, id: u64, expected: &Arc<Halves>) -> bool {
        if !self.owns(id, expected) {
            return false;
        }
        self.remove(&id);
        true
    }

    fn owns(&self, id: u64, expected: &Arc<Halves>) -> bool {
        matches!(self.get(&id), Some(Handle::IStream(h)) if Arc::ptr_eq(h, expected))
    }

    pub(crate) fn release_streams(&mut self, conn: u64) {
        while let Some(&id) = self.by_conn.get(&conn).and_then(|ids| ids.last()) {
            let Some(Handle::IStream(h)) = self.remove(&id) else {
                unreachable!()
            };
            h.reset.send_replace(Some(0));
        }
    }

    fn bind(&mut self, id: u64, call: u64) {
        let stream = self.streams.get_mut(&id).unwrap();
        if let Some(old) = stream.call.replace(call) {
            if old == call {
                return;
            }
            if let Some(line) = stream.input.take()
                && Arc::strong_count(&line) > 1
            {
                stream.draining = Arc::downgrade(&line);
            }
            self.unbind(id, old);
        }
        let owners = self.calls.entry(call).or_default();
        owners.count += 1;
        owners.xor ^= id;
    }

    fn unbind(&mut self, id: u64, call: u64) {
        let owners = self.calls.get_mut(&call).unwrap();
        owners.count -= 1;
        owners.xor ^= id;
        if owners.count == 0 {
            self.calls.remove(&call);
        }
    }

    fn tapped_id(&self, call: u64) -> Option<u64> {
        let owners = self.calls.get(&call)?;
        if owners.count == 1 {
            return Some(owners.xor);
        }
        // Overlapping views must follow this very map's current iteration order,
        // which can change even on insertion of an unrelated handle.
        #[cfg(test)]
        self.scans.set(self.scans.get() + 1);
        self.entries
            .keys()
            .copied()
            .find(|id| self.streams.get(id).is_some_and(|s| s.call == Some(call)))
    }

    pub(crate) fn tapped(&self, call: u64) -> Option<Arc<Halves>> {
        let Handle::IStream(h) = self.get(&self.tapped_id(call)?)? else {
            unreachable!()
        };
        Some(h.clone())
    }

    pub(crate) fn input(&mut self, call: u64) -> Option<Arc<InputLine>> {
        let id = self.tapped_id(call)?;
        let Handle::IStream(h) = &self.entries[&id] else {
            unreachable!()
        };
        let stream = self.streams.get_mut(&id).unwrap();
        Some(
            stream
                .input
                .get_or_insert_with(|| {
                    std::mem::take(&mut stream.draining)
                        .upgrade()
                        .unwrap_or_else(|| Arc::new(InputLine::new(h)))
                })
                .clone(),
        )
    }

    #[cfg(test)]
    pub(crate) fn existing_input(&self, call: u64) -> Option<Arc<InputLine>> {
        self.streams.get(&self.tapped_id(call)?)?.input.clone()
    }
}

impl Inner {
    pub(crate) fn install_tap(&self, id: u64, halves: &Arc<Halves>, tap: ScreenTap) {
        let mut current = halves.tap.lock().unwrap();
        let mut handles = self.handles.lock().unwrap();
        // The callback on the initial bytes may already have closed this stream.
        if handles.owns(id, halves) {
            handles.bind(id, tap.call);
        }
        // A read already in flight still consumes frames on the original stream.
        let old = current.replace(tap);
        drop(handles);
        drop(old);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn stream(conn: u64, call: Option<u64>) -> Arc<Halves> {
        Arc::new(Halves {
            conn,
            send: Default::default(),
            recv: Default::default(),
            has_recv: true,
            reset: tokio::sync::watch::channel(None).0,
            ended: Default::default(),
            finished: Default::default(),
            tap: Mutex::new(call.map(|call| ScreenTap::new(call, false))),
            media_out: Default::default(),
            media_in: Default::default(),
            ack_dgram: Default::default(),
            ack_in: Default::default(),
            ack_ready: tokio::sync::watch::channel(false).0,
        })
    }

    #[test]
    fn duplicate_call_follows_the_live_map_then_returns_to_direct_lookup() {
        let mut table = Handles::default();
        for id in [0, 1, u64::MAX] {
            table.insert(id, Handle::IStream(stream(id, Some(0))));
        }
        for id in 2..258 {
            table.insert(id, Handle::Unbound { id: String::new() });
            let original = table
                .values()
                .find_map(|h| match h {
                    Handle::IStream(h) if h.tap.lock().unwrap().as_ref().unwrap().call == 0 => {
                        Some(h.clone())
                    }
                    _ => None,
                })
                .unwrap();
            assert!(Arc::ptr_eq(&original, &table.tapped(0).unwrap()));
            let input = table.input(0).unwrap();
            assert!(Arc::ptr_eq(
                &input,
                table.streams[&original.conn].input.as_ref().unwrap()
            ));
        }
        table.remove(&0);
        let owner = table.tapped_id(0).unwrap();
        let line = table.input(0).unwrap();
        table.release_streams(if owner == 1 { u64::MAX } else { 1 });
        let scans = table.scans.get();
        assert_ne!(scans, 0);
        // A callback may ask for both while the reader still has the tap locked.
        let h = table.tapped(0).unwrap();
        let _reader = h.tap.lock().unwrap();
        assert_eq!(h.conn, owner);
        assert!(Arc::ptr_eq(&line, &table.input(0).unwrap()));
        assert!(table.tapped(1).is_none() && table.input(1).is_none());
        assert_eq!(table.scans.get(), scans);
        table.insert(owner, Handle::Unbound { id: String::new() });
        assert!(table.tapped(0).is_none());
        assert!(table.calls.is_empty() && table.by_conn.is_empty() && table.streams.is_empty());
        assert_eq!(Arc::strong_count(&line), 1);
        assert_eq!(Arc::strong_count(&h), 1);
    }

    #[test]
    fn close_visits_only_live_streams_after_peak_and_id_reuse() {
        let mut table = Handles::default();
        let mut resets = Vec::new();
        for id in 0..1024 {
            let h = stream(7, Some(id));
            resets.push(h.reset.subscribe());
            table.insert(id, Handle::IStream(h));
        }
        let other = stream(8, Some(1));
        table.insert(1, Handle::IStream(other.clone()));
        for id in 2..1024 {
            table.remove(&id);
        }
        assert_eq!(table.by_conn[&7], [0]);
        table.release_streams(7);
        assert_eq!(*resets[0].borrow(), Some(0));
        assert!(resets[1..].iter().all(|r| r.borrow().is_none()));
        assert!(table.tapped(0).is_none());
        assert!(Arc::ptr_eq(&other, &table.tapped(1).unwrap()));
        assert!(other.reset.borrow().is_none());
        assert_eq!(table.by_conn.len(), 1);
        table.release_streams(8);
        table.release_streams(8);
        assert_eq!(*other.reset.borrow(), Some(0));
        assert!(table.by_conn.is_empty() && table.calls.is_empty() && table.streams.is_empty());
        assert_eq!(table.len(), 0);
    }
}
