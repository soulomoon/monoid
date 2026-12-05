//! Windows `renew` lock-ownership transfer and engine-label protocol (built and tested everywhere;
//! driven by `run_windows.rs` on Windows).

use std::io;
use serde_json::Value;

#[derive(Debug, PartialEq, Eq)]
pub enum ResumeLockError {
    NotUnlocked,
    LockHeld,
    LockIo(String),
}

#[derive(Debug, PartialEq, Eq)]
pub enum SenderLockError {
    /// Renew failed, the child was terminated and waited on, and the sender re-acquired `station.lock`.
    Recovered(String),
    /// Renew failed and the sender could not re-acquire `station.lock`; caller MUST fail-closed and stop serving.
    LockLost(String),
}

/// Parses the running child's engine label from Windows renew state JSON (`node.engine`).
/// Compatible with older launchers that omit `engine` (defaults to `"Node"`).
pub fn parse_renew_engine(node: &Value) -> &'static str {
    match node.get("engine").and_then(Value::as_str) {
        Some("Pion") => "Pion",
        _ => "Node",
    }
}

/// Receiver side (`resume`) of Windows `renew` lock handoff.
/// Never returns without an acquired lock: if the predecessor did not confirm unlock, or acquiring
/// `station.lock` fails (held or I/O error), notifies the predecessor with `{"locked":false}` and
/// returns `Err(...)` so the new launcher refuses to adopt/start_next/serve.
pub fn complete_resume_lock_transfer<L, FRead, FLock, FWrite>(
    mut read_unlocked: FRead,
    mut acquire_lock: FLock,
    mut write_confirm: FWrite,
) -> Result<L, ResumeLockError>
where
    FRead: FnMut() -> io::Result<Value>,
    FLock: FnMut() -> io::Result<Option<L>>,
    FWrite: FnMut(&[u8]) -> io::Result<()>,
{
    let unlocked = read_unlocked()
        .ok()
        .and_then(|v| v.get("unlocked").and_then(Value::as_bool))
        == Some(true);
    if !unlocked {
        let _ = write_confirm(b"{\"locked\":false,\"error\":\"not-unlocked\"}\n");
        return Err(ResumeLockError::NotUnlocked);
    }
    match acquire_lock() {
        Ok(Some(lock)) => {
            let _ = write_confirm(b"{\"locked\":true}\n");
            Ok(lock)
        }
        Ok(None) => {
            let _ = write_confirm(b"{\"locked\":false,\"error\":\"held\"}\n");
            Err(ResumeLockError::LockHeld)
        }
        Err(error) => {
            let _ = write_confirm(b"{\"locked\":false,\"error\":\"io\"}\n");
            Err(ResumeLockError::LockIo(error.to_string()))
        }
    }
}

