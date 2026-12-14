//! SQLite database operations (`sql.*` synchronous account/station databases and legacy `db.read` over `core.db`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::sql_meter::{BY_MS, BY_STEPS, BY_YIELD, Budget, ConnMeter, Cost, Gate, MeterSlot, Print, QuickMap, Sums, Waiting, TOTAL_CALLS, TOTAL_US, by_name, hex, turn_json};
use crate::{Answer, Done, Inner, err, id_of, str_of};

/// How long a statement on an account's database waits while another connection holds it.
pub(crate) const DB_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// How long an account's database is waited for as it is opened: as long as a statement, but none in a window of the
/// app's own (MBUI_WINDOW: a run started beside the app's, which holds them all as long as it runs). That run keeps
/// them in memory at once (the core's data.ts), where it waited 5 s for each and every one before: its window showed
/// nothing for 15 s (2026-10-29 用户: 独立窗口要等很久才显示内容).
pub(crate) fn open_wait() -> std::time::Duration {
    if std::env::var_os("MBUI_WINDOW").is_some_and(|w| !w.is_empty()) {
        std::time::Duration::ZERO
    } else {
        DB_WAIT
    }
}

/// The connection to `core.db`, opened on first use.
pub(crate) struct DbHandle {
    pub(crate) path: PathBuf,
    pub(crate) conn: Option<rusqlite::Connection>,
}

fn open_db(handle: &mut DbHandle) -> Result<&mut rusqlite::Connection, String> {
    if handle.conn.is_none() {
        let conn = rusqlite::Connection::open(&handle.path).map_err(err)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS records (tbl TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (tbl, key)) WITHOUT ROWID;",
        )
        .map_err(err)?;
        handle.conn = Some(conn);
    }
    Ok(handle.conn.as_mut().expect("opened above"))
}

