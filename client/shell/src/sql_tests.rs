//! The budget, the meter and the connections' locks of `sql.*` (sql.rs, sql_meter.rs): the conformance cases every
//! host of the contract answers alike (pion/station sql_db's `meter_test.pion`, pion/client-core sqlite_shell's,
//! client/core-ts `test/sql-kernel.test.ts` for the web's).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

use crate::Shell;

/// A query with no end: it counts until something stops it.
const ENDLESS: &str = "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT count(*) FROM r";
/// A write with no end, inside a statement of its own.
const ENDLESS_WRITE: &str = "INSERT INTO t (k) WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT 'w' || x FROM r";

struct Fixture {
    _dir: TempDir,
    shell: Shell,
    id: u64,
}

struct TempDir(std::path::PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture() -> Fixture {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("sf-sql-kernel-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    let shell = Shell::start(dir.clone(), complete, std::ptr::null_mut()).unwrap();
    let id = shell.inner.sql("sql.open", &json!({ "name": "kernel" })).unwrap()["id"].as_u64().unwrap();
    let f = Fixture { _dir: TempDir(dir), shell, id };
    assert_eq!(f.ask("sql.exec", json!({ "sql": "CREATE TABLE t (k TEXT PRIMARY KEY, n INTEGER)" })), json!({ "value": null }));
    f
}

extern "C" fn complete(_: *mut std::ffi::c_void, _: u64, _: *const u8, _: usize, _: *const u8, _: usize, _: *const u8, _: usize, _: u8) {}

impl Fixture {
    /// `op` on the fixture's database, as a core asks it (`call_sync`'s envelope).
    fn ask(&self, op: &str, mut a: Value) -> Value {
        if a.get("id").is_none() && !matches!(op, "sql.meter" | "sql.turn" | "sql.total") {
            a["id"] = json!(self.id);
        }
        serde_json::from_slice(&self.shell.call_sync(op, a.to_string().as_bytes())).unwrap()
    }

    fn count(&self) -> i64 {
        self.ask("sql.all", json!({ "sql": "SELECT count(*) FROM t" }))["value"][0][0].as_i64().unwrap()
    }

    fn entry(&self, text_starts: &str) -> Value {
        let m = self.ask("sql.meter", json!({}))["value"].clone();
        m["entries"].as_array().unwrap().iter().find(|e| e["text"].as_str().unwrap().starts_with(text_starts)).cloned().unwrap_or(Value::Null)
    }
}

#[test]
fn sql_budget_steps_interrupts_an_endless_read() {
    let f = fixture();
    let out = f.ask("sql.all", json!({ "sql": ENDLESS, "budget": { "steps": 50_000 } }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    let steps = out["preempted"]["steps"].as_u64().unwrap();
    assert!((50_000..=51_000).contains(&steps), "{out}");
    let e = f.entry("WITH RECURSIVE");
    assert_eq!(e["preempted"], 1, "{e}");
    assert_eq!(e["calls"], 1);
}

#[test]
fn sql_budget_ms_and_yield_interrupt_an_endless_read() {
    let f = fixture();
    let out = f.ask("sql.all", json!({ "sql": ENDLESS, "budget": { "ms": 0 } }));
    assert_eq!(out["preempted"]["by"], "ms", "{out}");
    // nothing waits: a budget that gives way runs on (bounded by its steps here)
    let out = f.ask("sql.all", json!({ "sql": ENDLESS, "budget": { "yield": true, "steps": 20_000 } }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    // the app's messages waiting: it gives way at the first look
    f.ask("sql.meter", json!({ "waiting": true }));
    let out = f.ask("sql.all", json!({ "sql": ENDLESS, "budget": { "yield": true } }));
    assert_eq!(out["preempted"]["by"], "yield", "{out}");
    assert!(out["preempted"]["steps"].as_u64().unwrap() <= 1000, "{out}");
    f.ask("sql.meter", json!({ "waiting": false }));
    // the host's own word, as the core's host gives it
    let word = Box::leak(Box::new(std::sync::atomic::AtomicI64::new(1)));
    unsafe { crate::ffi::sf_shell_set_waiting(&f.shell, word.as_ptr()) };
    let out = f.ask("sql.all", json!({ "sql": ENDLESS, "budget": { "yield": true } }));
    assert_eq!(out["preempted"]["by"], "yield", "{out}");
    word.store(0, Ordering::Release);
    let out = f.ask("sql.all", json!({ "sql": "SELECT 1", "budget": { "yield": true } }));
    assert_eq!(out["value"], json!([[1]]), "{out}");
}

#[test]
fn sql_an_interrupted_write_rolls_back() {
    let f = fixture();
    f.ask("sql.run", json!({ "sql": "INSERT INTO t (k) VALUES ('a')" }));
    let out = f.ask("sql.run", json!({ "sql": ENDLESS_WRITE, "budget": { "steps": 30_000 } }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    assert_eq!(f.count(), 1);
    assert_eq!(f.ask("sql.inTransaction", json!({}))["value"], false);
}

#[test]
fn sql_a_step_out_of_budget_rolls_back_whole_and_holds_till_it_ends() {
    let f = fixture();
    assert_eq!(f.ask("sql.begin", json!({ "budget": { "steps": 30_000 } })), json!({ "value": null }));
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k) VALUES ('in-step')" }))["value"], 1);
    let out = f.ask("sql.run", json!({ "sql": ENDLESS_WRITE }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    // every statement after it refused, never run outside the transaction meant for it
    let after = f.ask("sql.run", json!({ "sql": "INSERT INTO t (k) VALUES ('after')" }));
    assert!(after["preempted"].is_object(), "{after}");
    let end = f.ask("sql.end", json!({ "commit": true }));
    assert_eq!(end["value"]["preempted"]["by"], "steps", "{end}");
    assert_eq!(f.count(), 0);
    assert_eq!(f.ask("sql.inTransaction", json!({}))["value"], false);
    // a step that fits commits
    f.ask("sql.begin", json!({ "budget": { "steps": 1_000_000 } }));
    f.ask("sql.run", json!({ "sql": "INSERT INTO t (k) VALUES ('fits')" }));
    let end = f.ask("sql.end", json!({ "commit": true }));
    assert!(end["value"]["steps"].is_u64(), "{end}");
    assert_eq!(f.count(), 1);
}

#[test]
fn sql_a_budget_never_rolls_back_another_transaction() {
    let f = fixture();
    f.ask("sql.exec", json!({ "sql": "BEGIN IMMEDIATE" }));
    f.ask("sql.run", json!({ "sql": "INSERT INTO t (k) VALUES ('pending')" }));
    let budget = json!({ "steps": 30_000 });
    for (op, sql) in [("sql.run", ENDLESS_WRITE), ("sql.exec", "COMMIT"), ("sql.all", "PRAGMA user_version"), ("sql.exec", "VACUUM"), ("sql.all", "SAVEPOINT s")] {
        let out = f.ask(op, json!({ "sql": sql, "budget": budget }));
        assert_eq!(out, json!({ "refused": "in_transaction" }), "{sql}: {out}");
    }
    assert_eq!(f.ask("sql.begin", json!({ "budget": budget })), json!({ "refused": "in_transaction" }));
    // a read alone runs, and SQLite leaves the transaction as it was when it is interrupted
    let out = f.ask("sql.all", json!({ "sql": ENDLESS, "budget": budget }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    assert_eq!(f.ask("sql.inTransaction", json!({}))["value"], true);
    assert_eq!(f.ask("sql.all", json!({ "sql": "SELECT k FROM t", "budget": budget }))["value"], json!([["pending"]]));
    f.ask("sql.exec", json!({ "sql": "COMMIT" }));
    assert_eq!(f.count(), 1);
}

#[test]
fn sql_with_no_budget_nothing_changes_but_the_meter() {
    let f = fixture();
    // the same statements as ever, answered as ever
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t VALUES (?, ?)", "params": ["a", 1] })), json!({ "value": 1 }));
    assert_eq!(f.ask("sql.all", json!({ "sql": "SELECT k, n FROM t WHERE k = ?", "params": ["a"] })), json!({ "value": [["a", 1]] }));
    assert!(f.ask("sql.run", json!({ "sql": "INSERT INTO t VALUES (?, ?)", "params": ["a", 2] }))["error"].is_string());
    // measured as SQLite counts it: the same statement on a connection of the test's own gives the same steps
    let sql = "SELECT k, n FROM t WHERE n >= ? ORDER BY n";
    f.ask("sql.all", json!({ "sql": sql, "params": [0] }));
    let e = f.entry("SELECT k, n FROM t WHERE n >= ?");
    // (the database is the shell's alone, EXCLUSIVE: counted on a copy of its schema and rows)
    let copy = rusqlite::Connection::open_in_memory().unwrap();
    copy.execute_batch("CREATE TABLE t (k TEXT PRIMARY KEY, n INTEGER); INSERT INTO t VALUES ('a', 1);").unwrap();
    let mut st = copy.prepare(sql).unwrap();
    let _ = st.query_map([0], |_| Ok(())).unwrap().count();
    assert_eq!(e["steps"].as_i64().unwrap(), i64::from(st.get_status(rusqlite::StatementStatus::VmStep)), "{e}");
    assert_eq!(e["sorts"].as_i64().unwrap(), i64::from(st.get_status(rusqlite::StatementStatus::Sort)), "{e}");
    assert_eq!(e["fullscan"].as_i64().unwrap(), i64::from(st.get_status(rusqlite::StatementStatus::FullscanStep)), "{e}");
    assert_eq!(e["fp"].as_str().unwrap().len(), 16);
    assert_eq!(e["calls"], 1);
    // no value it was given, nor one written into its text, is in what it says
    f.ask("sql.all", json!({ "sql": "SELECT n FROM t WHERE k = 'secret-in-text' OR k = ?", "params": ["secret-param"] }));
    let all = f.ask("sql.meter", json!({ "take": true }))["value"].to_string();
    assert!(!all.contains("secret"), "{all}");
    assert!(all.contains("SELECT n FROM t WHERE k = ? OR k = ?"), "{all}");
    assert_eq!(f.ask("sql.meter", json!({}))["value"]["entries"], json!([]));
}

#[test]
fn sql_a_step_whose_budget_is_spent_before_its_begin_is_out() {
    let f = fixture();
    for (budget, by) in [(json!({ "steps": 0 }), "steps"), (json!({ "ms": 0 }), "ms"), (json!({ "yield": true }), "yield")] {
        // (giving way, the app's messages already waiting)
        f.ask("sql.meter", json!({ "waiting": by == "yield" }));
        let out = f.ask("sql.begin", json!({ "budget": budget }));
        f.ask("sql.meter", json!({ "waiting": false }));
        assert_eq!(out["preempted"]["by"], by, "{out}");
        // (nothing open: the connection goes on, a step begins again)
        assert_eq!(f.count(), 0);
        assert_eq!(f.ask("sql.begin", json!({ "budget": { "steps": 1_000_000 } })), json!({ "value": null }));
        assert_eq!(f.ask("sql.end", json!({ "commit": true }))["value"]["steps"].is_u64(), true);
    }
}

#[test]
fn sql_a_statement_out_of_its_budget_is_counted_as_it_ran() {
    let f = fixture();
    f.ask("sql.exec", json!({ "sql": "BEGIN" }));
    for i in 0..2_000 {
        f.ask("sql.run", json!({ "sql": "INSERT INTO t VALUES (?, ?)", "params": [format!("k{i:05}"), i] }));
    }
    f.ask("sql.exec", json!({ "sql": "COMMIT" }));
    f.ask("sql.meter", json!({ "take": true }));
    // a full scan of t, ordered by a column no index has, its sort never reached: its full-scan steps still counted
    let out = f.ask("sql.all", json!({ "sql": "SELECT k FROM t WHERE n + 0 >= 0 ORDER BY n DESC", "budget": { "steps": 3_000 } }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    let e = f.entry("SELECT k FROM t WHERE n + ? >= ? ORDER BY n DESC");
    assert!(e["fullscan"].as_u64().unwrap() > 0 && e["steps"].as_u64().unwrap() >= 3_000, "{e}");
}

#[test]
fn sql_a_table_full_and_never_taken_spills() {
    let f = fixture();
    for i in 0..600 {
        f.ask("sql.all", json!({ "sql": format!("SELECT 1 AS c_{i}") }));
    }
    // (the last, a new fingerprint of more steps than any: first in the turn)
    f.ask("sql.all", json!({ "sql": "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 2000) SELECT count(*) AS spilled FROM r" }));
    let top = f.ask("sql.turn", json!({ "ms": 60_000 }))["value"].clone();
    let texts: Vec<&str> = top["top"].as_array().unwrap().iter().map(|e| e["text"].as_str().unwrap()).collect();
    assert!(texts[0].ends_with("SELECT count(*) AS spilled FROM r"), "{top}");
    assert!(texts.iter().any(|t| t.starts_with("SELECT ? AS c_")), "the last statements before the spill keep their texts: {top}");
    let m = f.ask("sql.meter", json!({ "take": true }))["value"].clone();
    assert!(m["other"]["calls"].as_u64().unwrap() >= 512 - 1, "the spilled sums in other: {}", m["other"]);
}

#[test]
fn sql_a_take_begins_the_table_again() {
    let f = fixture();
    f.ask("sql.meter", json!({ "take": true }));
    // a connection's table full (ENTRIES_MOST fingerprints), then taken
    for i in 0..512 {
        f.ask("sql.all", json!({ "sql": format!("SELECT 1 AS c_{i}") }));
    }
    let full = f.ask("sql.meter", json!({ "take": true }))["value"].clone();
    assert_eq!(full["entries"].as_array().unwrap().len(), 512);
    assert_eq!(full["other"]["calls"], 0, "{}", full["other"]);
    assert_eq!(f.ask("sql.turn", json!({ "ms": 60_000 }))["value"]["top"], json!([]), "the last statements let go of with the take");
    // a fingerprint new since has an entry of its own, and one seen before (its index of the generation before) too
    f.ask("sql.all", json!({ "sql": "SELECT 2 AS fresh" }));
    f.ask("sql.all", json!({ "sql": "SELECT 1 AS c_7" }));
    let after = f.ask("sql.meter", json!({ "take": true }))["value"].clone();
    let texts: Vec<&str> = after["entries"].as_array().unwrap().iter().map(|e| e["text"].as_str().unwrap()).collect();
    assert!(texts.contains(&"SELECT ? AS fresh") && texts.contains(&"SELECT ? AS c_7"), "{after}");
    assert_eq!(after["other"]["calls"], 0, "{after}");
}

#[test]
fn sql_strict_fails_a_statement_over_the_tests_ceiling() {
    let f = fixture();
    f.ask("sql.meter", json!({ "strict": 10_000 }));
    let out = f.ask("sql.all", json!({ "sql": ENDLESS }));
    assert!(out["error"].as_str().unwrap().starts_with("over the test budget of 10000 steps"), "{out}");
    assert_eq!(f.ask("sql.all", json!({ "sql": "SELECT 1" })), json!({ "value": [[1]] }));
    f.ask("sql.meter", json!({ "strict": 0 }));
}

#[test]
fn sql_turn_tells_the_statements_of_the_most_steps() {
    let f = fixture();
    f.ask("sql.all", json!({ "sql": "SELECT 1" }));
    f.ask("sql.all", json!({ "sql": ENDLESS, "budget": { "steps": 5_000 } }));
    let top = f.ask("sql.turn", json!({ "ms": 60_000 }))["value"].clone();
    assert!(top["top"][0]["text"].as_str().unwrap().starts_with("WITH RECURSIVE"), "{top}");
    assert!(top["top"].as_array().unwrap().len() <= 3);
    // a statement run many times shows once, its calls and steps summed
    for i in 0..50 {
        f.ask("sql.all", json!({ "sql": "SELECT k FROM t WHERE k = ?", "params": [i.to_string()] }));
    }
    let top = f.ask("sql.turn", json!({ "ms": 60_000 }))["value"].clone();
    let many = top["top"].as_array().unwrap().iter().find(|e| e["text"] == "SELECT k FROM t WHERE k = ?").cloned().unwrap();
    assert_eq!(many["calls"], 50, "{top}");
}

#[test]
fn sql_total_only_grows_by_every_statement_run() {
    // (the process's: other tests' statements count too, so what this one ran is at least what it adds)
    let f = fixture();
    let before = f.ask("sql.total", json!({}))["value"].clone();
    for i in 0..2_000 {
        f.ask("sql.all", json!({ "sql": "SELECT k FROM t WHERE k = ?", "params": [i.to_string()] }));
    }
    let after = f.ask("sql.total", json!({}))["value"].clone();
    let calls = after["calls"].as_u64().unwrap() - before["calls"].as_u64().unwrap();
    assert!(calls >= 2_000, "{before} {after}");
    assert!(after["us"].as_u64().unwrap() >= before["us"].as_u64().unwrap(), "{before} {after}");
}

#[test]
fn sql_a_budget_runs_one_statement_alone() {
    let f = fixture();
    let out = f.ask("sql.all", json!({ "sql": "SELECT 1; DELETE FROM t", "budget": { "steps": 1000 } }));
    assert_eq!(out, json!({ "refused": "multiple_statements" }), "{out}");
    let out = f.ask("sql.all", json!({ "sql": "/* lead */ -- line\n SELECT 1;", "budget": { "steps": 1000 } }));
    assert_eq!(out, json!({ "value": [[1]] }), "{out}");
}

#[test]
fn sql_delete_removes_the_files_only_once_the_statement_on_them_ended() {
    let f = fixture();
    let file = f._dir.0.join("databases/kernel.db");
    let held = f.shell.inner.sqls.lock().unwrap().get(&f.id).map(|e| e.1.clone()).unwrap();
    let guard = held.lock().unwrap();
    let released = Arc::new(AtomicBool::new(false));
    let (inner, seen, path) = (f.shell.inner.clone(), released.clone(), file.clone());
    let deleter = std::thread::spawn(move || {
        inner.sql("sql.delete", &json!({ "name": "kernel" })).unwrap();
        assert!(seen.load(Ordering::Acquire), "deleted under a running statement");
        assert!(!path.exists());
    });
    while f.shell.inner.sqls.lock().unwrap().contains_key(&f.id) {
        std::thread::yield_now();
    }
    assert!(file.exists(), "removed before the statement ended");
    released.store(true, Ordering::Release);
    drop(guard);
    deleter.join().unwrap();
}

#[test]
fn sql_a_long_statement_on_one_connection_holds_no_other() {
    let f = fixture();
    let other = f.shell.inner.sql("sql.open", &json!({ "name": ":memory:" })).unwrap()["id"].as_u64().unwrap();
    // hold the first connection as a statement running on it does
    let held = f.shell.inner.sqls.lock().unwrap().get(&f.id).map(|e| e.1.clone()).unwrap();
    let guard = held.lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let inner = f.shell.inner.clone();
    let worker = std::thread::spawn(move || {
        let _ = tx.send(inner.sql("sql.all", &json!({ "id": other, "sql": "SELECT 7" })).unwrap());
    });
    let answer = rx.recv_timeout(std::time::Duration::from_secs(5)).expect("another connection waited on the one held");
    assert_eq!(answer, json!([[7]]));
    worker.join().unwrap();
    drop(guard);
}

#[test]
fn sql_close_waits_for_the_statement_running_on_it() {
    let f = fixture();
    let held = f.shell.inner.sqls.lock().unwrap().get(&f.id).map(|e| e.1.clone()).unwrap();
    let guard = held.lock().unwrap();
    let released = Arc::new(AtomicBool::new(false));
    let (inner, id, seen) = (f.shell.inner.clone(), f.id, released.clone());
    let closer = std::thread::spawn(move || {
        inner.sql("sql.close", &json!({ "id": id })).unwrap();
        // closed only once the statement let go of it
        assert!(seen.load(Ordering::Acquire), "closed under a running statement");
    });
    // the closer has taken it out of the map (no new statement finds it) before it waits
    while f.shell.inner.sqls.lock().unwrap().contains_key(&f.id) {
        std::thread::yield_now();
    }
    released.store(true, Ordering::Release);
    drop(guard);
    closer.join().unwrap();
    assert!(held.lock().unwrap().conn_closed());
    assert!(f.ask("sql.all", json!({ "sql": "SELECT 1" }))["error"].as_str().unwrap().contains("no database"));
}

/// The calling thread's CPU time (ns): a benchmark's measure, steadier than the wall's on a loaded machine.
#[cfg(unix)]
fn thread_cpu_ns() -> u128 {
    let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: a valid out-pointer for the call.
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) };
    ts.tv_sec as u128 * 1_000_000_000 + ts.tv_nsec as u128
}

/// Windows has no thread clock in `libc`: the wall's, from the first call (the benchmarks are run on Linux and macOS).
#[cfg(not(unix))]
fn thread_cpu_ns() -> u128 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_nanos()
}

/// The modes' order for the `k`th turn of a benchmark: forwards, then backwards.
fn turn_order(modes: usize, k: usize) -> Vec<usize> {
    let order: Vec<usize> = (0..modes).collect();
    if k % 2 == 0 { order } else { order.into_iter().rev().collect() }
}

/// What the meter and an armed budget cost a statement, against the same statements unmetered, as the core asks them
/// (`call_sync` and its answer read): a point read, a 100-row range read and an insert, `N` a round (the range a tenth
/// as many), in the thread's CPU time, ns a statement. The requests are written before they are timed, and the modes
/// take turns every `BATCH` statements (forwards, then backwards), so a machine's load drifting meanwhile and a place
/// in the turn weigh on each alike; each mode's ns is the median of `ROUNDS` rounds. A tool to run by hand: `cargo test
/// --release --lib sql_bench -- --ignored --nocapture`; no check asserts on it. On Windows its clock is the wall's
/// (`thread_cpu_ns`): its figures there count for nothing.
#[test]
#[ignore]
fn sql_bench_meter_overhead() {
    const N: usize = 100_000;
    const ROUNDS: usize = 9;
    const BATCH: usize = 500;
    let f = fixture();
    f.ask("sql.exec", json!({ "sql": "BEGIN" }));
    for i in 0..10_000 {
        f.ask("sql.run", json!({ "sql": "INSERT INTO t VALUES (?, ?)", "params": [format!("k{i:05}"), i] }));
    }
    f.ask("sql.exec", json!({ "sql": "COMMIT" }));
    let point = |i: usize| json!({ "id": f.id, "sql": "SELECT k, n FROM t WHERE k = ?", "params": [format!("k{:05}", i % 10_000)] });
    let range = |i: usize| json!({ "id": f.id, "sql": "SELECT k, n FROM t WHERE k >= ? ORDER BY k LIMIT 100", "params": [format!("k{:05}", i % 9_000)] });
    let insert = |i: usize| json!({ "id": f.id, "sql": "INSERT OR REPLACE INTO t VALUES (?, ?)", "params": [format!("w{:05}", i % 5_000), i] });
    type Make<'a> = &'a dyn Fn(usize) -> Value;
    let cases: [(&str, &str, Make, usize); 3] = [("point read", "sql.all", &point, N), ("100-row range", "sql.all", &range, N / 10), ("insert", "sql.run", &insert, N)];
    let modes = [("unmetered", true, false), ("metered", false, false), ("metered+budget", false, true)];
    for (name, op, make, n) in cases {
        let asks: Vec<Vec<String>> = modes
            .iter()
            .map(|(_, _, armed)| {
                (0..n)
                    .map(|i| {
                        let mut a = make(i);
                        if *armed {
                            a["budget"] = json!({ "steps": 1_000_000_000u64, "ms": 600_000 });
                        }
                        a.to_string()
                    })
                    .collect()
            })
            .collect();
        let mut rounds: [Vec<u128>; 3] = Default::default();
        for _ in 0..ROUNDS {
            let mut ns = [0u128; 3];
            for from in (0..n).step_by(BATCH) {
                // (in turn forwards, then backwards: a place in the turn weighs on each mode alike)
                for m in turn_order(3, from / BATCH) {
                    let off = modes[m].1;
                    super::sql::METER_OFF.store(off, Ordering::Relaxed);
                    let t = thread_cpu_ns();
                    for a in &asks[m][from..(from + BATCH).min(n)] {
                        let out = f.shell.call_sync(op, a.as_bytes());
                        assert!(out.starts_with(b"{\"value\""), "{}", String::from_utf8_lossy(&out));
                    }
                    ns[m] += thread_cpu_ns() - t;
                }
            }
            for m in 0..3 {
                rounds[m].push(ns[m] / n as u128);
            }
        }
        super::sql::METER_OFF.store(false, Ordering::Relaxed);
        let median = |v: &mut Vec<u128>| {
            v.sort();
            v[v.len() / 2]
        };
        let ns: Vec<u128> = rounds.iter_mut().map(median).collect();
        let base = ns[0] as i128;
        let lines: Vec<String> = modes
            .iter()
            .enumerate()
            .map(|(m, (mode, _, _))| {
                let d = ns[m] as i128 - base;
                if m == 0 { format!("{mode} {} ns", ns[m]) } else { format!("{mode} {} ns ({d:+} ns, {:+.1}%)", ns[m], d as f64 * 100.0 / base as f64) }
            })
            .collect();
        println!("BENCH shell {name} x{n} x{ROUNDS}: {}", lines.join(" | "));
    }
}

/// What the meter costs a chat opened, on real files: the statements the client core read as it opened a chat on the
/// real-size workspace (client/core-ts test/cold-open.test.ts with `COLD_OPEN_TRACE=<dir>`: each database as it stood
/// before, `open.json` the statements, their parameters and the database each read), replayed as the core asks them,
/// unmetered and metered in turn every replay, `REPLAYS` replays a round, in the thread's CPU time, the median of
/// `ROUNDS` rounds. A tool to run by hand: `SQL_OPEN_TRACE=<dir> cargo test --release --lib sql_bench_open -- --ignored
/// --nocapture`; no check asserts on it. On Windows its clock is the wall's (`thread_cpu_ns`): its figures there count
/// for nothing.
#[test]
#[ignore]
fn sql_bench_open_trace() {
    const REPLAYS: usize = 2_000;
    const ROUNDS: usize = 9;
    let Ok(trace) = std::env::var("SQL_OPEN_TRACE") else { return println!("BENCH shell chat open: SQL_OPEN_TRACE not set") };
    let trace = std::path::PathBuf::from(trace);
    let read: Vec<Value> = serde_json::from_slice(&std::fs::read(trace.join("open.json")).unwrap()).unwrap();
    let f = fixture();
    // (each database the trace read, copied in as one of the shell's own files and opened as the core opens it)
    let mut ids = std::collections::HashMap::<String, u64>::new();
    for r in &read {
        let db = r["db"].as_str().unwrap().to_string();
        if ids.contains_key(&db) {
            continue;
        }
        let name = format!("open{}", ids.len());
        std::fs::copy(trace.join(format!("{db}.db")), f._dir.0.join("databases").join(format!("{name}.db"))).unwrap();
        let id = f.shell.inner.sql("sql.open", &json!({ "name": name })).unwrap()["id"].as_u64().unwrap();
        ids.insert(db, id);
    }
    let asks: Vec<String> = read.iter().map(|r| json!({ "id": ids[r["db"].as_str().unwrap()], "sql": r["sql"], "params": r["params"] }).to_string()).collect();
    // (the two modes in turn every replay, each round's ns a replay summed over its replays, the median of the rounds)
    let mut rounds: [Vec<u128>; 2] = Default::default();
    for _ in 0..ROUNDS {
        let mut ns = [0u128; 2];
        for k in 0..REPLAYS {
            for m in turn_order(2, k) {
                super::sql::METER_OFF.store(m == 0, Ordering::Relaxed);
                let t = thread_cpu_ns();
                for a in &asks {
                    let out = f.shell.call_sync("sql.all", a.as_bytes());
                    assert!(out.starts_with(b"{\"value\""), "{}", String::from_utf8_lossy(&out));
                }
                ns[m] += thread_cpu_ns() - t;
            }
        }
        for m in 0..2 {
            rounds[m].push(ns[m] / REPLAYS as u128);
        }
    }
    super::sql::METER_OFF.store(false, Ordering::Relaxed);
    let ns: Vec<u128> = rounds
        .iter_mut()
        .map(|v| {
            v.sort();
            v[v.len() / 2]
        })
        .collect();
    let d = ns[1] as i128 - ns[0] as i128;
    println!(
        "BENCH shell chat open ({} statements, files) x{REPLAYS} x{ROUNDS}: unmetered {} ns | metered {} ns ({d:+} ns, {:+.2}%, {:+} ns a statement)",
        asks.len(),
        ns[0],
        ns[1],
        d as f64 * 100.0 / ns[0] as f64,
        d / asks.len().max(1) as i128
    );
}

#[test]
fn sql_binary_positional_rows_and_empty_results() {
    let f = fixture();
    let query = |sql: &str, params: Value| {
        f.shell.call_sync("sql.all.bin", &serde_json::to_vec(&json!({"id": f.id, "sql": sql, "params": params})).unwrap())
    };
    let text = "引号\"\\\n中文\0";
    let values = [0i64, -1, 9007199254740993, i64::MIN, i64::MAX];
    let sql = "SELECT NULL, 0, -1, 9007199254740993, -9223372036854775808, 9223372036854775807, 1.5, -0.0, ?, X'00FF', CAST(X'FF' AS TEXT), 1e999";
    let mut want = vec![0, 1, 0, 0, 0, 12, 0, 0, 0, 0];
    for i in values {
        want.push(1);
        want.extend(i.to_le_bytes());
    }
    for x in [1.5f64, -0.0] {
        want.push(2);
        want.extend(x.to_le_bytes());
    }
    want.push(3);
    want.extend((text.len() as u32).to_le_bytes());
    want.extend(text.as_bytes());
    want.extend([4, 2, 0, 0, 0, 0, 255, 3, 3, 0, 0, 0, 0xef, 0xbf, 0xbd, 0]);
    assert_eq!(query(sql, json!([text])), want);
    // SQLite itself changes NaN to NULL before the row is read.
    let mut nan = Vec::new();
    crate::sql::binary_cell(&mut nan, rusqlite::types::ValueRef::Real(f64::NAN)).unwrap();
    assert_eq!(nan, [0]);
    assert_eq!(query("SELECT k,n FROM t", json!([])), [0, 0, 0, 0, 0, 2, 0, 0, 0]);
    assert_eq!(query("SELECT NULL UNION ALL SELECT X''", json!([])), [0, 2, 0, 0, 0, 1, 0, 0, 0, 0, 4, 0, 0, 0, 0]);
    let named = json!({"sql":"SELECT 1 AS n", "named":true});
    assert_eq!(f.ask("sql.all.bin", named.clone()), json!({"refused":"named"}));
    assert_eq!(f.ask("sql.all", named)["value"], json!({"columns":["n"],"rows":[[1]]}));
    let bad = json!({"sql":"SELECT missing FROM t"});
    assert_eq!(f.ask("sql.all.bin", bad.clone()), f.ask("sql.all", bad));
}

#[test]
fn sql_binary_uses_the_same_budget_and_step() {
    let f = fixture();
    for op in ["sql.all", "sql.all.bin"] {
        for (b, by) in [(json!({"steps": 3000}), "steps"), (json!({"ms": 0}), "ms"), (json!({"yield":true}), "yield")] {
            f.ask("sql.meter", json!({"waiting":by == "yield"}));
            assert_eq!(f.ask(op, json!({"sql": ENDLESS, "budget": b}))["preempted"]["by"], by);
        }
        f.ask("sql.meter", json!({"waiting":false, "strict":3000}));
        assert!(f.ask(op, json!({"sql":ENDLESS}))["error"].as_str().unwrap().starts_with("over the test budget of 3000 steps"));
        f.ask("sql.meter", json!({"strict":0}));
        assert_eq!(f.ask(op, json!({"sql":"SELECT 1; DELETE FROM t", "budget":{"steps":3000}}))["refused"], "multiple_statements");
        f.ask("sql.exec", json!({"sql":"BEGIN IMMEDIATE"}));
        assert_eq!(f.ask(op, json!({"sql":"DELETE FROM t RETURNING k", "budget":{"steps":3000}}))["refused"], "in_transaction");
        f.ask("sql.exec", json!({"sql":"ROLLBACK"}));
        assert_eq!(f.ask("sql.begin", json!({"budget":{"steps":3000}})), json!({"value":null}));
        f.ask("sql.run", json!({"sql":"INSERT INTO t(k) VALUES ('pending')"}));
        assert_eq!(f.ask(op, json!({"sql":"SELECT 1", "budget":{"steps":1}}))["refused"], "step_open");
        let stopped = f.ask(op, json!({"sql":ENDLESS}));
        assert_eq!(stopped["preempted"]["by"], "steps");
        assert_eq!(f.ask(op, json!({"sql":"SELECT 1"})), stopped);
        assert_eq!(f.ask("sql.end", json!({"commit":true}))["value"], stopped);
        assert_eq!(f.count(), 0);
    }
}

#[test]
fn sql_binary_counts_once_under_the_same_fingerprint() {
    let f = fixture();
    let args = json!({"id":f.id,"sql":"SELECT k FROM t WHERE n = ?", "params":[1]}).to_string();
    f.ask("sql.meter", json!({"take":true}));
    let mut first = None;
    for op in ["sql.all", "sql.all.bin"] {
        let before = f.ask("sql.total", json!({}));
        let answer = f.shell.call_sync(op, args.as_bytes());
        assert_eq!(answer[0], if op == "sql.all" { b'{' } else { 0 });
        let after = f.ask("sql.total", json!({}));
        // The totals include concurrent tests.
        assert!(after["value"]["calls"].as_u64().unwrap() > before["value"]["calls"].as_u64().unwrap());
        assert!(after["value"]["us"].as_u64().unwrap() >= before["value"]["us"].as_u64().unwrap());
        let turn = f.ask("sql.turn", json!({"ms":60_000}));
        let meter = f.ask("sql.meter", json!({"take":true}));
        let entry = &meter["value"]["entries"][0];
        assert_eq!(entry["calls"], 1);
        assert_eq!(turn["value"]["top"][0]["calls"], 1);
        assert_eq!(turn["value"]["top"][0]["fp"], entry["fp"]);
        assert_eq!(turn["value"]["top"][0]["steps"], entry["steps"]);
        let counters = ["fp", "steps", "sorts", "fullscan", "autoindex"].map(|key| entry[key].clone());
        if let Some(previous) = first {
            assert_eq!(previous, counters);
        }
        first = Some(counters);
    }
}

#[test]
fn sql_exec_drains_incremental_vacuum_pages() {
    let f = fixture();
    assert_eq!(f.ask("sql.exec", json!({ "sql": "PRAGMA auto_vacuum = INCREMENTAL; VACUUM;" })), json!({ "value": null }));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA auto_vacuum" }))["value"], json!([[2]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA journal_mode" }))["value"], json!([["wal"]]));

    // Populate and delete enough rows to produce 500..=512 freelist pages (default 4 KB page size).
    assert_eq!(
        f.ask(
            "sql.exec",
            json!({
                "sql": "CREATE TABLE bloat (id INTEGER PRIMARY KEY, pad BLOB); \
                        INSERT INTO bloat (pad) \
                        WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 504) \
                        SELECT zeroblob(3500) FROM r; \
                        DELETE FROM bloat;"
            })
        ),
        json!({ "value": null })
    );
    let before = f.ask("sql.all", json!({ "sql": "PRAGMA freelist_count" }))["value"][0][0].as_i64().unwrap();
    assert!((500..=512).contains(&before), "expected 500..=512 freelist pages, got {before}");

    // Single `sql.exec` must drain all 256 pages, not stop after 1 page.
    assert_eq!(f.ask("sql.exec", json!({ "sql": "PRAGMA incremental_vacuum(256)" })), json!({ "value": null }));
    let after_one = f.ask("sql.all", json!({ "sql": "PRAGMA freelist_count" }))["value"][0][0].as_i64().unwrap();
    assert_eq!(after_one, before - 256, "before={before}, after_one={after_one}");

    // Inside a budgeted `sql.begin` / `sql.end(commit=true)` step, one more call drains all remaining pages.
    assert_eq!(f.ask("sql.begin", json!({ "budget": { "steps": 1_000_000 } })), json!({ "value": null }));
    assert_eq!(f.ask("sql.exec", json!({ "sql": "PRAGMA incremental_vacuum(256)" })), json!({ "value": null }));
    let end = f.ask("sql.end", json!({ "commit": true }));
    assert!(end["value"]["steps"].is_u64(), "{end}");
    let after_two = f.ask("sql.all", json!({ "sql": "PRAGMA freelist_count" }))["value"][0][0].as_i64().unwrap();
    assert_eq!(after_two, 0, "before={before}, after_one={after_one}, after_two={after_two}");
}

#[test]
fn sql_exec_batch_comments_nul_and_budget_preemption() {
    let f = fixture();
    assert_eq!(f.ask("sql.exec", json!({ "sql": "PRAGMA auto_vacuum = INCREMENTAL; VACUUM;" })), json!({ "value": null }));

    // Multi-statement batch combining DDL, DML and multi-row PRAGMA incremental_vacuum runs to completion.
    assert_eq!(
        f.ask(
            "sql.exec",
            json!({
                "sql": "CREATE TABLE batch_t (id INTEGER PRIMARY KEY, pad BLOB); \
                        INSERT INTO batch_t (pad) VALUES (zeroblob(3500)), (zeroblob(3500)), (zeroblob(3500)), (zeroblob(3500)); \
                        DELETE FROM batch_t; \
                        PRAGMA incremental_vacuum(16); \
                        INSERT INTO batch_t (pad) VALUES (X'0102');"
            })
        ),
        json!({ "value": null })
    );
    assert_eq!(f.ask("sql.all", json!({ "sql": "SELECT count(*) FROM batch_t" }))["value"], json!([[1]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA freelist_count" }))["value"], json!([[0]]));

    // Empty string, whitespace, and comment-only inputs succeed cleanly.
    for noop in ["", "   \n\t  ", "-- noop", "/* block */ -- noop\n"] {
        assert_eq!(f.ask("sql.exec", json!({ "sql": noop })), json!({ "value": null }), "noop={noop:?}");
    }

    // Interior NUL byte returns a structured error rather than panicking.
    let nul = f.ask("sql.exec", json!({ "sql": "SELECT 1\0; SELECT 2" }));
    assert!(nul["error"].is_string(), "{nul}");

    // Budgeted `sql.begin` running a multi-row `sql.exec` triggers preemption and rolls back cleanly.
    assert_eq!(f.ask("sql.begin", json!({ "budget": { "steps": 5_000 } })), json!({ "value": null }));
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k) VALUES ('in-exec-step')" }))["value"], 1);
    let out = f.ask("sql.exec", json!({ "sql": "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT x FROM r" }));
    assert_eq!(out["preempted"]["by"], "steps", "{out}");
    let end = f.ask("sql.end", json!({ "commit": true }));
    assert_eq!(end["value"]["preempted"]["by"], "steps", "{end}");
    assert_eq!(f.count(), 0);
    assert_eq!(f.ask("sql.inTransaction", json!({}))["value"], false);
}

#[test]
fn sql_open_applies_safety_pragmas() {
    let f = fixture();
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA journal_mode" }))["value"], json!([["wal"]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA synchronous" }))["value"], json!([[1]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA locking_mode" }))["value"], json!([["exclusive"]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA cache_size" }))["value"], json!([[-16384]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA wal_autocheckpoint" }))["value"], json!([[4000]]));
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA journal_size_limit" }))["value"], json!([[33554432]]));
    // SQLite reports temp_store = MEMORY as 2.
    assert_eq!(f.ask("sql.all", json!({ "sql": "PRAGMA temp_store" }))["value"], json!([[2]]));
}

#[test]
fn sql_meter_tracks_dirty_pages_and_commits_across_writes_and_reset() {
    let f = fixture();
    // Reset after fixture's CREATE TABLE.
    f.ask("sql.meter", json!({ "take": true }));
    let empty = f.ask("sql.meter", json!({}))["value"].clone();
    assert_eq!(empty["dirty_pages"], 0, "{empty}");
    assert_eq!(empty["cache_write"], 0, "{empty}");
    assert_eq!(empty["commits"], 0, "{empty}");

    // Read-only query produces neither dirty page writes nor commits.
    assert_eq!(f.ask("sql.all", json!({ "sql": "SELECT count(*) FROM t" }))["value"], json!([[0]]));
    let after_read = f.ask("sql.meter", json!({}))["value"].clone();
    assert_eq!(after_read["dirty_pages"], 0, "{after_read}");
    assert_eq!(after_read["commits"], 0, "{after_read}");

    // 3 autocommit inserts -> 3 commits and >0 dirty pages written.
    for i in 0..3 {
        assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k, n) VALUES (?, ?)", "params": [format!("a{i}"), i] }))["value"], 1);
    }
    let after_auto = f.ask("sql.meter", json!({}))["value"].clone();
    let auto_dirty = after_auto["dirty_pages"].as_u64().unwrap();
    assert!(auto_dirty > 0, "expected dirty_pages > 0 after autocommit writes: {after_auto}");
    assert_eq!(after_auto["cache_write"], auto_dirty, "{after_auto}");
    assert_eq!(after_auto["commits"], 3, "{after_auto}");
    let insert_entry = f.entry("INSERT INTO t (k, n) VALUES (?+)");
    assert_eq!(insert_entry["commits"], 3, "{insert_entry}");
    assert_eq!(insert_entry["dirty_pages"], auto_dirty, "{insert_entry}");
    assert_eq!(insert_entry["cache_write"], auto_dirty, "{insert_entry}");

    // One explicit transaction with many rows -> +1 commit and more dirty pages.
    assert_eq!(f.ask("sql.exec", json!({ "sql": "BEGIN IMMEDIATE" })), json!({ "value": null }));
    for i in 0..200 {
        assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k, n) VALUES (?, ?)", "params": [format!("tx{i:04}"), i] }))["value"], 1);
    }
    assert_eq!(f.ask("sql.exec", json!({ "sql": "COMMIT" })), json!({ "value": null }));
    let after_tx = f.ask("sql.meter", json!({}))["value"].clone();
    let tx_dirty = after_tx["dirty_pages"].as_u64().unwrap();
    assert!(tx_dirty > auto_dirty, "expected dirty_pages to grow after explicit commit: before={auto_dirty}, after={after_tx}");
    assert_eq!(after_tx["cache_write"], tx_dirty, "{after_tx}");
    assert_eq!(after_tx["commits"], 4, "{after_tx}");

    // Rolled-back transaction does not increment commits.
    assert_eq!(f.ask("sql.exec", json!({ "sql": "BEGIN IMMEDIATE" })), json!({ "value": null }));
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k, n) VALUES (?, ?)", "params": ["rb", 1] }))["value"], 1);
    assert_eq!(f.ask("sql.exec", json!({ "sql": "ROLLBACK" })), json!({ "value": null }));
    let after_rb = f.ask("sql.meter", json!({}))["value"].clone();
    assert_eq!(after_rb["commits"], 4, "{after_rb}");

    // Budgeted step commit (`sql.begin` / `sql.end { commit: true }`) increments both commits and dirty_pages.
    assert_eq!(f.ask("sql.begin", json!({ "budget": { "steps": 1_000_000 } })), json!({ "value": null }));
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k, n) VALUES (?, ?)", "params": ["step_ok", 1] }))["value"], 1);
    assert!(f.ask("sql.end", json!({ "commit": true }))["value"]["steps"].is_u64());
    let after_step = f.ask("sql.meter", json!({}))["value"].clone();
    let step_dirty = after_step["dirty_pages"].as_u64().unwrap();
    assert!(step_dirty > tx_dirty, "expected dirty_pages to grow after sql.end commit: before={tx_dirty}, after={after_step}");
    assert_eq!(after_step["commits"], 5, "{after_step}");

    // Budgeted step rollback does not increment commits.
    assert_eq!(f.ask("sql.begin", json!({ "budget": { "steps": 1_000_000 } })), json!({ "value": null }));
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k, n) VALUES (?, ?)", "params": ["step_rb", 1] }))["value"], 1);
    assert!(f.ask("sql.end", json!({ "commit": false }))["value"]["steps"].is_u64());
    assert_eq!(f.ask("sql.meter", json!({}))["value"]["commits"], 5);

    // `take: true` returns the accumulated counts and resets them to zero.
    let taken = f.ask("sql.meter", json!({ "take": true }))["value"].clone();
    assert_eq!(taken["commits"], 5, "{taken}");
    assert_eq!(taken["dirty_pages"], step_dirty, "{taken}");
    assert_eq!(taken["cache_write"], step_dirty, "{taken}");
    let after_take = f.ask("sql.meter", json!({}))["value"].clone();
    assert_eq!(after_take["commits"], 0, "{after_take}");
    assert_eq!(after_take["dirty_pages"], 0, "{after_take}");
    assert_eq!(after_take["cache_write"], 0, "{after_take}");

    // `reset: true` also resets cleanly after new writes, and closing a connection preserves counts until taken.
    assert_eq!(f.ask("sql.run", json!({ "sql": "INSERT INTO t (k, n) VALUES (?, ?)", "params": ["post_reset", 1] }))["value"], 1);
    assert_eq!(f.ask("sql.close", json!({})), json!({ "value": null }));
    let closed_taken = f.ask("sql.meter", json!({ "reset": true }))["value"].clone();
    assert_eq!(closed_taken["commits"], 1, "{closed_taken}");
    assert!(closed_taken["dirty_pages"].as_u64().unwrap() > 0, "{closed_taken}");
    assert_eq!(closed_taken["cache_write"], closed_taken["dirty_pages"], "{closed_taken}");
    let final_meter = f.ask("sql.meter", json!({}))["value"].clone();
    assert_eq!(final_meter["commits"], 0, "{final_meter}");
    assert_eq!(final_meter["dirty_pages"], 0, "{final_meter}");
}
