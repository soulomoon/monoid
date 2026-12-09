//! The optional slower timing of `Backup` paths, as an endpoint's bind options say it.
use std::time::Duration;

/// `backupKeepAliveMs` and `backupIdleMs` as iroh's `Builder::backup_path_timing` takes them (it raises an idle timeout
/// below twice the keep-alive to that). Neither said: none, every path keeps the transport config's timing. One alone,
/// or a zero, is refused rather than silently left off.
pub fn backup_timing(keep_alive_ms: Option<u32>, idle_ms: Option<u32>) -> Result<Option<(Duration, Duration)>, &'static str> {
    match (keep_alive_ms, idle_ms) {
        (None, None) => Ok(None),
        (Some(keep_alive), Some(idle)) if keep_alive > 0 && idle > 0 => {
            Ok(Some((Duration::from_millis(keep_alive.into()), Duration::from_millis(idle.into()))))
        }
        _ => Err("backupKeepAliveMs and backupIdleMs: expected both, above 0, or neither"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_unless_both_are_said() {
        assert_eq!(backup_timing(None, None), Ok(None));
        assert_eq!(backup_timing(Some(5_000), Some(15_000)), Ok(Some((Duration::from_secs(5), Duration::from_secs(15)))));
        for (keep_alive, idle) in [(Some(5_000), None), (None, Some(15_000)), (Some(0), Some(15_000)), (Some(5_000), Some(0))] {
            assert!(backup_timing(keep_alive, idle).is_err());
        }
    }
}