/// A statement's parameters as SQLite takes them: numbers (whole ones as integers), text, null; bytes as an array.
fn sql_params(a: &Value) -> Vec<rusqlite::types::Value> {
    use rusqlite::types::Value as V;
    a.get("params")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|v| match v {
                    Value::Null => V::Null,
                    Value::Bool(b) => V::Integer(i64::from(*b)),
                    Value::Number(n) => n.as_i64().map(V::Integer).unwrap_or_else(|| V::Real(n.as_f64().unwrap_or(0.0))),
                    Value::String(s) => V::Text(s.clone()),
                    Value::Array(bytes) => V::Blob(bytes.iter().map(|b| b.as_u64().unwrap_or(0) as u8).collect()),
                    Value::Object(_) => V::Text(v.to_string()),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// How an `sql.*` call failed: SQLite's error (or the call's), a budget that ran out (`preempted`: what it wrote rolled
/// back), or a budget the host would not run (`refused`: it would have rolled back what another had written).
#[derive(Debug)]
pub(crate) enum SqlFail {
    Error(String),
    Preempted(Value),
    Refused(&'static str),
}

impl From<String> for SqlFail {
    fn from(e: String) -> SqlFail {
        SqlFail::Error(e)
    }
}

impl From<rusqlite::Error> for SqlFail {
    fn from(e: rusqlite::Error) -> SqlFail {
        SqlFail::Error(err(e))
    }
}

/// A step the core opened with `sql.begin`: its budget, armed on the connection till `sql.end`; or one that ran out,
/// rolled back, every statement after it answered as preempted till `sql.end` takes it (so nothing is written outside
/// the transaction the core meant it for).
enum Step {
    None,
    Open,
    Preempted(Value),
}

/// An account's database, or one attached: its connection (none once closed: a statement waited on as it closed
/// finds it so), the fingerprints of the statements it ran, and the step open on it.
pub(crate) struct Conn {
    conn: Option<rusqlite::Connection>,
    /// Each statement's fingerprint and its entry in `meter`, made as it is first run.
    prints: QuickMap<String, (Arc<Print>, MeterSlot)>,
    /// What its statements cost (the connection's own table, behind its own lock: `ConnMeter`).
    meter: Arc<Mutex<ConnMeter>>,
    step: Step,
    /// The budget gate, its progress handler installed as the first budget is armed.
    gate: Option<Arc<Gate>>,
    /// The connection's cache misses as last read (none yet).
    misses: Option<u64>,
    /// The connection's dirty page writes as last read (`SQLITE_DBSTATUS_CACHE_WRITE`).
    cache_writes: Option<u64>,
    /// Real SQLite commits observed by `commit_hook` since last drained into the meter.
    commits: Arc<AtomicU64>,
}

impl Conn {
    /// The gate, its handler installed on the connection the first time.
    fn gate(&mut self, waiting: &Arc<Waiting>) -> Arc<Gate> {
        if let Some(g) = &self.gate {
            return g.clone();
        }
        let g = Gate::new(waiting.clone());
        let looking = g.clone();
        if let Some(conn) = &self.conn {
            conn.progress_handler(Gate::EVERY, Some(move || looking.look()));
        }
        self.gate = Some(g.clone());
        g
    }

    /// The cache misses since they were last read.
    fn misses_since(&mut self) -> u64 {
        let now = self.conn.as_ref().map(cache_misses).unwrap_or(0);
        let since = now.saturating_sub(self.misses.unwrap_or(now));
        self.misses = Some(now);
        since
    }

    /// Dirty cache pages written since they were last read (`SQLITE_DBSTATUS_CACHE_WRITE`).
    fn cache_writes_since(&mut self) -> u64 {
        let now = self.conn.as_ref().map(cache_writes).unwrap_or(0);
        let since = now.saturating_sub(self.cache_writes.unwrap_or(now));
        self.cache_writes = Some(now);
        since
    }

    /// Real SQLite commits since they were last drained.
    fn commits_since(&self) -> u64 {
        self.commits.swap(0, Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(crate) fn conn_closed(&self) -> bool {
        self.conn.is_none()
    }
}

/// The meter turned off, for the benchmark alone (sql_tests.rs `sql_bench_meter_overhead`): no build but a test's has it.
#[cfg(test)]
pub(crate) static METER_OFF: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// A connection open: its file, the connection, and its meter (`Conn::meter`, here too so a reader of the sums takes it
/// without the connection's lock, never waiting on a statement).
pub(crate) type Open = (Option<PathBuf>, Arc<Mutex<Conn>>, Arc<Mutex<ConnMeter>>);

/// The connections by id. The map's lock is held only to find one; each connection has its own, held while a statement
/// runs on it, so a long statement on one never holds another (an iOS main thread waited 2 s on one, #10195).
pub(crate) type Sqls = Mutex<HashMap<u64, Open>>;

fn cache_misses(conn: &rusqlite::Connection) -> u64 {
    let (mut cur, mut hi) = (0, 0);
    // SAFETY: the handle is the open connection's, used on this thread under its lock.
    unsafe { rusqlite::ffi::sqlite3_db_status(conn.handle(), rusqlite::ffi::SQLITE_DBSTATUS_CACHE_MISS, &mut cur, &mut hi, 0) };
    cur.max(0) as u64
}

fn cache_writes(conn: &rusqlite::Connection) -> u64 {
    let (mut cur, mut hi) = (0, 0);
    // SAFETY: the handle is the open connection's, used on this thread under its lock.
    unsafe { rusqlite::ffi::sqlite3_db_status(conn.handle(), rusqlite::ffi::SQLITE_DBSTATUS_CACHE_WRITE, &mut cur, &mut hi, 0) };
    cur.max(0) as u64
}

/// Runs every statement in `sql` to completion, draining all `SQLITE_ROW`s.
/// `rusqlite::Connection::execute_batch` steps each statement only once, leaving multi-row pragmas
/// such as `PRAGMA incremental_vacuum(N)` stopped after a single page.
fn exec_all(conn: &rusqlite::Connection, sql: &str) -> rusqlite::Result<()> {
    let c_sql = std::ffi::CString::new(sql)?;
    let mut errmsg: *mut std::ffi::c_char = std::ptr::null_mut();
    // SAFETY: the handle is the open connection's, used on this thread under its lock; `c_sql` is
    // NUL-terminated for the call; any `errmsg` SQLite allocates is freed below.
    let rc = unsafe { rusqlite::ffi::sqlite3_exec(conn.handle(), c_sql.as_ptr(), None, std::ptr::null_mut(), &mut errmsg) };
    let msg = if errmsg.is_null() {
        None
    } else {
        // SAFETY: `errmsg` is a NUL-terminated string allocated by SQLite via `sqlite3_malloc`.
        let s = unsafe { std::ffi::CStr::from_ptr(errmsg) }.to_string_lossy().into_owned();
        unsafe { rusqlite::ffi::sqlite3_free(errmsg.cast()) };
        Some(s)
    };
    if rc == rusqlite::ffi::SQLITE_OK {
        return Ok(());
    }
    // SAFETY: the handle is still open and holds the extended error code of `sqlite3_exec`.
    let ext = unsafe { rusqlite::ffi::sqlite3_extended_errcode(conn.handle()) };
    let code = if ext != rusqlite::ffi::SQLITE_OK { ext } else { rc };
    Err(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), msg))
}

fn interrupted(e: &rusqlite::Error) -> bool {
    matches!(e, rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::OperationInterrupted)
}

fn costs_of(statement: &rusqlite::Statement<'_>) -> Cost {
    use rusqlite::StatementStatus as S;
    let n = |s| statement.reset_status(s).max(0) as u64;
    Cost { steps: n(S::VmStep), fullscan: n(S::FullscanStep), sorts: n(S::Sort), autoindex: n(S::AutoIndex), misses: 0, dirty_pages: 0, commits: 0, us: 0 }
}

fn row_values(row: &rusqlite::Row<'_>, columns: usize) -> rusqlite::Result<Value> {
    let mut values = Vec::with_capacity(columns);
    for i in 0..columns {
        values.push(match row.get_ref(i)? {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(v) => json!(v),
            rusqlite::types::ValueRef::Real(v) => json!(v),
            rusqlite::types::ValueRef::Text(v) => Value::String(String::from_utf8_lossy(v).into_owned()),
            rusqlite::types::ValueRef::Blob(v) => Value::Array(v.iter().map(|b| json!(b)).collect()),
        });
    }
    Ok(Value::Array(values))
}

// Native positional rows (pion/base/packages/sql): zero, u32 rows, u32 columns, then tagged
// cells in row order, all little-endian. Errors still start with the JSON envelope's '{'.
// Limit the frame to what fits in one Pion Bytes, before narrowing any length.
fn too_large() -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_TOOBIG), None)
}

