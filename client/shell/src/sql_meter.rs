//! What each statement on an account's database cost, and the budgets a statement or a step may run under.
//!
//! Every statement is measured (SQLite's own counters: VM steps, steps of full scans, sorts, automatic indexes, page
//! cache misses; and its time), summed by its SQL's fingerprint: its text with every literal and parameter made a `?`
//! (never a value it was given), so what is told of it is the program's own SQL alone. The same fingerprint is made
//! by the web's host (client/core-ts/src/hosts/sql-meter.ts) and the station's (pion/station/packages/sql_db
//! meter.pion), held to the same vectors (tests/sql_fingerprints.json).
//!
//! A budget (`{steps?, ms?, yield?}`) is checked by SQLite's progress handler (`Gate`, a connection's from its first
//! budget on): a statement over it is interrupted (SQLITE_INTERRUPT) and answered `preempted`, and what it wrote
//! rolled back.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicPtr, AtomicU8, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// A hasher for the meter's maps, whose keys are a hash already (`u64`) or a statement's text: a few multiplies a
/// word, where the standard one costs a statement more than its counters.
#[derive(Default, Clone, Copy)]
pub(crate) struct Quick(u64);

impl std::hash::Hasher for Quick {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        let mut chunks = bytes.chunks_exact(8);
        for c in &mut chunks {
            self.0 = (self.0.rotate_left(5) ^ u64::from_le_bytes(c.try_into().unwrap())).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
        }
        for &b in chunks.remainder() {
            self.0 = (self.0.rotate_left(5) ^ u64::from(b)).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
        }
    }
    fn write_u64(&mut self, n: u64) {
        self.0 = (self.0.rotate_left(5) ^ n).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
    }
}

pub(crate) type QuickMap<K, V> = HashMap<K, V, std::hash::BuildHasherDefault<Quick>>;

/// The VM steps between two looks at a budget: a look reads the clock and a word, ~30 ns against ~1000 steps' few µs.
const EVERY: u64 = 1000;
/// Fingerprints kept apart in a meter; past them a statement counts in `other`.
const ENTRIES_MOST: usize = 512;
/// Every statement this process's connections ran and the µs they took, only ever growing (`sql.total`): a turn of the
/// core's takes them as it begins and as it ends, so what it ran is known however many ran (the ring below keeps 1,024).
pub(crate) static TOTAL_CALLS: AtomicU64 = AtomicU64::new(0);
pub(crate) static TOTAL_US: AtomicU64 = AtomicU64::new(0);

/// The statements remembered for `sql.turn` (the last ones run, by when each ended).
const RECENT_MOST: usize = 1024;
/// The longest text kept of a fingerprint (its hash is of the whole).
const TEXT_MOST: usize = 300;
/// Buckets of a fingerprint's times: under 1 ms, under 2, 4, … 1024 ms, and the rest.
const BUCKETS: usize = 12;

