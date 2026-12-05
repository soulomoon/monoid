//! Direction 3B: Explicit donor-authorized CoW warm baseline snapshots (`stillfail worktree warm`)
//! and `.worktreeinclude` CoW derivation for `stillfail worktree add` (Rust implementation backing
//! the pure-Pion `station_cli` / `station_main` binary via `station_sys` C-FFI).
//!
//! Security & concurrency invariants match `station/src/sessions/worktree-warm.ts` 1:1:
//! 1. Explicit donor only: consumes only immutable generations under `<common_git_dir>/cow/warm/<gen>/`.
//! 2. Explicit intersection: `worktree add` clones only `warm.entries ∩ target(.worktreeinclude)`,
//!    re-validating relative safety, non-`.git`, untracked, and git-ignored (with trailing `/` for dirs).
//! 3. Strict CoW-only (`clone_file_rs(..., true)`); zero physical byte-copy fallback; fails closed on
//!    non-CoW volumes and Windows.
//! 4. Nested `!` exclusions & safe walk: `symlink_metadata` (`lstat`), same `st_dev`, skips special
//!    files (FIFO/socket/dev), rejects escaping symlinks, skips `.git`.
//! 5. Root lockfile/toolchain SHA-256 invalidation.
//! 6. Reader/cleaner kernel `flock` barrier (Astra v3 P2): readers hold `LOCK_SH | LOCK_NB` on `<gen>/lock`
//!    while cloning into private `.sf-warm-<pid>-<rand>/` and publishing via exclusive `rename`; cleaners
//!    acquire `LOCK_EX | LOCK_NB` BEFORE renaming `<gen>` to `.evicting-<gen>` and deleting.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::station_fs::{
    clone_file_only_rs, flock_shared_nofollow_rs, flock_try_nofollow_rs, flock_unlock_rs,
};

fn clone_file_path(src: &Path, dst: &Path, excl: bool) -> Result<(), i32> {
    let (Some(s), Some(d)) = (src.to_str(), dst.to_str()) else {
        return Err(-22);
    };
    clone_file_only_rs(s, d, excl)
}

const WARM_KEEP_GENERATIONS: usize = 2;
const WARM_VERSION: u64 = 1;
const MAX_WALK_DEPTH: usize = 96;

const WARM_LOCKFILE_NAMES: &[&str] = &[
    ".node-version",
    ".nvmrc",
    ".tool-versions",
    "Cargo.lock",
    "Gemfile.lock",
    "bun.lock",
    "bun.lockb",
    "flake.lock",
    "go.sum",
    "moon.mod.json",
    "package-lock.json",
    "pion.lock",
    "pnpm-lock.yaml",
    "poetry.lock",
    "rust-toolchain.toml",
    "uv.lock",
    "yarn.lock",
];

const REPO_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
];

#[derive(Debug, Clone)]
pub(crate) struct WarmRule {
    pub(crate) negated: bool,
    pub(crate) dir_only: bool,
    pub(crate) anchored: bool,
    pub(crate) pattern: String,
}

fn rand_hex(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    let _ = getrandom::fill(&mut buf);
    let mut s = String::with_capacity(bytes_len * 2);
    for b in buf {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_safe_rel_entry(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return false;
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg == ".git" {
            return false;
        }
    }
    true
}

fn normalize_rel_entry(rel: &str) -> Option<String> {
    let clean = rel.trim_start_matches('/').trim_end_matches('/');
    if is_safe_rel_entry(clean) {
        Some(clean.to_string())
    } else {
        None
    }
}

fn symlink_stays_inside(rel: &str, target: &str) -> bool {
    if target.is_empty()
        || target.starts_with('/')
        || target.starts_with('\\')
        || (target.len() >= 2 && target.as_bytes()[0].is_ascii_alphabetic() && target.as_bytes()[1] == b':')
    {
        return false;
    }
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop();
    let norm = target.replace('\\', "/");
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.is_empty() {
                return false;
            }
            parts.pop();
        } else {
            parts.push(seg);
        }
    }
    true
}

// ---------------------------------------------------------------------------
// `.worktreeinclude` parser & glob matcher (supports `*`, `**`, `?`, `!`, `/`)
// ---------------------------------------------------------------------------

pub(crate) fn parse_worktree_include(text: &str) -> Vec<WarmRule> {
    let mut rules = Vec::new();
    for raw in text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let (negated, mut pat) = if let Some(rest) = trimmed.strip_prefix('!') {
            (true, rest)
        } else {
            (false, trimmed)
        };
        if pat.is_empty() {
            continue;
        }
        let dir_only = pat.ends_with('/');
        pat = pat.trim_end_matches('/');
        if pat.is_empty() {
            continue;
        }
        let anchored = if let Some(rest) = pat.strip_prefix('/') {
            pat = rest.trim_start_matches('/');
            true
        } else {
            pat.contains('/')
        };
        if pat.is_empty() {
            continue;
        }
        rules.push(WarmRule {
            negated,
            dir_only,
            anchored,
            pattern: pat.to_string(),
        });
    }
    rules
}

fn glob_match_chars(pat: &[char], s: &[char]) -> bool {
    let (plen, slen) = (pat.len(), s.len());
    let mut memo = vec![0u8; (plen + 1) * (slen + 1)];
    fn rec(pat: &[char], s: &[char], pi: usize, si: usize, memo: &mut [u8], stride: usize) -> bool {
        let key = pi * stride + si;
        if memo[key] != 0 {
            return memo[key] == 2;
        }
        let res = if pi == pat.len() {
            si == s.len()
        } else if pat[pi] == '*' && pi + 1 < pat.len() && pat[pi + 1] == '*' {
            if pi + 2 < pat.len() && pat[pi + 2] == '/' {
                // `**/` matches zero directories OR one or more complete directory segments ending at `/`
                let mut matched = rec(pat, s, pi + 3, si, memo, stride);
                if !matched {
                    for j in si..s.len() {
                        if s[j] == '/' && rec(pat, s, pi + 3, j + 1, memo, stride) {
                            matched = true;
                            break;
                        }
                    }
                }
                matched
            } else {
                // `**` matches any chars including `/`
                rec(pat, s, pi + 2, si, memo, stride)
                    || (si < s.len() && rec(pat, s, pi, si + 1, memo, stride))
            }
        } else if pat[pi] == '*' {
            rec(pat, s, pi + 1, si, memo, stride)
                || (si < s.len() && s[si] != '/' && rec(pat, s, pi, si + 1, memo, stride))
        } else if pat[pi] == '?' {
            si < s.len() && s[si] != '/' && rec(pat, s, pi + 1, si + 1, memo, stride)
        } else {
            si < s.len() && pat[pi] == s[si] && rec(pat, s, pi + 1, si + 1, memo, stride)
        };
        memo[key] = if res { 2 } else { 1 };
        res
    }
    rec(pat, s, 0, 0, &mut memo, slen + 1)
}