/// Sender side (`hand_on`) of Windows `renew` lock handoff.
/// Releases `lock`, sends `{"unlocked":true}`, and when `confirm_lock` is advertised by the child,
/// waits for `{"locked":true}`. On any failure, FIRST terminates and waits for the child so its
/// handle to `station.lock` is closed, then retries re-acquiring `lock`; if re-acquisition still
/// fails, returns `SenderLockError::LockLost` so the caller fails closed instead of serving lockless.
#[allow(clippy::too_many_arguments)]
pub fn complete_sender_lock_transfer<L, FWrite, FRead, FKill, FSleep, FReacquire>(
    confirm_lock: bool,
    lock: &mut Option<L>,
    mut write_unlocked: FWrite,
    mut read_locked: FRead,
    mut kill_and_wait_child: FKill,
    reacquire_attempts: usize,
    mut sleep_between: FSleep,
    mut reacquire_lock: FReacquire,
) -> Result<(), SenderLockError>
where
    FWrite: FnMut(&[u8]) -> io::Result<()>,
    FRead: FnMut() -> io::Result<Value>,
    FKill: FnMut(),
    FSleep: FnMut(),
    FReacquire: FnMut() -> io::Result<Option<L>>,
{
    let mut recover = |reason: String, lock: &mut Option<L>| -> Result<(), SenderLockError> {
        kill_and_wait_child();
        let tries = reacquire_attempts.max(1);
        for i in 0..tries {
            if let Ok(Some(l)) = reacquire_lock() {
                *lock = Some(l);
                return Err(SenderLockError::Recovered(reason));
            }
            if i + 1 < tries {
                sleep_between();
            }
        }
        *lock = None;
        Err(SenderLockError::LockLost(format!(
            "{reason}; failed to re-acquire data directory lock after stopping child"
        )))
    };

    *lock = None;
    if let Err(error) = write_unlocked(b"{\"unlocked\":true}\n") {
        return recover(
            format!("could not tell new launcher lock was released: {error}"),
            lock,
        );
    }
    if !confirm_lock {
        return Ok(());
    }
    match read_locked() {
        Ok(reply) if reply.get("locked") == Some(&Value::Bool(true)) => Ok(()),
        Ok(reply) => {
            let reason = reply
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("lock not acquired");
            recover(
                format!("new launcher did not acquire data directory lock ({reason})"),
                lock,
            )
        }
        Err(error) => recover(
            format!("new launcher did not confirm data directory lock: {error}"),
            lock,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wave_a4_p0_2_resume_refuses_takeover_when_lock_held() {
        let mut sent: Vec<String> = vec![];
        let res: Result<(), ResumeLockError> = complete_resume_lock_transfer(
            || Ok(json!({"unlocked": true})),
            || Ok(None),
            |b| {
                sent.push(String::from_utf8_lossy(b).into_owned());
                Ok(())
            },
        );
        assert_eq!(res, Err(ResumeLockError::LockHeld));
        assert!(sent.iter().any(|s| s.contains("\"locked\":false")));
    }

    #[test]
    fn wave_a4_p0_2_resume_refuses_takeover_when_not_unlocked() {
        let mut sent: Vec<String> = vec![];
        let res: Result<(), ResumeLockError> = complete_resume_lock_transfer(
            || Ok(json!({"unlocked": false})),
            || Ok(Some(())),
            |b| {
                sent.push(String::from_utf8_lossy(b).into_owned());
                Ok(())
            },
        );
        assert_eq!(res, Err(ResumeLockError::NotUnlocked));
        assert!(sent.iter().any(|s| s.contains("\"locked\":false")));
    }

    #[test]
    fn wave_a4_p0_2_resume_succeeds_only_with_acquired_lock() {
        let mut sent: Vec<String> = vec![];
        let res: Result<u32, ResumeLockError> = complete_resume_lock_transfer(
            || Ok(json!({"unlocked": true})),
            || Ok(Some(42)),
            |b| {
                sent.push(String::from_utf8_lossy(b).into_owned());
                Ok(())
            },
        );
        assert_eq!(res, Ok(42));
        assert!(sent.iter().any(|s| s.contains("\"locked\":true")));
    }

    #[test]
    fn wave_a4_p0_2_sender_kills_and_waits_before_reacquiring_lock_with_retry() {
        let mut lock = Some(7u32);
        let events = std::cell::RefCell::new(Vec::<&'static str>::new());
        let mut attempt = 0usize;
        let res = complete_sender_lock_transfer(
            true,
            &mut lock,
            |_| Ok(()),
            || Ok(json!({"locked": false, "error": "held"})),
            || events.borrow_mut().push("kill_wait"),
            3,
            || events.borrow_mut().push("sleep"),
            || {
                events.borrow_mut().push("reacquire");
                attempt += 1;
                if attempt >= 2 { Ok(Some(99u32)) } else { Ok(None) }
            },
        );
        assert!(matches!(res, Err(SenderLockError::Recovered(_))), "expected Recovered, got {res:?}");
        assert_eq!(*events.borrow(), vec!["kill_wait", "reacquire", "sleep", "reacquire"]);
        assert_eq!(lock, Some(99u32));
    }

    #[test]
    fn wave_a4_p1_4_sender_fails_closed_when_lock_cannot_be_reacquired() {
        let mut lock = Some(7u32);
        let mut kills = 0usize;
        let mut tries = 0usize;
        let res = complete_sender_lock_transfer(
            true,
            &mut lock,
            |_| Ok(()),
            || Err(io::Error::new(io::ErrorKind::TimedOut, "timed out")),
            || kills += 1,
            3,
            || {},
            || {
                tries += 1;
                Ok(None)
            },
        );
        assert!(matches!(res, Err(SenderLockError::LockLost(_))), "expected LockLost, got {res:?}");
        assert_eq!(kills, 1);
        assert_eq!(tries, 3);
        assert_eq!(lock, None);
    }

    #[test]
    fn wave_a4_p0_2_sender_succeeds_on_child_lock_confirm_and_legacy_compat() {
        let mut lock = Some(7u32);
        let res = complete_sender_lock_transfer(
            true,
            &mut lock,
            |_| Ok(()),
            || Ok(json!({"locked": true})),
            || unreachable!("should not kill child on success"),
            3,
            || {},
            || unreachable!("should not reacquire when child confirmed lock"),
        );
        assert!(res.is_ok());
        assert_eq!(lock, None);

        // Legacy child without confirmLock still succeeds after unlocked write.
        let mut legacy_lock = Some(8u32);
        let res_legacy = complete_sender_lock_transfer(
            false,
            &mut legacy_lock,
            |_| Ok(()),
            || unreachable!("legacy child does not send locked confirm"),
            || unreachable!("should not kill legacy child on success"),
            3,
            || {},
            || Ok(Some(8u32)),
        );
        assert!(res_legacy.is_ok());
        assert_eq!(legacy_lock, None);
    }

    #[test]
    fn wave_a4_p0_2_engine_label_propagated_and_backward_compatible() {
        assert_eq!(parse_renew_engine(&json!({"pid": 1, "engine": "Pion"})), "Pion");
        assert_eq!(parse_renew_engine(&json!({"pid": 1, "engine": "Node"})), "Node");
        assert_eq!(parse_renew_engine(&json!({"pid": 1})), "Node");
    }
}