/// `sql` as its fingerprint reads it: comments and runs of white space gone (one space kept where there was any), each
/// string, number, blob and positional parameter a `?`, a list of them `?+`, a list of groups of them `(?)+` / `(?+)+`.
pub(crate) fn normalize(sql: &str) -> String {
    let b = sql.as_bytes();
    let n = b.len();
    // Each token, and whether white space came before it.
    let mut out: Vec<(String, bool)> = Vec::new();
    let mut space = false;
    let mut i = 0;
    let is_ident_start = |c: u8| c.is_ascii_alphabetic() || c == b'_' || c >= 0x80;
    let is_ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80;
    while i < n {
        let c = b[i];
        if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' || c == 0x0b || c == 0x0c {
            space = true;
            i += 1;
            continue;
        }
        if c == b'-' && i + 1 < n && b[i + 1] == b'-' {
            while i < n && b[i] != b'\n' {
                i += 1;
            }
            space = true;
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'*' {
            i += 2;
            while i < n && !(b[i] == b'*' && i + 1 < n && b[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(n);
            space = true;
            continue;
        }
        let token: String;
        let mut literal = false;
        if c == b'\'' {
            i += 1;
            while i < n {
                if b[i] == b'\'' {
                    if i + 1 < n && b[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            token = "?".into();
            literal = true;
        } else if c == b'"' || c == b'`' || c == b'[' {
            let close = if c == b'[' { b']' } else { c };
            let start = i;
            i += 1;
            while i < n {
                if b[i] == close {
                    if close != b']' && i + 1 < n && b[i + 1] == close {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            token = String::from_utf8_lossy(&b[start..i]).into_owned();
        } else if c.is_ascii_digit() {
            while i < n {
                let d = b[i];
                if (d == b'e' || d == b'E') && i + 2 < n && (b[i + 1] == b'+' || b[i + 1] == b'-') && b[i + 2].is_ascii_digit() {
                    i += 2;
                    continue;
                }
                if d.is_ascii_alphanumeric() || d == b'_' || d == b'.' {
                    i += 1;
                    continue;
                }
                break;
            }
            token = "?".into();
            literal = true;
        } else if c == b'?' {
            i += 1;
            while i < n && b[i].is_ascii_digit() {
                i += 1;
            }
            token = "?".into();
            literal = true;
        } else if is_ident_start(c) || ((c == b':' || c == b'@' || c == b'$') && i + 1 < n && is_ident_start(b[i + 1])) {
            let start = i;
            i += 1;
            while i < n && is_ident(b[i]) {
                i += 1;
            }
            token = String::from_utf8_lossy(&b[start..i]).into_owned();
        } else {
            i += 1;
            token = (c as char).to_string();
        }
        let before = space;
        space = false;
        if literal {
            // `?, ?` → `?+`
            let k = out.len();
            if k >= 2 && out[k - 1].0 == "," && (out[k - 2].0 == "?" || out[k - 2].0 == "?+") {
                out.pop();
                out[k - 2].0 = "?+".into();
                continue;
            }
            out.push(("?".into(), before));
            continue;
        }
        if token == ")" {
            let k = out.len();
            if k >= 2 && out[k - 2].0 == "(" && (out[k - 1].0 == "?" || out[k - 1].0 == "?+") {
                // `( ? )` → `(?)`, and `(?), (?)` → `(?)+`
                let group = format!("({})", out[k - 1].0);
                let at = out[k - 2].1;
                out.truncate(k - 2);
                let m = out.len();
                if m >= 2 && out[m - 1].0 == "," && (out[m - 2].0 == group || out[m - 2].0 == format!("{group}+")) {
                    out.pop();
                    out[m - 2].0 = format!("{group}+");
                    continue;
                }
                out.push((group, at));
                continue;
            }
        }
        out.push((token, before));
    }
    let mut s = String::with_capacity(sql.len());
    for (k, (t, sp)) in out.iter().enumerate() {
        if *sp && k > 0 {
            s.push(' ');
        }
        s.push_str(t);
    }
    s
}

/// 64-bit FNV-1a of `text`'s UTF-8.
pub(crate) fn fnv1a(text: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &c in text.as_bytes() {
        h ^= u64::from(c);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// A statement's fingerprint: its hash (16 hex digits) and its normalized text, cut at TEXT_MOST bytes.
#[derive(Debug)]
pub(crate) struct Print {
    pub(crate) hash: u64,
    pub(crate) text: Arc<str>,
    /// More than one statement (a `;` with anything after it, outside a literal): never run under a budget, as SQLite
    /// would prepare the first alone.
    pub(crate) multi: bool,
}

impl Print {
    pub(crate) fn of(sql: &str) -> Print {
        let norm = normalize(sql);
        let hash = fnv1a(&norm);
        let mut cut = norm.len().min(TEXT_MOST);
        while !norm.is_char_boundary(cut) {
            cut -= 1;
        }
        let multi = norm.trim_end_matches([';', ' ']).contains(';');
        Print { hash, text: Arc::from(&norm[..cut]), multi }
    }

    /// Whether it reads alone, by its words (what the host lets run under a budget inside another's transaction, beside
    /// SQLite's `stmt_readonly`, which is true too of BEGIN, COMMIT, SAVEPOINT, ATTACH and some PRAGMAs).
    pub(crate) fn is_select(&self) -> bool {
        let head = self.text.split([' ', '(']).next().unwrap_or("");
        head.eq_ignore_ascii_case("SELECT") || head.eq_ignore_ascii_case("WITH")
    }
}

pub(crate) fn hex(hash: u64) -> String {
    format!("{hash:016x}")
}

/// What one statement cost.
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct Cost {
    pub(crate) steps: u64,
    pub(crate) fullscan: u64,
    pub(crate) sorts: u64,
    pub(crate) autoindex: u64,
    pub(crate) misses: u64,
    pub(crate) dirty_pages: u64,
    pub(crate) commits: u64,
    pub(crate) us: u64,
}

#[derive(Default, Clone)]
struct Entry {
    hash: u64,
    text: Option<Arc<str>>,
    calls: u64,
    steps: u64,
    steps_max: u64,
    fullscan: u64,
    sorts: u64,
    autoindex: u64,
    misses: u64,
    dirty_pages: u64,
    commits: u64,
    us: u64,
    us_max: u64,
    preempted: u64,
    hist: [u64; BUCKETS],
}

impl Entry {
    fn add(&mut self, cost: &Cost, preempted: bool) {
        self.calls += 1;
        self.steps += cost.steps;
        self.steps_max = self.steps_max.max(cost.steps);
        self.fullscan += cost.fullscan;
        self.sorts += cost.sorts;
        self.autoindex += cost.autoindex;
        self.misses += cost.misses;
        self.dirty_pages += cost.dirty_pages;
        self.commits += cost.commits;
        self.us += cost.us;
        self.us_max = self.us_max.max(cost.us);
        self.preempted += u64::from(preempted);
        let ms = cost.us / 1000;
        let bucket = if ms == 0 { 0 } else { (64 - ms.leading_zeros() as usize).min(BUCKETS - 1) };
        self.hist[bucket] += 1;
    }

    fn merge(&mut self, e: &Entry) {
        self.calls += e.calls;
        self.steps += e.steps;
        self.steps_max = self.steps_max.max(e.steps_max);
        self.fullscan += e.fullscan;
        self.sorts += e.sorts;
        self.autoindex += e.autoindex;
        self.misses += e.misses;
        self.dirty_pages += e.dirty_pages;
        self.commits += e.commits;
        self.us += e.us;
        self.us_max = self.us_max.max(e.us_max);
        self.preempted += e.preempted;
        for (a, b) in self.hist.iter_mut().zip(e.hist) {
            *a += b;
        }
    }

    fn json(&self, named: bool) -> Value {
        let mut v = json!({
            "calls": self.calls, "steps": self.steps, "stepsMax": self.steps_max, "fullscan": self.fullscan,
            "sorts": self.sorts, "autoindex": self.autoindex, "misses": self.misses,
            "dirty_pages": self.dirty_pages, "cache_write": self.dirty_pages, "commits": self.commits,
            "us": self.us, "usMax": self.us_max,
            "preempted": self.preempted, "hist": self.hist.to_vec(),
        });
        if named {
            v["fp"] = json!(hex(self.hash));
            v["text"] = json!(self.text.as_deref().unwrap_or(""));
        }
        v
    }
}

/// One of the last statements run on a connection: when it ended, its entry (or, its table spilled since, its
/// fingerprint and text of its own), its steps and µs.
#[derive(Clone)]
struct Recent {
    ended: Option<Instant>,
    entry: u32,
    own: Option<(u64, Arc<str>)>,
    steps: u64,
    us: u64,
}

const NO_RECENT: Recent = Recent { ended: None, entry: 0, own: None, steps: 0, us: 0 };

/// What a connection's statements cost, by fingerprint, since they were last taken, and its last statements: the
/// connection's own, behind a lock of its own (never the lock its statements run under, never another connection's),
/// so a statement takes nothing another connection's take, and a reader of the sums (`sql.meter`, `sql.turn`) waits
/// on no statement. A statement names its entry by index (`entry`) and counts with no lookup; a take empties the table
/// and the last statements and begins a generation, so the ENTRIES_MOST fingerprints bound each take, not the
/// connection's life, and an index of a generation before is looked up again once (`count`). A table full where
/// nobody takes it (`sql.turn` alone asked) spills (`spill`): a new fingerprint always has its entry, and the last
/// statements always say theirs.
pub(crate) struct ConnMeter {
    generation: u32,
    entries: Vec<Entry>,
    by_hash: QuickMap<u64, u32>,
    other: Entry,
    ring: Vec<Recent>,
    next: usize,
    dirty_pages: u64,
    commits: u64,
}

impl Default for ConnMeter {
    fn default() -> ConnMeter {
        ConnMeter {
            generation: 0,
            entries: Vec::new(),
            by_hash: QuickMap::default(),
            other: Entry::default(),
            ring: vec![NO_RECENT; RECENT_MOST],
            next: 0,
            dirty_pages: 0,
            commits: 0,
        }
    }
}

/// Where a statement's sums go in its connection's table: the generation (`ConnMeter::collect`'s takes) and the index.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct MeterSlot {
    generation: u32,
    index: u32,
}

/// The index `other` is counted at (past ENTRIES_MOST fingerprints).
const OTHER: u32 = u32::MAX;

impl ConnMeter {
    /// `print`'s entry, made where it is not (a full table spilled first): this generation's and its index.
    pub(crate) fn entry(&mut self, print: &Print) -> MeterSlot {
        if !self.by_hash.contains_key(&print.hash) && self.entries.len() >= ENTRIES_MOST {
            self.spill();
        }
        let index = match self.by_hash.get(&print.hash) {
            Some(&i) => i,
            None => {
                let i = self.entries.len() as u32;
                self.entries.push(Entry { hash: print.hash, text: Some(print.text.clone()), ..Entry::default() });
                self.by_hash.insert(print.hash, i);
                i
            }
        };
        MeterSlot { generation: self.generation, index }
    }

    /// A statement of `print` counted at `slot` (its entry as last looked up, made again where a take has begun a
    /// generation since): the slot it was counted at.
    pub(crate) fn count(&mut self, print: &Print, slot: MeterSlot, cost: &Cost, preempted: bool, ended: Instant) -> MeterSlot {
        TOTAL_CALLS.fetch_add(1, Ordering::Relaxed);
        TOTAL_US.fetch_add(cost.us, Ordering::Relaxed);
        self.dirty_pages += cost.dirty_pages;
        self.commits += cost.commits;
        let slot = if slot.generation == self.generation { slot } else { self.entry(print) };
        match self.entries.get_mut(slot.index as usize) {
            Some(e) => e.add(cost, preempted),
            None => self.other.add(cost, preempted),
        }
        self.ring[self.next] = Recent { ended: Some(ended), entry: slot.index, own: None, steps: cost.steps, us: cost.us };
        self.next = (self.next + 1) % RECENT_MOST;
        slot
    }

    /// Physical writes and commits observed outside a fingerprinted statement (such as `sql.end` or connection close).
    pub(crate) fn record_writes(&mut self, dirty_pages: u64, commits: u64) {
        self.dirty_pages += dirty_pages;
        self.commits += commits;
    }

    /// Its sums into `into` (by fingerprint) and `other`; `take` empties the table and the last statements and begins a
    /// generation.
    pub(crate) fn collect(&mut self, into: &mut Sums, take: bool) {
        for e in &self.entries {
            if e.calls > 0 {
                into.add(e);
            }
        }
        into.other.merge(&self.other);
        into.dirty_pages += self.dirty_pages;
        into.commits += self.commits;
        if take {
            self.entries.clear();
            self.by_hash.clear();
            self.other = Entry::default();
            self.ring.fill(NO_RECENT);
            self.next = 0;
            self.dirty_pages = 0;
            self.commits = 0;
            self.generation = self.generation.wrapping_add(1);
        }
    }

    /// A full table spilled: its sums into `other`, each of its last statements given its fingerprint and text of its
    /// own, the table emptied and a generation begun.
    fn spill(&mut self) {
        for e in &self.entries {
            self.other.merge(e);
        }
        for r in &mut self.ring {
            if r.ended.is_some()
                && let Some(e) = self.entries.get(r.entry as usize)
            {
                r.own = Some((e.hash, e.text.clone().unwrap_or_else(|| Arc::from(""))));
                r.entry = OTHER;
            }
        }
        self.entries.clear();
        self.by_hash.clear();
        self.generation = self.generation.wrapping_add(1);
    }

    /// Its statements that ended at or after `since` into `into`, by fingerprint: (text, calls, steps, µs); whether
    /// any of that time was let go of.
    pub(crate) fn turn(&self, since: Instant, into: &mut QuickMap<u64, (Arc<str>, u64, u64, u64)>) -> bool {
        let mut seen = 0;
        let mut held = 0;
        for r in &self.ring {
            let Some(ended) = r.ended else { continue };
            held += 1;
            if ended < since {
                continue;
            }
            seen += 1;
            let (hash, text) = match (&r.own, self.entries.get(r.entry as usize)) {
                (Some((hash, text)), _) => (*hash, text.clone()),
                (None, Some(e)) => (e.hash, e.text.clone().unwrap_or_else(|| Arc::from(""))),
                (None, None) => (0, Arc::from("")),
            };
            let t = into.entry(hash).or_insert_with(|| (text, 0, 0, 0));
            t.1 += 1;
            t.2 += r.steps;
            t.3 += r.us;
        }
        held >= RECENT_MOST && seen == held
    }
}

/// Connections' sums merged by fingerprint (`sql.meter`), and the closed connections' kept for the next take.
#[derive(Default)]
pub(crate) struct Sums {
    by: QuickMap<u64, Entry>,
    other: Entry,
    dirty_pages: u64,
    commits: u64,
}

impl Sums {
    fn add(&mut self, e: &Entry) {
        match self.by.get_mut(&e.hash) {
            Some(into) => into.merge(e),
            None => {
                if self.by.len() >= ENTRIES_MOST * 4 {
                    self.other.merge(e);
                } else {
                    self.by.insert(e.hash, e.clone());
                }
            }
        }
    }

    /// Another's sums into these (a closed connection's into what is kept for the next take).
    pub(crate) fn absorb(&mut self, other: Sums) {
        self.add_all(&other);
    }

    pub(crate) fn add_all(&mut self, other: &Sums) {
        for e in other.by.values() {
            self.add(e);
        }
        self.other.merge(&other.other);
        self.dirty_pages += other.dirty_pages;
        self.commits += other.commits;
    }

    /// The sums, the most steps first, those with no call left out.
    pub(crate) fn json(&self) -> Value {
        let mut list: Vec<&Entry> = self.by.values().filter(|e| e.calls > 0).collect();
        list.sort_by(|a, b| b.steps.cmp(&a.steps).then(a.hash.cmp(&b.hash)));
        json!({
            "entries": list.iter().map(|e| e.json(true)).collect::<Vec<_>>(),
            "other": self.other.json(false),
            "dirty_pages": self.dirty_pages,
            "cache_write": self.dirty_pages,
            "commits": self.commits,
        })
    }
}

/// `sql.turn`'s answer of the merged statements: the `most` of the most steps, and whether any were let go of.
pub(crate) fn turn_json(by: QuickMap<u64, (Arc<str>, u64, u64, u64)>, most: usize, lost: bool) -> Value {
    let mut list: Vec<_> = by.into_iter().collect();
    list.sort_by(|a, b| b.1.2.cmp(&a.1.2).then(a.0.cmp(&b.0)));
    list.truncate(most);
    json!({ "top": list.iter().map(|(h, (text, calls, steps, us))| json!({ "fp": hex(*h), "text": &**text, "calls": calls, "steps": steps, "us": us })).collect::<Vec<_>>(), "lost": lost })
}

/// A budget: at most `steps` VM steps, until `deadline`, and (with `yield`) none while the core's app waits.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Budget {
    pub(crate) steps: Option<u64>,
    pub(crate) deadline: Option<Instant>,
    pub(crate) give_way: bool,
}

impl Budget {
    /// A call's `budget` ({steps?, ms?, yield?}); none when it has none, or one with nothing in it.
    pub(crate) fn of(a: &Value) -> Option<Budget> {
        let b = a.get("budget")?;
        let steps = b.get("steps").and_then(Value::as_u64);
        let deadline = b.get("ms").and_then(Value::as_u64).map(|ms| Instant::now() + Duration::from_millis(ms));
        let give_way = b.get("yield").and_then(Value::as_bool).unwrap_or(false);
        (steps.is_some() || deadline.is_some() || give_way).then_some(Budget { steps, deadline, give_way })
    }
}

/// Why a budget ran out.
pub(crate) const BY_STEPS: u8 = 1;
pub(crate) const BY_MS: u8 = 2;
pub(crate) const BY_YIELD: u8 = 3;

pub(crate) fn by_name(by: u8) -> &'static str {
    match by {
        BY_STEPS => "steps",
        BY_MS => "ms",
        _ => "yield",
    }
}

/// The budget armed on a connection now, as its progress handler reads it: one a connection, the handler installed
/// once (as the first budget is armed) and looking every EVERY steps, armed and let go of by setting it (installing a
/// handler for each statement cost a point read a third of its time again).
pub(crate) struct Gate {
    armed: AtomicBool,
    /// At most this many steps (u64::MAX: none).
    steps: AtomicU64,
    /// Until this many ns after `base` (u64::MAX: none).
    deadline: AtomicU64,
    give_way: AtomicBool,
    looks: AtomicU64,
    by: AtomicU8,
    waiting: Arc<Waiting>,
    base: Instant,
}

impl Gate {
    pub(crate) fn new(waiting: Arc<Waiting>) -> Arc<Gate> {
        Arc::new(Gate {
            armed: AtomicBool::new(false),
            steps: AtomicU64::new(u64::MAX),
            deadline: AtomicU64::new(u64::MAX),
            give_way: AtomicBool::new(false),
            looks: AtomicU64::new(0),
            by: AtomicU8::new(0),
            waiting,
            base: Instant::now(),
        })
    }

    pub(crate) const EVERY: i32 = EVERY as i32;

    pub(crate) fn arm(&self, budget: &Budget) {
        self.steps.store(budget.steps.unwrap_or(u64::MAX), Ordering::Relaxed);
        let deadline = budget.deadline.map(|d| d.saturating_duration_since(self.base).as_nanos().min(u128::from(u64::MAX - 1)) as u64);
        self.deadline.store(deadline.unwrap_or(u64::MAX), Ordering::Relaxed);
        self.give_way.store(budget.give_way, Ordering::Relaxed);
        self.looks.store(0, Ordering::Relaxed);
        self.by.store(0, Ordering::Relaxed);
        self.armed.store(true, Ordering::Release);
    }

    pub(crate) fn disarm(&self) {
        self.armed.store(false, Ordering::Release);
    }

    /// The progress handler: whether to interrupt now (never while nothing is armed).
    pub(crate) fn look(&self) -> bool {
        if !self.armed.load(Ordering::Acquire) {
            return false;
        }
        let looks = self.looks.fetch_add(1, Ordering::Relaxed) + 1;
        let by = if looks.saturating_mul(EVERY) > self.steps.load(Ordering::Relaxed) {
            BY_STEPS
        } else if {
            let d = self.deadline.load(Ordering::Relaxed);
            d != u64::MAX && self.base.elapsed().as_nanos() >= u128::from(d)
        } {
            BY_MS
        } else if self.give_way.load(Ordering::Relaxed) && self.waiting.now() {
            BY_YIELD
        } else {
            return false;
        };
        self.by.store(by, Ordering::Relaxed);
        true
    }

    /// Why the budget armed last ran out (`BY_*`), or 0.
    pub(crate) fn by(&self) -> u8 {
        self.by.load(Ordering::Relaxed)
    }

    /// The steps it has seen since armed (to within EVERY).
    pub(crate) fn steps(&self) -> u64 {
        self.looks.load(Ordering::Relaxed) * EVERY
    }
}

/// Whether the core's app has messages waiting: a word of the core's host, counted up as messages come and down as
/// they are taken (`sf_shell_set_waiting`; the Pion core's `mb_core_queued`, Hermes's engine's own), none until it
/// says where.
#[derive(Default)]
pub(crate) struct Waiting {
    word: AtomicPtr<AtomicI64>,
    /// A test's own word (`sql.meter {waiting}`), when no host's is given.
    own: AtomicBool,
}

impl Waiting {
    pub(crate) fn set(&self, word: *const AtomicI64) {
        self.word.store(word as *mut AtomicI64, Ordering::Release);
    }

    pub(crate) fn set_own(&self, on: bool) {
        self.own.store(on, Ordering::Release);
    }

    pub(crate) fn now(&self) -> bool {
        if self.own.load(Ordering::Acquire) {
            return true;
        }
        let p = self.word.load(Ordering::Acquire);
        // SAFETY: the host keeps the word it gave alive as long as the shell (`sf_shell_set_waiting`).
        !p.is_null() && unsafe { &*p }.load(Ordering::Acquire) > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vectors every host's fingerprint is held to (the web's and the station's tests read them too).
    #[test]
    fn fingerprints_match_the_shared_vectors() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/sql_fingerprints.json")).unwrap();
        for v in vectors.as_array().unwrap() {
            let sql = v["sql"].as_str().unwrap();
            assert_eq!(normalize(sql), v["text"].as_str().unwrap(), "{sql}");
            assert_eq!(hex(fnv1a(&normalize(sql))), v["fp"].as_str().unwrap(), "{sql}");
        }
    }

    #[test]
    fn selects_are_told_by_their_first_word() {
        assert!(Print::of("  with x AS (SELECT 1) SELECT * FROM x").is_select());
        assert!(Print::of("SELECT(1)").is_select());
        assert!(!Print::of("COMMIT").is_select());
        assert!(!Print::of("PRAGMA user_version").is_select());
        assert!(!Print::of("SAVEPOINT a").is_select());
        assert!(Print::of("/* c */ -- d\n  SELECT 1").is_select());
        assert!(Print::of("SELECT 1; DELETE FROM t").multi);
        assert!(!Print::of("SELECT ';' ;  ").multi);
    }
}