fn rule_matches(rule: &WarmRule, rel: &str, is_dir: bool) -> bool {
    if rule.dir_only && !is_dir {
        return false;
    }
    let pat: Vec<char> = rule.pattern.chars().collect();
    let s: Vec<char> = rel.chars().collect();
    if rule.anchored {
        return glob_match_chars(&pat, &s);
    }
    // Unanchored rule matches full path or any suffix after `/`
    if glob_match_chars(&pat, &s) {
        return true;
    }
    for (i, &c) in s.iter().enumerate() {
        if c == '/' && glob_match_chars(&pat, &s[i + 1..]) {
            return true;
        }
    }
    false
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MatchState {
    Unmatched,
    Included,
    Excluded,
}

fn eval_rel_state(rules: &[WarmRule], rel: &str, is_dir: bool) -> MatchState {
    let mut state = MatchState::Unmatched;
    for r in rules {
        if rule_matches(r, rel, is_dir) {
            state = if r.negated {
                MatchState::Excluded
            } else {
                MatchState::Included
            };
        }
    }
    state
}

/// Evaluates `rel` from worktree root through every ancestor directory down to `rel`,
/// inheriting `Included` from any matched ancestor directory and pruning immediately on
/// any explicitly `Excluded` ancestor (so derivation is invariant to donor snapshot grouping).
fn eval_path_with_ancestors(rules: &[WarmRule], rel: &str, is_dir: bool) -> MatchState {
    let segs: Vec<&str> = rel.split('/').collect();
    let mut state = MatchState::Unmatched;
    let mut cur = String::with_capacity(rel.len());
    for (i, seg) in segs.iter().enumerate() {
        if i > 0 {
            cur.push('/');
        }
        cur.push_str(seg);
        let cur_is_dir = if i + 1 < segs.len() { true } else { is_dir };
        match eval_rel_state(rules, &cur, cur_is_dir) {
            MatchState::Excluded => return MatchState::Excluded,
            MatchState::Included => state = MatchState::Included,
            MatchState::Unmatched => {}
        }
    }
    state
}

pub(crate) fn is_rel_included(rules: &[WarmRule], rel: &str, is_dir: bool) -> bool {
    eval_rel_state(rules, rel, is_dir) == MatchState::Included
}

pub(crate) fn is_descendant_included(rules: &[WarmRule], rel: &str, is_dir: bool) -> bool {
    let mut included = true;
    for r in rules {
        if rule_matches(r, rel, is_dir) {
            included = !r.negated;
        }
    }
    included
}

fn has_negation(rules: &[WarmRule]) -> bool {
    rules.iter().any(|r| r.negated)
}

// ---------------------------------------------------------------------------
// Git & filesystem helpers
// ---------------------------------------------------------------------------

fn exec_git(repo: &Path, args: &[&str], stdin_data: Option<&[u8]>) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo).arg("-c").arg("core.fsmonitor=false").args(args);
    for k in REPO_ENV {
        cmd.env_remove(k);
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn git: {e}"))?;
    let stdin_handle = child.stdin.take();
    let (write_res, out) = std::thread::scope(|s| {
        let writer = stdin_data.map(|input| {
            s.spawn(move || -> std::io::Result<()> {
                if let Some(mut stdin) = stdin_handle {
                    stdin.write_all(input)?;
                    stdin.flush()?;
                }
                Ok(())
            })
        });
        let out = child.wait_with_output();
        let w = match writer {
            Some(h) => match h.join() {
                Ok(r) => r,
                Err(_) => Err(std::io::Error::other("git stdin writer panicked")),
            },
            None => Ok(()),
        };
        (w, out)
    });
    let out = out.map_err(|e| format!("wait git: {e}"))?;
    if let Err(e) = write_res {
        if e.kind() != std::io::ErrorKind::BrokenPipe || out.status.success() {
            return Err(format!("write git stdin: {e}"));
        }
    }
    Ok((out.status.code().unwrap_or(1), out.stdout, out.stderr))
}

fn list_tracked_files(repo: &Path) -> HashSet<String> {
    let mut out = HashSet::new();
    if let Ok((0, stdout, _)) = exec_git(repo, &["ls-files", "-z"], None) {
        for slice in stdout.split(|&b| b == 0) {
            if !slice.is_empty() {
                if let Ok(s) = std::str::from_utf8(slice) {
                    out.insert(s.to_string());
                }
            }
        }
    }
    out
}

fn filter_ignored_paths(repo: &Path, rels: &[String]) -> HashSet<String> {
    let mut out = HashSet::new();
    if rels.is_empty() {
        return out;
    }
    let mut input = Vec::new();
    for r in rels {
        input.extend_from_slice(r.as_bytes());
        input.push(0);
    }
    if let Ok((code, stdout, _)) = exec_git(repo, &["check-ignore", "-z", "--stdin"], Some(&input)) {
        if code == 0 || code == 1 {
            for slice in stdout.split(|&b| b == 0) {
                if let Ok(s) = std::str::from_utf8(slice) {
                    if let Some(norm) = normalize_rel_entry(s) {
                        out.insert(norm);
                    }
                }
            }
        }
    }
    out
}

fn compute_lockfile_digests(root: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for name in WARM_LOCKFILE_NAMES {
        let p = root.join(name);
        let Ok(md) = fs::symlink_metadata(&p) else { continue };
        if !md.file_type().is_file() {
            continue;
        }
        let Ok(bytes) = fs::read(&p) else { continue };
        let digest = Sha256::digest(&bytes);
        let mut hex = String::with_capacity(64);
        for b in digest {
            hex.push_str(&format!("{b:02x}"));
        }
        out.insert((*name).to_string(), hex);
    }
    out
}

#[cfg(unix)]
fn file_dev(md: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    md.dev()
}

#[cfg(not(unix))]
fn file_dev(_md: &fs::Metadata) -> u64 {
    0
}

fn same_cloneable_volume(src_dir: &Path, dst_dir: &Path) -> bool {
    if cfg!(windows) {
        return false;
    }
    let Ok(s_md) = fs::symlink_metadata(src_dir) else { return false };
    let Ok(d_md) = fs::symlink_metadata(dst_dir) else { return false };
    if file_dev(&s_md) != file_dev(&d_md) {
        return false;
    }
    let tag = format!(".sf-cow-probe-{}-{}", std::process::id(), rand_hex(4));
    let p_src = src_dir.join(format!("{tag}.src"));
    let p_dst = dst_dir.join(format!("{tag}.dst"));
    if fs::write(&p_src, b"cow").is_err() {
        return false;
    }
    let ok = clone_file_path(&p_src, &p_dst, true).is_ok();
    let _ = fs::remove_file(&p_dst);
    let _ = fs::remove_file(&p_src);
    ok
}

fn verify_no_symlink_components(root: &Path, rel: &str) -> bool {
    let mut cur = root.to_path_buf();
    for seg in rel.split('/') {
        cur.push(seg);
        let Ok(md) = fs::symlink_metadata(&cur) else { return false };
        if md.file_type().is_symlink() {
            return false;
        }
    }
    true
}

fn ensure_parent_dirs_no_symlink(root: &Path, rel: &str) -> bool {
    let segs: Vec<&str> = rel.split('/').collect();
    let mut cur = root.to_path_buf();
    for seg in &segs[..segs.len().saturating_sub(1)] {
        cur.push(seg);
        match fs::symlink_metadata(&cur) {
            Ok(md) => {
                if md.file_type().is_symlink() || !md.file_type().is_dir() {
                    return false;
                }
            }
            Err(_) => {
                if fs::create_dir(&cur).is_err() {
                    return false;
                }
            }
        }
    }
    true
}