pub(super) fn binary_cell(out: &mut Vec<u8>, cell: rusqlite::types::ValueRef<'_>) -> rusqlite::Result<()> {
    use rusqlite::types::ValueRef as V;
    const MAX: usize = i32::MAX as usize - 16;
    let append = |out: &mut Vec<u8>, tag: u8, bytes: &[u8]| -> rusqlite::Result<()> {
        let sized = tag == 3 || tag == 4;
        let header = if sized { 5 } else { 1 };
        if bytes.len() > MAX - header || out.len() > MAX - header - bytes.len() {
            return Err(too_large());
        }
        out.push(tag);
        if sized {
            out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        }
        out.extend_from_slice(bytes);
        Ok(())
    };
    match cell {
        V::Integer(n) => append(out, 1, &n.to_le_bytes()),
        V::Real(n) if n.is_finite() => append(out, 2, &n.to_le_bytes()),
        V::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(_) => append(out, 3, bytes),
            Err(_) => append(out, 3, String::from_utf8_lossy(bytes).as_bytes()),
        },
        V::Blob(bytes) => append(out, 4, bytes),
        V::Null | V::Real(_) => append(out, 0, &[]),
    }
}

impl Inner {
    pub(crate) async fn db_read(&self, a: &Value) -> Done {
        let (table, from, to) = (str_of(a, "table")?.to_string(), str_of(a, "from")?.to_string(), str_of(a, "to")?.to_string());
        let db = self.db.clone();
        self.disk(move || {
            let mut guard = db.lock().map_err(|_| "the database is gone".to_string())?;
            let conn = open_db(&mut guard)?;
            let mut query = conn.prepare_cached("SELECT key, value FROM records WHERE tbl = ?1 AND key >= ?2 AND key < ?3 ORDER BY key").map_err(err)?;
            let rows = query
                .query_map(rusqlite::params![table, from, to], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?)))
                .map_err(err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(err)?;
            let keys: Vec<&String> = rows.iter().map(|(k, _)| k).collect();
            let sizes: Vec<usize> = rows.iter().map(|(_, v)| v.len()).collect();
            let json = json!({ "keys": keys, "sizes": sizes });
            Ok(Answer::bytes(json, rows.iter().flat_map(|(_, v)| v.iter().copied()).collect()))
        })
        .await
    }


    /// Every open connection's meter (the map's lock held only to take them).
    fn meters(&self) -> Result<Vec<Arc<Mutex<ConnMeter>>>, String> {
        Ok(self.sqls.lock().map_err(|_| "the databases are gone".to_string())?.values().map(|e| e.2.clone()).collect())
    }

    fn conn_of(&self, id: u64) -> Result<Arc<Mutex<Conn>>, String> {
        self.sqls.lock().map_err(|_| "the databases are gone".to_string())?.get(&id).map(|e| e.1.clone()).ok_or_else(|| format!("no database {id}"))
    }

    fn keep_sql(&self, path: Option<PathBuf>, conn: rusqlite::Connection) -> Result<Value, SqlFail> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let meter = Arc::new(Mutex::new(ConnMeter::default()));
        let commits = Arc::new(AtomicU64::new(0));
        let hook_commits = commits.clone();
        conn.commit_hook(Some(move || {
            hook_commits.fetch_add(1, Ordering::Relaxed);
            false
        }));
        let initial_writes = cache_writes(&conn);
        let held = Arc::new(Mutex::new(Conn {
            conn: Some(conn),
            prints: QuickMap::default(),
            meter: meter.clone(),
            step: Step::None,
            gate: None,
            misses: None,
            cache_writes: Some(initial_writes),
            commits,
        }));
        let mut sqls = self.sqls.lock().map_err(|_| "the databases are gone".to_string())?;
        sqls.insert(id, (path, held, meter));
        self.sqls_count.store(sqls.len(), Ordering::Release);
        Ok(json!({ "id": id }))
    }

    /// Closes the connections given, each once the statement running on it (on another thread) has ended, what its
    /// statements cost kept for the next take (`closed`).
    fn close_all(&self, list: Vec<Open>) {
        for (_, c, meter) in list {
            let mut c = c.lock().unwrap_or_else(|p| p.into_inner());
            let dirty_pages = c.cache_writes_since();
            let commits = c.commits_since();
            if dirty_pages > 0 || commits > 0 {
                meter.lock().unwrap_or_else(|p| p.into_inner()).record_writes(dirty_pages, commits);
            }
            c.conn = None;
            c.prints.clear();
            let mut sums = Sums::default();
            meter.lock().unwrap_or_else(|p| p.into_inner()).collect(&mut sums, true);
            self.closed.lock().unwrap_or_else(|p| p.into_inner()).absorb(sums);
        }
    }

    /// An account's database: opened, a statement run (under a budget, when given), its rows, closed, its file
    /// removed; a step opened and ended (`sql.begin`, `sql.end`); what the statements cost (`sql.meter`, `sql.turn`).
    pub(crate) fn sql(&self, op: &str, a: &Value) -> Result<Value, SqlFail> {
        match op {
            "sql.open" => {
                let name = str_of(a, "name")?;
                let (path, conn) = if name == ":memory:" {
                    (None, rusqlite::Connection::open_in_memory().map_err(err)?)
                } else {
                    if name.contains('/') || name.contains('\\') || name.starts_with('.') {
                        return Err(format!("not a database name: {name}").into());
                    }
                    let dir = self.dir.join("databases");
                    std::fs::create_dir_all(&dir).map_err(err)?;
                    let path = dir.join(format!("{name}.db"));
                    (Some(path.clone()), rusqlite::Connection::open(&path).map_err(err)?)
                };
                conn.busy_timeout(self.open_wait).map_err(err)?;
                conn.set_prepared_statement_cache_capacity(256);
                // One process at a time: another one finds it busy.
                conn.execute_batch(
                    "PRAGMA locking_mode = EXCLUSIVE; \
                     PRAGMA journal_mode = WAL; \
                     PRAGMA synchronous = NORMAL; \
                     PRAGMA cache_size = -16384; \
                     PRAGMA wal_autocheckpoint = 4000; \
                     PRAGMA journal_size_limit = 33554432; \
                     PRAGMA temp_store = MEMORY;",
                )
                .map_err(err)?;
                conn.busy_timeout(DB_WAIT).map_err(err)?;
                self.keep_sql(path, conn)
            }
            // A database another process keeps (the station's, by its path) and writes as well: never made here (but with
            // `create`), never held for this process alone, waited for `wait` ms when it is busy.
            "sql.attach" => {
                let path = PathBuf::from(str_of(a, "path")?);
                let wait = a.get("wait").and_then(Value::as_u64).unwrap_or(0);
                let mut flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX | rusqlite::OpenFlags::SQLITE_OPEN_URI;
                // `create`: one of the program's own, made where it is not (station/mb src/replica's export.db).
                if a.get("create").and_then(Value::as_bool).unwrap_or(false) {
                    flags |= rusqlite::OpenFlags::SQLITE_OPEN_CREATE;
                }
                let conn = rusqlite::Connection::open_with_flags(&path, flags).map_err(err)?;
                conn.busy_timeout(std::time::Duration::from_millis(wait)).map_err(err)?;
                conn.set_prepared_statement_cache_capacity(256);
                conn.execute_batch("PRAGMA synchronous = NORMAL;").map_err(err)?;
                self.keep_sql(None, conn)
            }
            "sql.delete" => {
                let name = str_of(a, "name")?;
                let path = self.dir.join("databases").join(format!("{name}.db"));
                let gone: Vec<Open> = {
                    let mut sqls = self.sqls.lock().map_err(|_| "the databases are gone".to_string())?;
                    let ids: Vec<u64> = sqls.iter().filter(|(_, (p, _, _))| p.as_ref() == Some(&path)).map(|(id, _)| *id).collect();
                    let gone = ids.iter().filter_map(|id| sqls.remove(id)).collect();
                    self.sqls_count.store(sqls.len(), Ordering::Release);
                    gone
                };
                self.close_all(gone);
                for end in ["", "-wal", "-shm", "-journal"] {
                    let file = PathBuf::from(format!("{}{end}", path.display()));
                    match std::fs::remove_file(&file) {
                        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(err(e).into()),
                        _ => {}
                    }
                }
                Ok(Value::Null)
            }
            // What the statements cost since last taken (`take`), each fingerprint's sums; `strict` (steps, 0 none):
            // every statement outside a step over that many fails (a test's); `waiting`: a test's app waiting.
            "sql.meter" => {
                if let Some(steps) = a.get("strict") {
                    self.strict.store(steps.as_u64().unwrap_or(0), Ordering::Release);
                }
                if let Some(on) = a.get("waiting").and_then(Value::as_bool) {
                    self.waiting.set_own(on);
                }
                let take = a.get("take").and_then(Value::as_bool).unwrap_or(false)
                    || a.get("reset").and_then(Value::as_bool).unwrap_or(false);
                // (each connection's own table in turn, then the closed ones': no statement is waited on)
                let mut sums = Sums::default();
                for meter in self.meters()? {
                    meter.lock().unwrap_or_else(|p| p.into_inner()).collect(&mut sums, take);
                }
                let mut closed = self.closed.lock().map_err(|_| "the meter is gone".to_string())?;
                sums.add_all(&closed);
                if take {
                    *closed = Sums::default();
                }
                Ok(sums.json())
            }
            // Every statement run so far and the µs they took, only ever growing (a turn of the core's, as it begins and
            // as it ends).
            "sql.total" => Ok(json!({ "calls": TOTAL_CALLS.load(Ordering::Relaxed), "us": TOTAL_US.load(Ordering::Relaxed) })),
            // The statements of the most steps among those that ended in the last `ms` (a turn of the core's that held
            // it long, asked as it ends).
            "sql.turn" => {
                let ms = a.get("ms").and_then(Value::as_u64).unwrap_or(0);
                let now = Instant::now();
                let since = now.checked_sub(Duration::from_millis(ms)).unwrap_or(now);
                // (every connection's: a turn of the core's reads several accounts' databases)
                let mut by = QuickMap::default();
                let mut lost = false;
                for meter in self.meters()? {
                    lost |= meter.lock().unwrap_or_else(|p| p.into_inner()).turn(since, &mut by);
                }
                Ok(turn_json(by, 3, lost))
            }
            _ => {
                let id = id_of(a)?;
                if op == "sql.close" {
                    let gone = {
                        let mut sqls = self.sqls.lock().map_err(|_| "the databases are gone".to_string())?;
                        let gone = sqls.remove(&id);
                        self.sqls_count.store(sqls.len(), Ordering::Release);
                        gone
                    };
                    self.close_all(gone.into_iter().collect());
                    return Ok(Value::Null);
                }
                self.with_conn(id, |c| match op {
                    // Whether a transaction is open on it (node:sqlite's `isTransaction`: station/src/vault/schema-install.ts).
                    "sql.inTransaction" => Ok(json!(!c.conn.as_ref().expect("open").is_autocommit())),
                    "sql.begin" => self.begin(c, a),
                    "sql.end" => self.end(c, a),
                    "sql.exec" | "sql.run" | "sql.all" => self.statement(c, op, a, None),
                    _ => Err(format!("no operation {op}").into()),
                })
            }
        }
    }

    fn with_conn<T>(&self, id: u64, run: impl FnOnce(&mut Conn) -> Result<T, SqlFail>) -> Result<T, SqlFail> {
        let held = self.conn_of(id)?;
        let mut c = held.lock().map_err(|_| "the database is gone".to_string())?;
        if c.conn.is_none() {
            return Err(format!("no database {id}").into());
        }
        run(&mut c)
    }

    pub(crate) fn sql_all_bin(&self, a: &Value) -> Result<Vec<u8>, SqlFail> {
        if a.get("named").and_then(Value::as_bool) == Some(true) {
            return Err(SqlFail::Refused("named"));
        }
        let mut frame = Vec::new();
        self.with_conn(id_of(a)?, |c| self.statement(c, "sql.all", a, Some(&mut frame)))?;
        Ok(frame)
    }

    /// `sql.begin {id, budget}`: a step of the core's own, `BEGIN IMMEDIATE` with its budget armed till `sql.end`;
    /// refused while a transaction another opened is pending (a burst of the core's waiting for its commit), which an
    /// interrupted write would roll back with it. A budget bounds the steps SQLite runs, not a wait for another's lock:
    /// an account's database is opened alone (EXCLUSIVE), but on one `sql.attach` opened (another process writes it
    /// too) a step waits for that process's lock as long as its busy timeout says, its budget aside.
    fn begin(&self, c: &mut Conn, a: &Value) -> Result<Value, SqlFail> {
        if !matches!(c.step, Step::None) {
            return Err(SqlFail::Refused("step_open"));
        }
        if !c.conn.as_ref().expect("open").is_autocommit() {
            return Err(SqlFail::Refused("in_transaction"));
        }
        let gate = c.gate(&self.waiting);
        let started = Instant::now();
        let budget = Budget::of(a).unwrap_or_default();
        // A step whose budget is spent as it begins runs no BEGIN and is out at once, as on every host: spent is no
        // steps left, its time already out (`ms: 0`), or giving way with the app's messages already waiting.
        let spent = if budget.steps == Some(0) {
            Some(BY_STEPS)
        } else if budget.deadline.is_some_and(|d| d <= Instant::now()) {
            Some(BY_MS)
        } else if budget.give_way && self.waiting.now() {
            Some(BY_YIELD)
        } else {
            None
        };
        if let Some(by) = spent {
            return Err(SqlFail::Preempted(json!({ "by": by_name(by), "steps": 0, "ms": 0, "fp": "" })));
        }
        gate.arm(&budget);
        if let Err(e) = c.conn.as_ref().expect("open").execute_batch("BEGIN IMMEDIATE") {
            gate.disarm();
            // (its own budget stopping the BEGIN is the step out of it)
            if interrupted(&e) && gate.by() != 0 {
                return Err(SqlFail::Preempted(json!({ "by": by_name(gate.by()), "steps": gate.steps(), "ms": started.elapsed().as_millis() as u64, "fp": "" })));
            }
            return Err(e.into());
        }
        c.step = Step::Open;
        Ok(Value::Null)
    }

    /// `sql.end {id, commit}`: the step committed (or rolled back) and its budget let go: {steps} it took; or, when it
    /// ran out, {preempted} as it was told.
    fn end(&self, c: &mut Conn, a: &Value) -> Result<Value, SqlFail> {
        match std::mem::replace(&mut c.step, Step::None) {
            Step::None => Err("no step open".to_string().into()),
            Step::Preempted(p) => Ok(json!({ "preempted": p })),
            Step::Open => {
                let gate = c.gate.clone().expect("armed as the step began");
                gate.disarm();
                let commit = a.get("commit").and_then(Value::as_bool).unwrap_or(false);
                let res = {
                    let conn = c.conn.as_ref().expect("open");
                    if conn.is_autocommit() {
                        Ok(())
                    } else if let Err(e) = conn.execute_batch(if commit { "COMMIT" } else { "ROLLBACK" }) {
                        if !conn.is_autocommit() {
                            let _ = conn.execute_batch("ROLLBACK");
                        }
                        Err(e)
                    } else {
                        Ok(())
                    }
                };
                let dirty_pages = c.cache_writes_since();
                let commits = c.commits_since();
                if dirty_pages > 0 || commits > 0 {
                    c.meter.lock().unwrap_or_else(|p| p.into_inner()).record_writes(dirty_pages, commits);
                }
                res?;
                Ok(json!({ "steps": gate.steps() }))
            }
        }
    }

    /// A statement run as before the meter (the benchmark's baseline).
    #[cfg(test)]
    fn unmetered(conn: &rusqlite::Connection, op: &str, sql: &str, a: &Value) -> Result<Value, SqlFail> {
        match op {
            "sql.exec" => {
                exec_all(conn, sql)?;
                Ok(Value::Null)
            }
            "sql.run" => Ok(json!(conn.prepare_cached(sql)?.execute(rusqlite::params_from_iter(sql_params(a)))?)),
            _ => {
                let mut statement = conn.prepare_cached(sql)?;
                let columns = statement.column_count();
                let mut rows = statement.query(rusqlite::params_from_iter(sql_params(a)))?;
                let mut out = Vec::new();
                while let Some(row) = rows.next()? {
                    out.push(row_values(row, columns)?);
                }
                Ok(Value::Array(out))
            }
        }
    }

    /// `sql.exec`, `sql.run` or `sql.all`, measured; under its `budget`, or the step's, or a test's `strict` ceiling.
    fn statement(&self, c: &mut Conn, op: &str, a: &Value, binary: Option<&mut Vec<u8>>) -> Result<Value, SqlFail> {
        let sql = str_of(a, "sql")?;
        if let Step::Preempted(p) = &c.step {
            return Err(SqlFail::Preempted(p.clone()));
        }
        let stepping = matches!(c.step, Step::Open);
        let own = Budget::of(a);
        if own.is_some() && stepping {
            return Err(SqlFail::Refused("step_open"));
        }
        let (print, entry) = match c.prints.get(sql) {
            Some(p) => p.clone(),
            None => {
                let p = Arc::new(Print::of(sql));
                let entry = c.meter.lock().unwrap_or_else(|p| p.into_inner()).entry(&p);
                if c.prints.len() >= 1024 {
                    c.prints.clear();
                }
                c.prints.insert(sql.to_string(), (p.clone(), entry));
                (p, entry)
            }
        };
        let strict = self.strict.load(Ordering::Acquire);
        // A budget of the call's own, or the test's ceiling, armed for this statement alone; a step's is armed already.
        let arming = match own {
            Some(b) => Some(b),
            None if strict > 0 && !stepping => Some(Budget { steps: Some(strict), ..Budget::default() }),
            None => None,
        };
        let gate = if arming.is_some() || stepping { Some(c.gate(&self.waiting)) } else { None };
        if c.misses.is_none() {
            c.misses_since();
        }
        let conn = c.conn.as_ref().expect("open");
        if own.is_some() && print.multi {
            return Err(SqlFail::Refused("multiple_statements"));
        }
        if own.is_some() && !conn.is_autocommit() {
            // Inside another's transaction a budget is run only on a statement that reads alone: SQLite rolls the whole
            // transaction back when a write is interrupted, never when a read is.
            if op == "sql.exec" {
                return Err(SqlFail::Refused("in_transaction"));
            }
            let statement = conn.prepare_cached(sql)?;
            if !(statement.readonly() && print.is_select()) {
                return Err(SqlFail::Refused("in_transaction"));
            }
        }
        if let (Some(b), Some(g)) = (&arming, &gate) {
            g.arm(b);
        }
        #[cfg(test)]
        if binary.is_none() && arming.is_none() && !stepping && METER_OFF.load(Ordering::Relaxed) {
            return Self::unmetered(conn, op, sql, a);
        }
        let started = Instant::now();
        // (its counters read as it ends, whether it ended well or not: a statement interrupted is counted too)
        let mut cost = Cost::default();
        let ran: Result<Value, rusqlite::Error> = (|| match op {
            "sql.exec" => {
                exec_all(conn, sql)?;
                Ok(Value::Null)
            }
            "sql.run" => {
                let mut statement = conn.prepare_cached(sql)?;
                let n = statement.execute(rusqlite::params_from_iter(sql_params(a)));
                cost = costs_of(&statement);
                Ok(json!(n?))
            }
            _ => {
                let mut statement = conn.prepare_cached(sql)?;
                let columns = statement.column_count();
                // `named`: the columns' names beside the rows ({columns, rows}), as the station's reads give them.
                let names: Option<Vec<String>> = a.get("named").and_then(Value::as_bool).unwrap_or(false).then(|| statement.column_names().into_iter().map(String::from).collect());
                let mut out = Vec::new();
                let read = (|| {
                    let mut rows = statement.query(rusqlite::params_from_iter(sql_params(a)))?;
                    if let Some(frame) = binary {
                        frame.extend_from_slice(&[0; 5]);
                        frame.extend_from_slice(&(columns as u32).to_le_bytes());
                        let mut count = 0u32;
                        while let Some(row) = rows.next()? {
                            count = count.checked_add(1).ok_or_else(too_large)?;
                            for i in 0..columns {
                                binary_cell(frame, row.get_ref(i)?)?;
                            }
                        }
                        frame[1..5].copy_from_slice(&count.to_le_bytes());
                    } else {
                        while let Some(row) = rows.next()? {
                            out.push(row_values(row, columns)?);
                        }
                    }
                    Ok::<(), rusqlite::Error>(())
                })();
                cost = costs_of(&statement);
                read?;
                Ok(match names {
                    Some(columns) => json!({ "columns": columns, "rows": out }),
                    None => Value::Array(out),
                })
            }
        })();
        let ended = Instant::now();
        let us = ended.duration_since(started).as_micros() as u64;
        if arming.is_some()
            && let Some(g) = &gate
        {
            g.disarm();
        }
        cost.us = us;
        if op == "sql.exec" || ran.is_err() {
            // exec_all's statements are SQLite's own to finalize: their steps as the progress handler saw them
            cost.steps = cost.steps.max(gate.as_ref().map(|g| g.steps()).unwrap_or(0));
        }
        let by = match &ran {
            Err(e) if interrupted(e) => gate.as_ref().map(|g| g.by()).unwrap_or(0),
            _ => 0,
        };
        cost.misses = c.misses_since();
        cost.dirty_pages = c.cache_writes_since();
        cost.commits = c.commits_since();
        // (this connection's own table: a lock no other connection's statements take)
        let counted = c.meter.lock().unwrap_or_else(|p| p.into_inner()).count(&print, entry, &cost, by != 0, ended);
        if counted != entry
            && let Some(kept) = c.prints.get_mut(sql)
        {
            kept.1 = counted;
        }
        if by == 0 {
            return ran.map_err(Into::into);
        }
        let out = gate.expect("ran out of an armed gate");
        let conn = c.conn.as_ref().expect("open");
        if own.is_none() && !stepping {
            return Err(SqlFail::Error(format!("over the test budget of {strict} steps: {} {}", hex(print.hash), print.text)));
        }
        let told = json!({ "by": by_name(by), "steps": out.steps(), "ms": us / 1000, "fp": hex(print.hash) });
        if stepping {
            // the step's transaction rolled back whole, and every statement after it refused till `sql.end`
            out.disarm();
            if !conn.is_autocommit() {
                let _ = conn.execute_batch("ROLLBACK");
            }
            c.step = Step::Preempted(told.clone());
        }
        Err(SqlFail::Preempted(told))
    }
}
