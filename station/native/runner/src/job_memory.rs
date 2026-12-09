//! How much memory one job may commit on Windows (sys/windows.rs `limit_job`: the `JobMemoryLimit` of each job object
//! the runner makes, a job's, an agent's or a terminal's), where no OOM killer picks the biggest process: when commit
//! runs out, whichever process is asking then fails, the station as likely as the runaway. The Pion station fences its jobs the same way (pion/station/packages/host_shim/native/
//! job_memory_fence.h), so both engines agree byte for byte.
//!
//! The machine keeps max(4 GiB, a quarter) of its memory from any one job, which gets the rest but at least 1 GiB (on a
//! machine of 2 GiB or less, half of it, at least 512 MiB). `STILLFAIL_JOB_MEMORY_LIMIT_BYTES` sets it instead: `0`
//! turns the fence off; any other number of bytes is kept at most the machine's memory less 1 GiB (or the default,
//! where that is more: a small machine's half); what is not a number is ignored.

#![cfg_attr(not(windows), allow(dead_code))]

pub const ENV: &str = "STILLFAIL_JOB_MEMORY_LIMIT_BYTES";

const MIB: u64 = 1 << 20;
const GIB: u64 = 1 << 30;

/// The fence for a machine of `total` bytes of physical memory, `env` the variable's value if set: none for no fence
/// (turned off, or the machine's memory unknown).
pub fn limit(total: u64, env: Option<&str>) -> Option<u64> {
    if total == 0 {
        return None;
    }
    match env.map(str::trim).filter(|v| !v.is_empty()).map(str::parse::<u64>) {
        Some(Ok(0)) => None,
        Some(Ok(asked)) => Some(asked.min(total.saturating_sub(GIB).max(default(total)))),
        _ => Some(default(total)),
    }
}

fn default(total: u64) -> u64 {
    if total <= 2 * GIB {
        return (total / 2).max(512 * MIB);
    }
    total.saturating_sub((total / 4).max(4 * GIB)).max(GIB)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_quarter_or_4_gib_from_one_job() {
        assert_eq!(limit(64 * GIB, None), Some(48 * GIB));
        assert_eq!(limit(32 * GIB, None), Some(24 * GIB));
        assert_eq!(limit(16 * GIB, None), Some(12 * GIB));
        assert_eq!(limit(8 * GIB, None), Some(4 * GIB));
        assert_eq!(limit(6 * GIB, None), Some(2 * GIB));
        // Less than 4 GiB would be left: 1 GiB at least.
        assert_eq!(limit(4 * GIB, None), Some(GIB));
        assert_eq!(limit(3 * GIB, None), Some(GIB));
    }

    #[test]
    fn a_small_machine_gives_half() {
        assert_eq!(limit(2 * GIB, None), Some(GIB));
        assert_eq!(limit(1536 * MIB, None), Some(768 * MIB));
        assert_eq!(limit(512 * MIB, None), Some(512 * MIB));
    }

    #[test]
    fn unknown_memory_has_no_fence() {
        assert_eq!(limit(0, None), None);
        assert_eq!(limit(0, Some("123")), None);
    }

    #[test]
    fn the_variable_sets_it_or_turns_it_off() {
        assert_eq!(limit(16 * GIB, Some("0")), None);
        assert_eq!(limit(16 * GIB, Some(" 0 ")), None);
        assert_eq!(limit(16 * GIB, Some("1073741824")), Some(GIB));
        assert_eq!(limit(16 * GIB, Some("+1073741824")), Some(GIB));
        assert_eq!(limit(16 * GIB, Some(&(14 * GIB).to_string())), Some(14 * GIB));
    }

    #[test]
    fn the_variable_is_kept_below_the_machine_less_1_gib() {
        assert_eq!(limit(16 * GIB, Some(&(64 * GIB).to_string())), Some(15 * GIB));
        assert_eq!(limit(16 * GIB, Some("18446744073709551615")), Some(15 * GIB));
        // A machine of 2 GiB or less: never below the default (more asked never gives less).
        assert_eq!(limit(GIB, Some(&(4 * GIB).to_string())), Some(512 * MIB));
        assert_eq!(limit(1536 * MIB, Some(&(2 * GIB).to_string())), Some(768 * MIB));
        assert_eq!(limit(1536 * MIB, Some(&(600 * MIB).to_string())), Some(600 * MIB));
        assert_eq!(limit(2 * GIB, Some(&(4 * GIB).to_string())), Some(GIB));
    }

    #[test]
    fn what_is_not_a_number_is_ignored() {
        for value in ["", "  ", "-1", "1.5", "12GiB", "18446744073709551616", "0x10"] {
            assert_eq!(limit(16 * GIB, Some(value)), Some(12 * GIB), "{value:?}");
        }
    }
}