fn clone_entry_strict_cow(
    src_root: &Path,
    rel: &str,
    dst_path: &Path,
    root_dev: u64,
    rules: &[WarmRule],
    tracked: Option<&HashSet<String>>,
    apply_nested_exclusions: bool,
) -> Result<(&'static str, u64, u64), String> {
    if !verify_no_symlink_components(src_root, rel) {
        return Err(format!("entry contains symlink component: {rel}"));
    }
    let src_abs = src_root.join(rel);
    let md = fs::symlink_metadata(&src_abs).map_err(|e| format!("lstat {rel}: {e}"))?;
    if file_dev(&md) != root_dev {
        return Err(format!("entry crosses filesystem boundary: {rel}"));
    }
    let ft = md.file_type();
    if ft.is_file() {
        if tracked.is_some_and(|t| t.contains(rel)) {
            return Err(format!("entry is git-tracked: {rel}"));
        }
        if let Some(parent) = dst_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir parent: {e}"))?;
        }
        clone_file_path(&src_abs, dst_path, true).map_err(|e| format!("cow clone {rel} failed (errno={e})"))?;
        return Ok(("file", 1, md.len()));
    }
    if !ft.is_dir() {
        return Err(format!("entry is neither regular file nor directory: {rel}"));
    }

    let mut cloned_files = 0u64;
    let mut cloned_bytes = 0u64;
    fn walk_and_clone(
        cur_src: &Path,
        cur_dst: &Path,
        cur_rel: &str,
        depth: usize,
        root_dev: u64,
        rules: &[WarmRule],
        tracked: Option<&HashSet<String>>,
        apply_ex: bool,
        files_out: &mut u64,
        bytes_out: &mut u64,
    ) -> Result<(), String> {
        if depth > MAX_WALK_DEPTH {
            return Err(format!("directory too deep: {cur_rel}"));
        }
        fs::create_dir_all(cur_dst).map_err(|e| format!("mkdir {}: {e}", cur_dst.display()))?;
        let rd = fs::read_dir(cur_src).map_err(|e| format!("readdir {cur_rel}: {e}"))?;
        for ent in rd {
            let ent = ent.map_err(|e| format!("readdir entry {cur_rel}: {e}"))?;
            let fname_os = ent.file_name();
            let Some(name) = fname_os.to_str() else { continue };
            if name == ".git" {
                continue;
            }
            let child_rel = format!("{cur_rel}/{name}");
            let child_src = cur_src.join(name);
            let child_dst = cur_dst.join(name);
            let cmd = fs::symlink_metadata(&child_src).map_err(|e| format!("lstat {child_rel}: {e}"))?;
            if file_dev(&cmd) != root_dev {
                return Err(format!("cross-device entry inside {child_rel}"));
            }
            let cft = cmd.file_type();
            if cft.is_symlink() {
                let target_pb = fs::read_link(&child_src).map_err(|e| format!("readlink {child_rel}: {e}"))?;
                let target_s = target_pb.to_string_lossy();
                if !symlink_stays_inside(&child_rel, &target_s) {
                    return Err(format!("escaping symlink inside warm entry: {child_rel} -> {target_s}"));
                }
                if apply_ex && !is_descendant_included(rules, &child_rel, false) {
                    continue;
                }
                #[cfg(unix)]
                std::os::unix::fs::symlink(&target_pb, &child_dst)
                    .map_err(|e| format!("symlink {child_rel}: {e}"))?;
            } else if cft.is_dir() {
                if apply_ex && !is_descendant_included(rules, &child_rel, true) {
                    continue;
                }
                walk_and_clone(
                    &child_src,
                    &child_dst,
                    &child_rel,
                    depth + 1,
                    root_dev,
                    rules,
                    tracked,
                    apply_ex,
                    files_out,
                    bytes_out,
                )?;
            } else if cft.is_file() {
                if tracked.is_some_and(|t| t.contains(&child_rel)) {
                    return Err(format!("tracked file inside warm entry: {child_rel}"));
                }
                if apply_ex && !is_descendant_included(rules, &child_rel, false) {
                    continue;
                }
                clone_file_path(&child_src, &child_dst, true)
                    .map_err(|e| format!("cow clone {child_rel} failed (errno={e})"))?;
                *files_out += 1;
                *bytes_out += cmd.len();
            }
            // FIFO / socket / device nodes skipped silently
        }
        Ok(())
    }

    walk_and_clone(
        &src_abs,
        dst_path,
        rel,
        0,
        root_dev,
        rules,
        tracked,
        apply_nested_exclusions && has_negation(rules),
        &mut cloned_files,
        &mut cloned_bytes,
    )?;
    Ok(("dir", cloned_files, cloned_bytes))
}

fn discover_candidates(donor_root: &Path, root_dev: u64, rules: &[WarmRule]) -> Vec<String> {
    let mut max_depth = 1usize;
    for r in rules {
        if r.negated {
            continue;
        }
        let segs = r.pattern.split('/').count();
        if r.pattern.contains("**") {
            max_depth = max_depth.max(4);
        } else {
            max_depth = max_depth.max(segs.min(4));
        }
    }
    let mut found = HashSet::new();
    fn scan(
        cur_abs: &Path,
        cur_rel: &str,
        depth: usize,
        max_depth: usize,
        root_dev: u64,
        rules: &[WarmRule],
        found: &mut HashSet<String>,
    ) {
        if depth > max_depth {
            return;
        }
        let Ok(rd) = fs::read_dir(cur_abs) else { return };
        for ent in rd.flatten() {
            let fname = ent.file_name();
            let Some(name) = fname.to_str() else { continue };
            if name == ".git" {
                continue;
            }
            let rel = if cur_rel.is_empty() {
                name.to_string()
            } else {
                format!("{cur_rel}/{name}")
            };
            let abs = cur_abs.join(name);
            let Ok(md) = fs::symlink_metadata(&abs) else { continue };
            let ft = md.file_type();
            if ft.is_symlink() || file_dev(&md) != root_dev {
                continue;
            }
            let is_dir = ft.is_dir();
            if !is_dir && !ft.is_file() {
                continue;
            }
            match eval_rel_state(rules, &rel, is_dir) {
                MatchState::Included => {
                    found.insert(rel);
                    continue;
                }
                MatchState::Excluded => continue,
                MatchState::Unmatched => {}
            }
            if is_dir && depth < max_depth {
                scan(&abs, &rel, depth + 1, max_depth, root_dev, rules, found);
            }
        }
    }
    scan(donor_root, "", 1, max_depth, root_dev, rules, &mut found);
    let mut out: Vec<String> = found.into_iter().collect();
    out.sort();
    out
}

// ---------------------------------------------------------------------------
// Kernel `flock` wrappers (Astra v3 P2: LOCK_EX before rename/delete, LOCK_SH on read)
// ---------------------------------------------------------------------------

struct FlockGuard(i64);
impl Drop for FlockGuard {
    fn drop(&mut self) {
        if self.0 > 0 {
            let _ = flock_unlock_rs(self.0);
        }
    }
}

fn lock_shared_nb(path: &Path) -> Result<Option<FlockGuard>, i32> {
    let Some(s) = path.to_str() else { return Err(-22) };
    let h = flock_shared_nofollow_rs(s);
    if h > 0 {
        Ok(Some(FlockGuard(h)))
    } else if h == 0 {
        Ok(None) // busy
    } else {
        Err(h as i32)
    }
}

fn lock_exclusive_nb(path: &Path) -> Result<Option<FlockGuard>, i32> {
    let Some(s) = path.to_str() else { return Err(-22) };
    let h = flock_try_nofollow_rs(s, false);
    if h > 0 {
        Ok(Some(FlockGuard(h)))
    } else if h == 0 {
        Ok(None) // busy
    } else {
        Err(h as i32)
    }
}

