//! Keeps a file this process writes and then runs away from the children it starts meanwhile.
//!
//! On Unix a child started while the file is open for writing holds a copy of that descriptor until its own
//! `exec` (`O_CLOEXEC` closes it only there). Until then the kernel still counts a writer on the file, so running
//! it right after closing it here fails with `ETXTBSY`. The only way to rule that out is to have no child between
//! its fork and its exec while the file is open for writing: starting a child holds the gate shared (`spawn`
//! returns once the child has exec'd), and writing such a file holds it alone from open to close.
//! Windows gives a child no handle of a file opened by `std::fs`, so its own spawns need no gate.

use std::sync::{PoisonError, RwLock, RwLockWriteGuard};

static GATE: RwLock<()> = RwLock::new(());

/// Runs `start`, which starts a child process and returns when it has exec'd (`spawn`, or a blocking `output`),
/// while no file to run is open for writing.
pub fn spawn<T>(start: impl FnOnce() -> T) -> T {
    let _shared = GATE.read().unwrap_or_else(PoisonError::into_inner);
    start()
}

/// Held from opening to closing a file this process runs afterwards: no child starts meanwhile.
pub fn writing_executable() -> RwLockWriteGuard<'static, ()> {
    GATE.write().unwrap_or_else(PoisonError::into_inner)
}