fn try_evict_gen_dir(warm_dir: &Path, dir_name: &str) -> bool {
    let full = warm_dir.join(dir_name);
    let lock_path = full.join("lock");
    match lock_exclusive_nb(&lock_path) {
        Ok(Some(guard)) => {
            let evict_path = if dir_name.starts_with(".evicting-") {
                full
            } else {
                let target = warm_dir.join(format!(".evicting-{dir_name}-{}", rand_hex(3)));
                if fs::rename(&full, &target).is_err() {
                    return false;
                }
                target
            };
            if let Ok(rd) = fs::read_dir(&evict_path) {
                for ent in rd.flatten() {
                    if ent.file_name() == "lock" {
                        continue;
                    }
                    let p = ent.path();
                    if p.is_dir() {
                        let _ = fs::remove_dir_all(&p);
                    } else {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
            drop(guard);
            let _ = fs::remove_file(evict_path.join("lock"));
            let _ = fs::remove_dir_all(&evict_path);
            true
        }
        Ok(None) => false, // reader holds LOCK_SH
        Err(_) => {
            if (dir_name.starts_with(".evicting-") || dir_name.starts_with(".tmp-")) && !lock_path.exists() {
                let _ = fs::remove_dir_all(&full);
                true
            } else {
                false
            }
        }
    }
}

fn list_warm_generations(warm_dir: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(warm_dir) else { return Vec::new() };
    let mut gens: Vec<(u128, String)> = Vec::new();
    for ent in rd.flatten() {
        let fname = ent.file_name();
        let Some(name) = fname.to_str() else { continue };
        if name.starts_with(".tmp-") || name.starts_with(".evicting-") {
            continue;
        }
        let Ok(md) = fs::symlink_metadata(ent.path()) else { continue };
        if !md.file_type().is_dir() {
            continue;
        }
        let mt = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        gens.push((mt, name.to_string()));
    }
    gens.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    gens.into_iter().map(|(_, n)| n).collect()
}

fn evict_old_generations(warm_dir: &Path, keep_count: usize, keep_gen: Option<&str>) -> (usize, usize) {
    let mut removed = 0usize;
    let mut busy = 0usize;
    if let Ok(rd) = fs::read_dir(warm_dir) {
        for ent in rd.flatten() {
            if let Some(name) = ent.file_name().to_str() {
                if name.starts_with(".evicting-") {
                    if try_evict_gen_dir(warm_dir, name) {
                        removed += 1;
                    } else {
                        busy += 1;
                    }
                }
            }
        }
    }
    let active = list_warm_generations(warm_dir);
    let mut kept = 0usize;
    for name in active {
        if keep_gen == Some(name.as_str()) || kept < keep_count {
            kept += 1;
            continue;
        }
        if try_evict_gen_dir(warm_dir, &name) {
            removed += 1;
        } else {
            busy += 1;
        }
    }
    (removed, busy)
}

// ---------------------------------------------------------------------------
// Public Rust entrypoints (`warm` CLI + `worktree add` apply)
// ---------------------------------------------------------------------------

pub(crate) fn run_worktree_warm_rs(repo_str: &str, from_opt: Option<&str>, clear: bool) -> (i32, String, String) {
    let repo = Path::new(repo_str);
    let Ok((0, common_out, _)) = exec_git(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"], None) else {
        return (1, String::new(), format!("stillfail worktree warm: not a git repository: {repo_str}\n"));
    };
    let raw_common = String::from_utf8_lossy(&common_out).trim().to_string();
    let common_dir = fs::canonicalize(&raw_common).unwrap_or_else(|_| PathBuf::from(&raw_common));
    let warm_dir = common_dir.join("cow").join("warm");

    if clear {
        let (removed, busy) = evict_old_generations(&warm_dir, 0, None);
        let msg = if busy > 0 {
            format!("cleared {removed} warm generation(s) ({busy} busy, deferred)\n")
        } else {
            format!("cleared {removed} warm generation(s)\n")
        };
        return (0, msg, String::new());
    }

    let donor_input = from_opt.map(PathBuf::from).unwrap_or_else(|| repo.to_path_buf());
    let Ok((0, top_out, _)) = exec_git(&donor_input, &["rev-parse", "--show-toplevel"], None) else {
        return (
            1,
            String::new(),
            format!("stillfail worktree warm: donor must be an explicit non-bare git worktree: {}\n", donor_input.display()),
        );
    };
    let raw_top = String::from_utf8_lossy(&top_out).trim().to_string();
    let donor_root = fs::canonicalize(&raw_top).unwrap_or_else(|_| PathBuf::from(&raw_top));
    let donor_common = exec_git(&donor_root, &["rev-parse", "--path-format=absolute", "--git-common-dir"], None)
        .ok()
        .filter(|(c, _, _)| *c == 0)
        .map(|(_, o, _)| {
            let s = String::from_utf8_lossy(&o).trim().to_string();
            fs::canonicalize(&s).unwrap_or_else(|_| PathBuf::from(&s))
        });
    if donor_common.as_ref() != Some(&common_dir) {
        return (
            1,
            String::new(),
            format!("stillfail worktree warm: donor '{}' does not belong to repository '{}'\n", donor_root.display(), common_dir.display()),
        );
    }

    if cfg!(windows) || !same_cloneable_volume(&donor_root, &common_dir) {
        return (
            1,
            String::new(),
            format!(
                "stillfail worktree warm: requires a copy-on-write filesystem (APFS, Btrfs, or XFS reflink) on the same volume as {}\n",
                common_dir.display()
            ),
        );
    }

    let include_path = donor_root.join(".worktreeinclude");
    let Ok(inc_md) = fs::symlink_metadata(&include_path) else {
        return (1, String::new(), format!("stillfail worktree warm: missing regular .worktreeinclude file in {}\n", donor_root.display()));
    };
    if !inc_md.file_type().is_file() {
        return (1, String::new(), format!("stillfail worktree warm: missing regular .worktreeinclude file in {}\n", donor_root.display()));
    }
    let Ok(inc_text) = fs::read_to_string(&include_path) else {
        return (1, String::new(), format!("stillfail worktree warm: cannot read .worktreeinclude in {}\n", donor_root.display()));
    };
    let rules = parse_worktree_include(&inc_text);
    if rules.is_empty() {
        return (1, String::new(), "stillfail worktree warm: .worktreeinclude has no active rules\n".to_string());
    }

    let commit = exec_git(&donor_root, &["rev-parse", "--verify", "HEAD^{commit}"], None)
        .ok()
        .filter(|(c, _, _)| *c == 0)
        .map(|(_, o, _)| String::from_utf8_lossy(&o).trim().to_string())
        .unwrap_or_default();
    if !is_hex40(&commit) {
        return (1, String::new(), "stillfail worktree warm: cannot resolve donor HEAD commit\n".to_string());
    }

    let Ok(donor_md) = fs::symlink_metadata(&donor_root) else {
        return (1, String::new(), "stillfail worktree warm: cannot stat donor root\n".to_string());
    };
    let donor_dev = file_dev(&donor_md);
    let tracked = list_tracked_files(&donor_root);
    let raw_cands = discover_candidates(&donor_root, donor_dev, &rules);
    let safe_cands: Vec<String> = raw_cands
        .into_iter()
        .filter(|r| is_safe_rel_entry(r) && !tracked.contains(r))
        .collect();
    let ignored = filter_ignored_paths(&donor_root, &safe_cands);
    let authorized: Vec<String> = safe_cands.into_iter().filter(|r| ignored.contains(r)).collect();

    if let Err(e) = fs::create_dir_all(&warm_dir) {
        return (1, String::new(), format!("stillfail worktree warm: failed: {e}\n"));
    }
    let gen_id = format!("{}-{}", now_ms(), rand_hex(4));
    let tmp_dir = warm_dir.join(format!(".tmp-{}-{}", std::process::id(), rand_hex(4)));
    let data_dir = tmp_dir.join("data");

    let res: Result<(usize, u64), String> = (|| {
        fs::create_dir_all(&data_dir).map_err(|e| format!("mkdir data: {e}"))?;
        fs::write(tmp_dir.join("lock"), b"").map_err(|e| format!("create lock: {e}"))?;
        let mut entries_json = Vec::new();
        let mut total_files = 0u64;
        for rel in &authorized {
            let dst = data_dir.join(rel);
            let (kind, files, bytes) = clone_entry_strict_cow(&donor_root, rel, &dst, donor_dev, &rules, Some(&tracked), true)?;
            total_files += files;
            entries_json.push(json!({ "path": rel, "kind": kind, "files": files, "bytes": bytes }));
        }
        let digests = compute_lockfile_digests(&donor_root);
        let meta = json!({
            "version": WARM_VERSION,
            "gen": gen_id,
            "repoCommonDir": common_dir.to_string_lossy(),
            "commit": commit,
            "lockfileDigests": digests,
            "entries": entries_json,
            "createdAt": now_ms(),
        });
        let meta_bytes = serde_json::to_string_pretty(&meta).map_err(|e| format!("json: {e}"))? + "\n";
        fs::write(tmp_dir.join("meta.json"), meta_bytes).map_err(|e| format!("write meta: {e}"))?;
        fs::rename(&tmp_dir, warm_dir.join(&gen_id)).map_err(|e| format!("publish gen: {e}"))?;
        Ok((authorized.len(), total_files))
    })();

    match res {
        Ok((n_entries, total_files)) => {
            let _ = evict_old_generations(&warm_dir, WARM_KEEP_GENERATIONS, Some(&gen_id));
            (0, format!("warm snapshot {gen_id}: {n_entries} entry/entries ({total_files} files)\n"), String::new())
        }
        Err(msg) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            (1, String::new(), format!("stillfail worktree warm: failed: {msg}\n"))
        }
    }
}

pub(crate) fn apply_warm_snapshot_rs(common_git_dir_str: &str, abs_path_str: &str) -> (i32, String) {
    if cfg!(windows) {
        return (0, String::new());
    }
    let abs_path = Path::new(abs_path_str);
    let target_include = abs_path.join(".worktreeinclude");
    let Ok(inc_md) = fs::symlink_metadata(&target_include) else { return (0, String::new()) };
    if !inc_md.file_type().is_file() {
        return (0, String::new());
    }
    let canonical_common = fs::canonicalize(common_git_dir_str).unwrap_or_else(|_| PathBuf::from(common_git_dir_str));
    let warm_dir = canonical_common.join("cow").join("warm");
    let Ok(w_md) = fs::symlink_metadata(&warm_dir) else { return (0, String::new()) };
    if !w_md.file_type().is_dir() {
        return (0, String::new());
    }
    if !same_cloneable_volume(&warm_dir, abs_path) {
        return (0, String::new());
    }
    let Ok(inc_text) = fs::read_to_string(&target_include) else { return (0, String::new()) };
    let target_rules = parse_worktree_include(&inc_text);
    if target_rules.is_empty() {
        return (0, String::new());
    }
    let target_digests = compute_lockfile_digests(abs_path);
    let target_tracked = list_tracked_files(abs_path);
    let gens = list_warm_generations(&warm_dir);
    let mut stderr_notes = String::new();

    for gen_id in gens {
        let gen_dir = warm_dir.join(&gen_id);
        let Ok(Some(_guard)) = lock_shared_nb(&gen_dir.join("lock")) else { continue };
        let Ok(meta_raw) = fs::read_to_string(gen_dir.join("meta.json")) else { continue };
        let Ok(meta) = serde_json::from_str::<Value>(&meta_raw) else { continue };
        if meta.get("version").and_then(|v| v.as_u64()) != Some(WARM_VERSION)
            || meta.get("repoCommonDir").and_then(|v| v.as_str()) != Some(canonical_common.to_string_lossy().as_ref())
        {
            continue;
        }
        let Some(meta_digests_obj) = meta.get("lockfileDigests").and_then(|v| v.as_object()) else { continue };
        let mut meta_digests = BTreeMap::new();
        for (k, v) in meta_digests_obj {
            if let Some(s) = v.as_str() {
                meta_digests.insert(k.clone(), s.to_string());
            }
        }
        if meta_digests != target_digests {
            stderr_notes.push_str(&format!(
                "stillfail worktree: skipping warm snapshot {gen_id} (lockfile/toolchain digest changed)\n"
            ));
            continue;
        }
        let Some(entries_arr) = meta.get("entries").and_then(|v| v.as_array()) else { continue };
        let data_root = gen_dir.join("data");
        let Ok(data_md) = fs::symlink_metadata(&data_root) else { continue };
        if !data_md.file_type().is_dir() {
            continue;
        }
        let data_dev = file_dev(&data_md);
        let mut cand_entries: Vec<(String, String, Option<u64>)> = Vec::new();
        let mut seen_cands: HashSet<String> = HashSet::new();
        let mut cand_paths: Vec<String> = Vec::new();
        let mut max_pos_depth = 1usize;
        for r in &target_rules {
            if !r.negated {
                let segs = r.pattern.split('/').count();
                max_pos_depth = max_pos_depth.max(if r.pattern.contains("**") { 6 } else { segs.min(6) });
            }
        }
        for item in entries_arr {
            let p = item.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let k = item.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            let f = item.get("files").and_then(|v| v.as_u64()).unwrap_or(0);
            if (k != "dir" && k != "file") || !is_safe_rel_entry(p) {
                continue;
            }
            let top_state = eval_path_with_ancestors(&target_rules, p, k == "dir");
            if top_state == MatchState::Included && !target_tracked.contains(p) {
                if seen_cands.insert(p.to_string()) {
                    cand_entries.push((p.to_string(), k.to_string(), Some(f)));
                    cand_paths.push(if k == "dir" { format!("{p}/") } else { p.to_string() });
                }
            } else if top_state == MatchState::Unmatched && k == "dir" {
                let mut narrowed = Vec::new();
                collect_narrowed_entries(
                    &data_root.join(p),
                    p,
                    p.split('/').count(),
                    max_pos_depth,
                    data_dev,
                    &target_rules,
                    &mut narrowed,
                );
                for (sub_rel, is_dir) in narrowed {
                    if is_safe_rel_entry(&sub_rel) && !target_tracked.contains(&sub_rel) && seen_cands.insert(sub_rel.clone()) {
                        let sub_k = if is_dir { "dir" } else { "file" };
                        cand_paths.push(if is_dir { format!("{sub_rel}/") } else { sub_rel.clone() });
                        cand_entries.push((sub_rel, sub_k.to_string(), None));
                    }
                }
            }
        }
        let ignored_target = filter_ignored_paths(abs_path, &cand_paths);
        let target_has_neg = has_negation(&target_rules);
        let mut applied = 0i32;
        for (ent_path, _ent_kind, ent_files_opt) in cand_entries {
            if !ignored_target.contains(&ent_path) {
                continue;
            }
            let final_dst = abs_path.join(&ent_path);
            if fs::symlink_metadata(&final_dst).is_ok() {
                continue;
            }
            let stage_dir = abs_path.join(format!(".sf-warm-{}-{}", std::process::id(), rand_hex(4)));
            let stage_item = stage_dir.join("item");
            let step: Result<(), String> = (|| {
                fs::create_dir_all(&stage_dir).map_err(|e| format!("mkdir stage: {e}"))?;
                let (_, files, _) = clone_entry_strict_cow(
                    &data_root,
                    &ent_path,
                    &stage_item,
                    data_dev,
                    &target_rules,
                    Some(&target_tracked),
                    target_has_neg,
                )?;
                if !target_has_neg {
                    if let Some(ent_files) = ent_files_opt {
                        if files != ent_files {
                            return Err("file count mismatch".to_string());
                        }
                    }
                }
                if !ensure_parent_dirs_no_symlink(abs_path, &ent_path) {
                    return Err("unsafe parent dir".to_string());
                }
                rename_noreplace(&stage_item, &final_dst)?;
                Ok(())
            })();
            if step.is_ok() {
                let _ = fs::remove_dir(&stage_dir);
                applied += 1;
            } else {
                let _ = fs::remove_dir_all(&stage_dir);
            }
        }
        return (applied, stderr_notes);
    }
    (0, stderr_notes)
}

fn collect_narrowed_entries(
    cur_abs: &Path,
    cur_rel: &str,
    depth: usize,
    max_depth: usize,
    root_dev: u64,
    rules: &[WarmRule],
    out: &mut Vec<(String, bool)>,
) {
    if depth >= max_depth {
        return;
    }
    let Ok(rd) = fs::read_dir(cur_abs) else { return };
    let mut names: Vec<String> = rd
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n != ".git")
        .collect();
    names.sort();
    for name in names {
        let rel = format!("{cur_rel}/{name}");
        let abs = cur_abs.join(&name);
        let Ok(md) = fs::symlink_metadata(&abs) else { continue };
        let ft = md.file_type();
        if ft.is_symlink() || file_dev(&md) != root_dev {
            continue;
        }
        let is_dir = ft.is_dir();
        if !is_dir && !ft.is_file() {
            continue;
        }
        match eval_rel_state(rules, &rel, is_dir) {
            MatchState::Included => {
                out.push((rel, is_dir));
                continue;
            }
            MatchState::Excluded => continue,
            MatchState::Unmatched => {}
        }
        if is_dir && depth + 1 < max_depth {
            collect_narrowed_entries(&abs, &rel, depth + 1, max_depth, root_dev, rules, out);
        }
    }
}

/// Atomic no-replace publish: NEVER overwrites an existing file, symlink, empty dir, or non-empty dir.
pub(crate) fn rename_noreplace(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use std::ffi::CString;
        let sc = CString::new(src.to_string_lossy().as_bytes()).map_err(|_| "bad src path".to_string())?;
        let dc = CString::new(dst.to_string_lossy().as_bytes()).map_err(|_| "bad dst path".to_string())?;
        const RENAME_NOREPLACE: libc::c_uint = 1;
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                sc.as_ptr(),
                libc::AT_FDCWD,
                dc.as_ptr(),
                RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let raw = err.raw_os_error().unwrap_or(0);
        if raw == libc::EEXIST {
            return Err("target already exists".to_string());
        }
        if raw == libc::ENOSYS || raw == libc::EINVAL {
            if fs::symlink_metadata(src).map(|m| m.file_type().is_file()).unwrap_or(false) {
                fs::hard_link(src, dst).map_err(|e| format!("publish link: {e}"))?;
                let _ = fs::remove_file(src);
                return Ok(());
            }
        }
        return Err(format!("publish renameat2: {err}"));
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        unsafe extern "C" {
            fn renamex_np(from: *const libc::c_char, to: *const libc::c_char, flags: libc::c_uint) -> libc::c_int;
        }
        const RENAME_EXCL: libc::c_uint = 0x0000_0004;
        let sc = CString::new(src.to_string_lossy().as_bytes()).map_err(|_| "bad src path".to_string())?;
        let dc = CString::new(dst.to_string_lossy().as_bytes()).map_err(|_| "bad dst path".to_string())?;
        let rc = unsafe { renamex_np(sc.as_ptr(), dc.as_ptr(), RENAME_EXCL) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        return Err(format!("publish renamex_np: {err}"));
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        if fs::symlink_metadata(src).map(|m| m.file_type().is_file()).unwrap_or(false) {
            fs::hard_link(src, dst).map_err(|e| format!("publish link: {e}"))?;
            let _ = fs::remove_file(src);
            return Ok(());
        }
        if fs::symlink_metadata(dst).is_ok() {
            return Err("target already exists".to_string());
        }
        fs::rename(src, dst).map_err(|e| format!("publish rename: {e}"))
    }
}

/// Direction 3A shared helper: strictly scans `<room_dir>/mirrors/*.json` (excluding `<self_mirror>.json`)
/// for regular files (`100644`/`100755`) whose `(hash, size)` matches `wanted`, returning up to 2 donor
/// candidates `[donor_name, rel, size]` per hash as JSON object `{ "<hash>": [[donor, rel, size], ...] }`.
pub(crate) fn find_room_donors_rs(
    room_dir: &Path,
    self_mirror: &str,
    wanted: &[(String, i64)],
    max_wall_ms: Option<u64>,
) -> Value {
    let scan_started = std::time::Instant::now();
    let deadline = max_wall_ms.map(std::time::Duration::from_millis);
    find_room_donors_with_clock(room_dir, self_mirror, wanted, || {
        deadline.is_some_and(|d| d.is_zero() || scan_started.elapsed() >= d)
    })
}

fn find_room_donors_with_clock<F: FnMut() -> bool>(
    room_dir: &Path,
    self_mirror: &str,
    wanted: &[(String, i64)],
    mut is_expired: F,
) -> Value {
    if is_expired() {
        return json!({});
    }
    let mut want_map: HashMap<&str, i64> = HashMap::with_capacity(wanted.len());
    for (h, sz) in wanted {
        want_map.insert(h.as_str(), *sz);
    }
    let mut donors: HashMap<String, Vec<Value>> = HashMap::new();
    let mirrors_dir = room_dir.join("mirrors");
    let self_file = format!("{self_mirror}.json");
    let Ok(rd) = fs::read_dir(&mirrors_dir) else { return json!({}) };
    let mut names: Vec<String> = rd
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(".json") && n != &self_file)
        .collect();
    names.sort();
    let mut timed_out = false;
    for entry in names {
        if timed_out || is_expired() {
            break;
        }
        let other_name = &entry[..entry.len() - 5];
        if other_name.is_empty() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(mirrors_dir.join(&entry)) else { continue };
        let Ok(mj) = serde_json::from_str::<Value>(&raw) else { continue };
        let Some(files_obj) = mj.get("files").and_then(|v| v.as_object()) else { continue };
        for (idx, (rel, val)) in files_obj.iter().enumerate() {
            if (idx & 63) == 0 && is_expired() {
                timed_out = true;
                break;
            }
            let Some(arr) = val.as_array() else { continue };
            if arr.len() < 3 {
                continue;
            }
            let Some(h) = arr[0].as_str() else { continue };
            let Some(mode) = arr[1].as_str() else { continue };
            let Some(sz) = arr[2].as_i64() else { continue };
            if (mode == "100644" || mode == "100755") && want_map.get(h) == Some(&sz) {
                let list = donors.entry(h.to_string()).or_default();
                if list.len() < 2 {
                    list.push(json!([other_name, rel, sz]));
                }
            }
        }
    }
    let mut out = serde_json::Map::with_capacity(donors.len());
    for (k, v) in donors {
        out.insert(k, Value::Array(v));
    }
    Value::Object(out)
}

// ---------------------------------------------------------------------------
// C-FFI exports for `pion/station-main` (`station_sys`), matching `sts_dedup_run`
// ---------------------------------------------------------------------------

unsafe fn alloc_json_out(val: &Value, out_len: *mut i64) -> *mut std::ffi::c_void {
    let bytes = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    let ptr = unsafe { libc::malloc(bytes.len() + 1) as *mut u8 };
    if ptr.is_null() {
        if !out_len.is_null() {
            unsafe { *out_len = 0 };
        }
        return std::ptr::null_mut();
    }
    if !bytes.is_empty() {
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    }
    unsafe { *ptr.add(bytes.len()) = 0 };
    if !out_len.is_null() {
        unsafe { *out_len = bytes.len() as i64 };
    }
    ptr as *mut std::ffi::c_void
}

unsafe fn parse_req_json(req_json: *const std::ffi::c_char) -> Option<Value> {
    if req_json.is_null() {
        return None;
    }
    let raw = unsafe { std::ffi::CStr::from_ptr(req_json) };
    serde_json::from_slice::<Value>(raw.to_bytes()).ok()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_worktree_warm_json(
    req_json: *const std::ffi::c_char,
    out_len: *mut i64,
) -> *mut std::ffi::c_void {
    if !out_len.is_null() {
        unsafe { *out_len = 0 };
    }
    let Some(val) = (unsafe { parse_req_json(req_json) }) else {
        return std::ptr::null_mut();
    };
    let repo = val.get("repo").and_then(Value::as_str).unwrap_or("");
    let from = val.get("from").and_then(Value::as_str).filter(|s| !s.is_empty());
    let clear = val.get("clear").and_then(Value::as_bool).unwrap_or(false);
    let (code, stdout, stderr) = run_worktree_warm_rs(repo, from, clear);
    unsafe { alloc_json_out(&json!({ "code": code, "stdout": stdout, "stderr": stderr }), out_len) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_worktree_warm_apply_json(
    req_json: *const std::ffi::c_char,
    out_len: *mut i64,
) -> *mut std::ffi::c_void {
    if !out_len.is_null() {
        unsafe { *out_len = 0 };
    }
    let Some(val) = (unsafe { parse_req_json(req_json) }) else {
        return std::ptr::null_mut();
    };
    let common_dir = val.get("commonDir").and_then(Value::as_str).unwrap_or("");
    let abs_path = val.get("absPath").and_then(Value::as_str).unwrap_or("");
    let (applied, stderr) = apply_warm_snapshot_rs(common_dir, abs_path);
    if !stderr.is_empty() {
        eprint!("{stderr}");
    }
    unsafe { alloc_json_out(&json!({ "applied": applied, "stderr": stderr }), out_len) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_find_room_donors_json(
    req_json: *const std::ffi::c_char,
    out_len: *mut i64,
) -> *mut std::ffi::c_void {
    if !out_len.is_null() {
        unsafe { *out_len = 0 };
    }
    let Some(val) = (unsafe { parse_req_json(req_json) }) else {
        return std::ptr::null_mut();
    };
    let room = val.get("room").and_then(Value::as_str).unwrap_or("");
    let self_mirror = val.get("selfMirror").and_then(Value::as_str).unwrap_or("");
    let mut wanted = Vec::new();
    if let Some(items) = val.get("wanted").and_then(Value::as_array) {
        for it in items {
            if let Some(pair) = it.as_array() {
                if pair.len() >= 2 {
                    if let (Some(h), Some(sz)) = (pair[0].as_str(), pair[1].as_i64()) {
                        wanted.push((h.to_string(), sz));
                    }
                }
            }
        }
    }
    let max_wall_ms = val.get("maxWallMs").and_then(Value::as_u64);
    let out = find_room_donors_rs(Path::new(room), self_mirror, &wanted, max_wall_ms);
    unsafe { alloc_json_out(&out, out_len) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_worktree_warm_rules_and_nested_exclusions() {
        let rules = parse_worktree_include("# c\ntarget/\n!target/private/\n!target/**/*.secret\ndist/\ncache/**/item\n");
        assert!(is_rel_included(&rules, "target", true));
        assert!(!is_rel_included(&rules, "target", false));
        assert!(is_rel_included(&rules, "dist", true));
        assert!(!is_rel_included(&rules, ".env", false));
        assert!(is_descendant_included(&rules, "target/debug/app.bin", false));
        assert!(!is_descendant_included(&rules, "target/private", true));
        assert!(!is_descendant_included(&rules, "target/debug/tok.secret", false));
        // Astra R1 P1-1: `**/` MUST match whole directory segments only, NEVER mid-filename!
        assert!(is_rel_included(&rules, "cache/item", false));
        assert!(is_rel_included(&rules, "cache/a/item", false));
        assert!(is_rel_included(&rules, "cache/a/b/item", false));
        assert!(!is_rel_included(&rules, "cache/myitem", false));
        assert!(!is_rel_included(&rules, "cache/a/myitem", false));
        assert!(!is_rel_included(&rules, "cache/item2", false));
    }

    #[test]
    fn test_exec_git_large_stdin_no_deadlock() {
        // Astra R1 P1-2: 20,000 paths piped to `git check-ignore -z --stdin` must not deadlock!
        let dir = std::env::temp_dir().join(format!(".sf-git-pipe-test-{}-{}", std::process::id(), rand_hex(4)));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(exec_git(&dir, &["init", "-q", "-b", "main"], None).unwrap().0, 0);
        fs::write(dir.join(".gitignore"), "cache/\n").unwrap();
        let rels: Vec<String> = (0..20_000).map(|i| format!("cache/f{i:05}.bin")).collect();
        let ignored = filter_ignored_paths(&dir, &rels);
        assert_eq!(ignored.len(), 20_000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rename_noreplace_preserves_existing_file_and_empty_dir() {
        // Astra R1 P1-3: atomic no-replace NEVER overwrites an existing file OR empty directory!
        let dir = std::env::temp_dir().join(format!(".sf-noreplace-test-{}-{}", std::process::id(), rand_hex(4)));
        fs::create_dir_all(&dir).unwrap();
        let s1 = dir.join("s1");
        let d1 = dir.join("d1");
        fs::write(&s1, b"staged").unwrap();
        fs::write(&d1, b"fresh-build-output").unwrap();
        assert!(rename_noreplace(&s1, &d1).is_err());
        assert_eq!(fs::read(&d1).unwrap(), b"fresh-build-output");

        let sd = dir.join("sd");
        let dd = dir.join("dd");
        fs::create_dir_all(sd.join("inner")).unwrap();
        fs::create_dir_all(&dd).unwrap(); // empty existing dir!
        assert!(rename_noreplace(&sd, &dd).is_err());
        assert!(!dd.join("inner").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_worktree_warm_end_to_end_on_cow_fs() {
        let base_root = std::env::var("STILLFAIL_TEST_COW_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        if !same_cloneable_volume(&base_root, &base_root) {
            return;
        }
        let dir = base_root.join(format!(".sf-rust-warm-test-{}-{}", std::process::id(), rand_hex(4)));
        let repo = dir.join("repo");
        fs::create_dir_all(repo.join("target/debug")).unwrap();
        fs::create_dir_all(repo.join("target/release")).unwrap();
        fs::create_dir_all(repo.join("target/private")).unwrap();
        assert_eq!(exec_git(&repo, &["init", "-q", "-b", "main"], None).unwrap().0, 0);
        exec_git(&repo, &["config", "user.email", "lin@example.com"], None).unwrap();
        exec_git(&repo, &["config", "user.name", "Lin"], None).unwrap();
        fs::write(repo.join(".gitignore"), "target/\n.env\n").unwrap();
        fs::write(repo.join(".worktreeinclude"), "target/\n!target/private/\n!target/**/*.secret\n").unwrap();
        fs::write(repo.join("Cargo.lock"), "v1\n").unwrap();
        exec_git(&repo, &["add", ".gitignore", ".worktreeinclude", "Cargo.lock"], None).unwrap();
        exec_git(&repo, &["commit", "-q", "-m", "init"], None).unwrap();
        let payload = vec![0x5au8; 64 * 1024];
        fs::write(repo.join("target/debug/app.bin"), &payload).unwrap();
        fs::write(repo.join("target/release/rel.bin"), b"rel").unwrap();
        fs::write(repo.join("target/debug/k.secret"), b"nope").unwrap();
        fs::write(repo.join("target/private/p.txt"), b"nope").unwrap();
        fs::write(repo.join(".env"), b"SECRET=1").unwrap();

        let (code, stdout, stderr) = run_worktree_warm_rs(repo.to_str().unwrap(), None, false);
        assert_eq!(code, 0, "warm failed: {stderr}");
        assert!(stdout.contains("warm snapshot"), "stdout={stdout}");

        let wt = dir.join("wt1");
        assert_eq!(exec_git(&repo, &["worktree", "add", "-q", "--detach", wt.to_str().unwrap(), "HEAD"], None).unwrap().0, 0);
        let common = repo.join(".git");
        let (applied, notes) = apply_warm_snapshot_rs(common.to_str().unwrap(), wt.to_str().unwrap());
        assert_eq!(applied, 1, "notes={notes}");
        assert_eq!(fs::read(wt.join("target/debug/app.bin")).unwrap(), payload);
        assert!(!wt.join("target/private").exists());
        assert!(!wt.join("target/debug/k.secret").exists());
        assert!(!wt.join(".env").exists());

        // Astra R1 P2-1: target branch narrows `.worktreeinclude` to `target/debug/` -> derives ONLY `target/debug`!
        assert_eq!(exec_git(&repo, &["checkout", "-q", "-b", "narrow"], None).unwrap().0, 0);
        fs::write(repo.join(".worktreeinclude"), "target/debug/\n!target/**/*.secret\n").unwrap();
        exec_git(&repo, &["add", ".worktreeinclude"], None).unwrap();
        exec_git(&repo, &["commit", "-q", "-m", "narrow"], None).unwrap();
        let wt_narrow = dir.join("wt-narrow");
        assert_eq!(exec_git(&repo, &["worktree", "add", "-q", "--detach", wt_narrow.to_str().unwrap(), "narrow"], None).unwrap().0, 0);
        let (n_applied, n_notes) = apply_warm_snapshot_rs(common.to_str().unwrap(), wt_narrow.to_str().unwrap());
        assert_eq!(n_applied, 1, "narrow notes={n_notes}");
        assert_eq!(fs::read(wt_narrow.join("target/debug/app.bin")).unwrap(), payload);
        assert!(!wt_narrow.join("target/release").exists());
        assert!(!wt_narrow.join("target/debug/k.secret").exists());
        let _ = exec_git(&repo, &["checkout", "-q", "main"], None);

        // Concurrent --clear while LOCK_SH is held must defer!
        let gens = list_warm_generations(&common.join("cow/warm"));
        assert_eq!(gens.len(), 1);
        let guard = lock_shared_nb(&common.join("cow/warm").join(&gens[0]).join("lock")).unwrap().unwrap();
        let (c1, out1, _) = run_worktree_warm_rs(repo.to_str().unwrap(), None, true);
        assert_eq!(c1, 0);
        assert!(out1.contains("busy, deferred"), "out1={out1}");
        drop(guard);
        let (c2, out2, _) = run_worktree_warm_rs(repo.to_str().unwrap(), None, true);
        assert_eq!(c2, 0);
        assert!(out2.contains("cleared 1 warm generation"), "out2={out2}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_worktree_warm_fails_closed_on_non_cow_tmpfs() {
        // Astra R2 P1-1: pure-Pion/Rust warm MUST fail closed on non-CoW FS (e.g. tmpfs) and write 0 generations!
        let mut non_cow_base = None;
        for cand in [PathBuf::from("/dev/shm"), std::env::temp_dir()] {
            if cand.is_dir() && !same_cloneable_volume(&cand, &cand) {
                non_cow_base = Some(cand);
                break;
            }
        }
        let Some(base) = non_cow_base else { return };
        let dir = base.join(format!(".sf-rust-nocow-test-{}-{}", std::process::id(), rand_hex(4)));
        let repo = dir.join("repo");
        fs::create_dir_all(repo.join("target")).unwrap();
        assert_eq!(exec_git(&repo, &["init", "-q", "-b", "main"], None).unwrap().0, 0);
        exec_git(&repo, &["config", "user.email", "lin@example.com"], None).unwrap();
        exec_git(&repo, &["config", "user.name", "Lin"], None).unwrap();
        fs::write(repo.join(".gitignore"), "target/\n").unwrap();
        fs::write(repo.join(".worktreeinclude"), "target/\n").unwrap();
        exec_git(&repo, &["add", ".gitignore", ".worktreeinclude"], None).unwrap();
        exec_git(&repo, &["commit", "-q", "-m", "init"], None).unwrap();
        fs::write(repo.join("target/a.bin"), vec![0xab; 16384]).unwrap();

        let (code, _stdout, stderr) = run_worktree_warm_rs(repo.to_str().unwrap(), None, false);
        assert_ne!(code, 0, "warm must fail closed on non-CoW volume");
        assert!(stderr.to_lowercase().contains("copy-on-write"), "stderr={stderr}");
        assert!(list_warm_generations(&repo.join(".git/cow/warm")).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_excluded_dir_prunes_descendants_in_discover_and_narrow() {
        // Astra R2 P1-3: `target/**/item` + `!target/private/` MUST keep `target/ok/item` and omit `target/private/item`!
        let dir = std::env::temp_dir().join(format!(".sf-prune-test-{}-{}", std::process::id(), rand_hex(4)));
        fs::create_dir_all(dir.join("target/ok")).unwrap();
        fs::create_dir_all(dir.join("target/private")).unwrap();
        fs::write(dir.join("target/ok/item"), b"ok").unwrap();
        fs::write(dir.join("target/private/item"), b"secret").unwrap();
        let rules = parse_worktree_include("target/**/item\n!target/private/\n");
        let root_dev = file_dev(&fs::symlink_metadata(&dir).unwrap());
        let discovered = discover_candidates(&dir, root_dev, &rules);
        assert_eq!(discovered, vec!["target/ok/item".to_string()]);

        let mut narrowed = Vec::new();
        collect_narrowed_entries(&dir.join("target"), "target", 1, 6, root_dev, &rules, &mut narrowed);
        assert_eq!(narrowed, vec![("target/ok/item".to_string(), false)]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_nested_donor_entry_respects_ancestor_exclusions_and_inheritance() {
        // Astra R3 P1: donor warms nested file entry `target/private/item` directly.
        // 1) Target `target/**/item` + `!target/private/` MUST exclude it (ancestor excluded).
        // 2) Target `target/` MUST derive it (ancestor included -> inherited).
        let base_root = std::env::var("STILLFAIL_TEST_COW_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        if !same_cloneable_volume(&base_root, &base_root) {
            return;
        }
        let dir = base_root.join(format!(".sf-rust-nested-anc-{}-{}", std::process::id(), rand_hex(4)));
        let repo = dir.join("repo");
        fs::create_dir_all(repo.join("target/private")).unwrap();
        assert_eq!(exec_git(&repo, &["init", "-q", "-b", "main"], None).unwrap().0, 0);
        exec_git(&repo, &["config", "user.email", "lin@example.com"], None).unwrap();
        exec_git(&repo, &["config", "user.name", "Lin"], None).unwrap();
        fs::write(repo.join(".gitignore"), "target/\n").unwrap();
        fs::write(repo.join(".worktreeinclude"), "target/private/item\n").unwrap();
        exec_git(&repo, &["add", ".gitignore", ".worktreeinclude"], None).unwrap();
        exec_git(&repo, &["commit", "-q", "-m", "init"], None).unwrap();
        fs::write(repo.join("target/private/item"), b"nested-payload").unwrap();

        let (code, _, stderr) = run_worktree_warm_rs(repo.to_str().unwrap(), None, false);
        assert_eq!(code, 0, "warm failed: {stderr}");
        let common = repo.join(".git");

        // Case A: target excludes ancestor `!target/private/` even though `target/**/item` matches leaf
        assert_eq!(exec_git(&repo, &["checkout", "-q", "-b", "excl-anc"], None).unwrap().0, 0);
        fs::write(repo.join(".worktreeinclude"), "target/**/item\n!target/private/\n").unwrap();
        exec_git(&repo, &["add", ".worktreeinclude"], None).unwrap();
        exec_git(&repo, &["commit", "-q", "-m", "excl ancestor"], None).unwrap();
        let wt_excl = dir.join("wt-excl");
        assert_eq!(exec_git(&repo, &["worktree", "add", "-q", "--detach", wt_excl.to_str().unwrap(), "excl-anc"], None).unwrap().0, 0);
        let (a1, _) = apply_warm_snapshot_rs(common.to_str().unwrap(), wt_excl.to_str().unwrap());
        assert_eq!(a1, 0, "excluded ancestor must block nested entry");
        assert!(!wt_excl.join("target/private/item").exists());

        // Case B: target includes ancestor `target/` -> inherits inclusion for nested entry `target/private/item`
        assert_eq!(exec_git(&repo, &["checkout", "-q", "-b", "incl-anc", "main"], None).unwrap().0, 0);
        fs::write(repo.join(".worktreeinclude"), "target/\n").unwrap();
        exec_git(&repo, &["add", ".worktreeinclude"], None).unwrap();
        exec_git(&repo, &["commit", "-q", "-m", "incl ancestor"], None).unwrap();
        let wt_incl = dir.join("wt-incl");
        assert_eq!(exec_git(&repo, &["worktree", "add", "-q", "--detach", wt_incl.to_str().unwrap(), "incl-anc"], None).unwrap().0, 0);
        let (a2, n2) = apply_warm_snapshot_rs(common.to_str().unwrap(), wt_incl.to_str().unwrap());
        assert_eq!(a2, 1, "included ancestor must inherit nested entry: {n2}");
        assert_eq!(fs::read(wt_incl.join("target/private/item")).unwrap(), b"nested-payload");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_find_room_donors_single_large_manifest_deadline() {
        // Astra R3 P2: controllable clock expires mid-manifest so early-section hash is found
        // while late-section hash (after check #3 at idx=192) is NOT scanned/included!
        let dir = std::env::temp_dir().join(format!(".sf-donor-deadline-{}-{}", std::process::id(), rand_hex(4)));
        let mirrors = dir.join("mirrors");
        fs::create_dir_all(&mirrors).unwrap();
        let mut files = serde_json::Map::new();
        let hash_early = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let hash_late = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let hash_other = "cccccccccccccccccccccccccccccccccccccccc";
        for i in 0..512 {
            let h = if i == 5 {
                hash_early
            } else if i == 400 {
                hash_late
            } else {
                hash_other
            };
            files.insert(format!("f{i:04}.bin"), json!([h, "100644", 123]));
        }
        fs::write(mirrors.join("other.json"), serde_json::to_vec(&json!({ "files": files })).unwrap()).unwrap();
        let wanted = vec![(hash_early.to_string(), 123), (hash_late.to_string(), 123)];

        // Controllable clock: expires after 5 checks (pre-check + manifest-check + idx=0,64,128 -> expires at idx=192)
        let mut checks = 0usize;
        let out_mid = find_room_donors_with_clock(&dir, "self", &wanted, || {
            checks += 1;
            checks >= 6
        });
        assert_eq!(out_mid.get(hash_early).and_then(Value::as_array).map(|a| a.len()), Some(1));
        assert!(out_mid.get(hash_late).is_none(), "late hash must NOT be found after mid-manifest deadline");

        // Full scan without expiry finds both
        let out_full = find_room_donors_rs(&dir, "self", &wanted, Some(5000));
        assert_eq!(out_full.get(hash_early).and_then(Value::as_array).map(|a| a.len()), Some(1));
        assert_eq!(out_full.get(hash_late).and_then(Value::as_array).map(|a| a.len()), Some(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_unicode_glob_question_mark_matches_single_scalar_value() {
        // Astra R4 P1-1: `?` must match exactly one Unicode scalar value (ASCII, CJK, supplementary plane)
        // identically across Rust and Node (`/u` RegExp).
        let rules = parse_worktree_include("target/\n!target/?.bin\n");
        assert!(eval_path_with_ancestors(&rules, "target/a.bin", false) == MatchState::Excluded);
        assert!(eval_path_with_ancestors(&rules, "target/图.bin", false) == MatchState::Excluded);
        assert!(eval_path_with_ancestors(&rules, "target/🚀.bin", false) == MatchState::Excluded);
        assert!(!is_descendant_included(&rules, "target/a.bin", false));
        assert!(!is_descendant_included(&rules, "target/图.bin", false));
        assert!(!is_descendant_included(&rules, "target/🚀.bin", false));

        // Multi-char names or slashes must NOT match `?` -> remain Included via `target/`
        assert!(eval_path_with_ancestors(&rules, "target/ab.bin", false) == MatchState::Included);
        assert!(eval_path_with_ancestors(&rules, "target/图图.bin", false) == MatchState::Included);
        assert!(eval_path_with_ancestors(&rules, "target/🚀a.bin", false) == MatchState::Included);
        assert!(is_descendant_included(&rules, "target/ab.bin", false));
        assert!(is_descendant_included(&rules, "target/图图.bin", false));
        assert!(is_descendant_included(&rules, "target/🚀a.bin", false));
        assert!(is_descendant_included(&rules, "target/a/b.bin", false));
    }
}
