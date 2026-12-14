#!/usr/bin/env node
// Structure gate for `pion/client-core` (run by `pion-ui.yml`'s `pion-ui-check`):
//
// 1. Every production source under `packages/*/src/` (any `.pion` file, at any depth, not `*_test.pion`) is at most `MAX_LINES` lines, so no file
//    grows back into a monolith: a new topic or call goes into its domain's file. A file over it is allowed only
//    while listed in `OVER` with the most lines it may have; it may shrink, never grow, and its entry must go as soon
//    as it fits (a stale entry fails too).
// 2. The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document
//    (`get_account_doc(…, "vault_secrets")` / `put_account_doc(…, "vault_secrets")`).
// 3. No `.pion` file under `packages/`, nor under `pion/rules/packages/` (sources and `*_test.pion` alike), calls
//    `debug_assert`: `pionc test --release`
//    and `pionc build` leave it out whole, its condition and any call inside it too, so a check written with it passes
//    unseen in a release build. Check with a `panic` of the file's own (`<file>_must(cond, msg)`), kept in every build.
// 4. No `.pion` file under `packages/` (sources and `*_test.pion` alike: a test's loop keeps what it captured for the
//    rest of the test process just the same) keeps a closure in a cell it reads itself back from. Pion counts
//    references and collects no cycles, so such a closure keeps itself and all it captured until the process ends:
//    - a local function held in a `let mut` (`let mut f = fn(…) { … }`, `let mut f : (…) -> … = …`), which is there to
//      be given again, as a closure calling `f`;
//    - a closure written into a local (`cell[i] = …`, `cell.push(…)`), or into a slot of a local's field
//      (`run.next[0] = …`), that names that local itself, or names a local function let before it that does, by
//      itself or through another (`let step = fn(…) { … cell … }`, then `cell.push(step)`): each name read as the
//      one its `{ … }` blocks let it be where it is said (a `let` seen from the end of its value to the end of its
//      block, a parameter in its function's or closure's body). What a call answers is
//      not the closure it is handed (`timer[0] = after(ms, end)`), and a field's list of waiters
//      (`entry.waiters.push(…)`, `self`'s alike) is let go of as they are told.
//    A loop of steps is a call of its own each, over a small private struct of what it carries, or handed its next step.
//    Rule 4 is a light gate on the shapes such loops were written in (`let mut f = fn(…)`, a local cell's closure naming
//    it), read of the text: it reads no full semantics (a `match` arm's or a `for`'s bindings among what it leaves
//    out), which a `pionc lint` rule on the compiler's tree is to take over.
//
// 5. A bounded view's source (`packages/sync/src/cc_topics_profile_detail.pion`, `cc_topics_profiles_window.pion`, and
//    every `cc_topics_pc_*.pion`) reads what the core keeps of the workspace apart (`pc_*`) alone: it names none of the
//    ways to every station's overview, the workspace's accounts whole or one account's members whole
//    (`BOUNDED_VIEW_REFUSED`), so a read that grows with the workspace cannot be written there.
//
// 6. What a bounded read the scale gate holds is (`test/pc-scale-gate.test.mjs`: an account's page `profileDetail`, where
//    it may be used `profilePlaces`, the accounts' list `profiles`) is what the app reads: each is asked in code of a
//    production source of a package the app ships (`pion/app/packages/stillfail`'s `[dependencies]`, by path, and
//    theirs: never a `*_test.pion` file, a fixture or a test driver), and the list's topic (`evaluate_profiles_topic`)
//    reads it of what is kept, whole (`pw_profiles_whole`) or a window (`pw_profiles_window`), before it makes it as
//    before: so no gate holds a read only its tests make while the app reads it otherwise.
//
// 7. Every operation a UI can name (`client/core-ts/src/ops.ts` `PARAMS`) and every call either core answers by name
//    (this core's `DISPATCHERS` and every function they hand the name to; `client/core-ts/src/core/calls.ts`
//    `parseCall` and the parsers it hands it to) is classed once in `write-classes.json` by how it is
//    shown: `put` (shown at once over its station's overview or agents' memory, `cc_puts.pion`), `watermark` (a read
//    mark shown at once), `outbox` (a message kept and sent behind), `overlay` (a chat's row, or a workspace's name,
//    changed at once over what was said), `carried` (a record kept here and carried to the stations, or the operation
//    that carries one), `server` (shown only as its station or the cloud answers,
//    each under the reason why), `todo` (could be shown at once and is not yet: at most `TODO_MOST`, which only falls),
//    `read` (asks, changes nothing), `local` (this device's alone) or `stream` (live input to an open view). An
//    operation in none, in two, or named nowhere fails, as does a `server` reason left empty and a `put` that
//    `cc_put_specs.pion`'s `PUT_OPS` does not name (or the other way): a write is never left waiting on its station
//    without having been decided so.
//    Each place a function handed the name says it is read: a `match` of it, an `==` or `!=`, a `let` of it as it is
//    (read as that one too), a call handing it on, a request's pattern binding it, a refusal's `message`; another
//    form fails unless `NAME_READ_OTHERWISE` lists that form for that function (`OTHERWISE_FORMS`) and says why no
//    name it answers is left out. Rule 7 reads the calls by how they are written: it holds the forms it lists, and
//    nothing of a way of answering by name it does not know.
// 8. The runtimes a station's page and an account's `uses` list (`present_profile.pion` `PP_RUNTIMES`) are the
//    TypeScript core's (`format.ts` `RUNTIMES`), in its order.
//
// 9. The `doing` topic has one way in and out (`packages/sync/src/cc_call_doing.pion`): no production `.pion` file under
//    `packages/` but `doing.pion` (the tracker) and `cc_call_doing.pion` calls `doing.start(` or `doing.fail(`, so no
//    call puts a row of its own on it beside its policy, or leaves one there no answer settles.
//
// 10. What `cc_call_doing.pion` shows each write as (`call_doing_written`'s arms) is `write-classes.json` decided once
//    more, read of the two alone: every `put`, `overlay`, `carried`, `outbox` and `server` write named exactly once and
//    nothing else named; `OptimisticFailOnly` exactly the `put`s and the workspace rename and project overlays (shown at once by their own
//    engines); and none of those named again among the calls that are no write yet shown under way
//    (`call_doing_asked`). A write added to `write-classes.json` fails until its policy is decided there.
//
// 11. No production source writes a table whose rows are counted in `log_bytes` (store's transcript_room.pion
//    `log_cursor_tables`, read from there and held to schema.ts `LOG_CURSOR_TABLES`) with `INSERT OR IGNORE` or
//    `ON CONFLICT … DO NOTHING`: each has a BEFORE INSERT trigger (`log_bytes_<table>_was`) taking the row it replaces
//    off the count, and an insert ignored as its key is there still runs it while the AFTER INSERT trigger that adds
//    the new row back never does, so the count falls by the kept row's length for good. Keep a row that is there with
//    `INSERT … SELECT … WHERE NOT EXISTS (…)` (no row inserted, no trigger run). Such an insert into a table named by a
//    value carries `uncounted:` and why on its line or the one before. Every table with a BEFORE INSERT trigger is in
//    that list (sync's cc_maint_test.pion, client/core-ts/test/maintenance.test.ts, on real SQLite), and
//    `client/core-ts/scripts/counted-writes.ts` holds the TypeScript core to the same.
//
// 12. A person's lock and a moved workspace's state are verified through the core's one strict cache of signatures
//    checked (`ClientCore::verified_person_crypto`, `vault_core::person_lock_crypto(cache=…)`): no production source
//    outside the test driver `packages/parity_cli` calls `native_person_crypto`, `views_person_crypto` or an uncached
//    `person_lock_crypto()` / `person_lock_crypto(cache=None)` / `person_lock_crypto(cache=Option::None)`, except inside
//    the definitions of `native_person_crypto`, `views_person_crypto` and `person_lock_crypto` themselves, so each
//    signature is checked once a core, not again each time a chain is folded.
//
// 13. Every place in `packages/store/src`, `packages/sync/src` and `packages/core_runtime/src` that writes a station's
//    overview, what is kept beside it (`station_part`, `station_part_profiles`) or whether it fits (`station_fit`), or
//    calls `sql_station_doc_put()` / `sql_station_doc_delete*()` or `(upsert|delete)_station_doc` /
//    `delete_workspace_station_docs` with a kind that is not explicitly non-overview, is listed in
//    `STATION_ROW_WRITERS`, by its file and how many such writes it holds, each with what lets its station's overview go
//    as it is written (`invalidate_overview_cache`, by the `overview` it tells) or why it preserves `station_ov_gen`.
//    The stations' rows kept as last made (`cc_station_rows_memo.pion`) are made again by that alone. A write added,
//    moved or taken away fails until its file's entry says it; one no overview let go of follows still makes every row
//    again (`rows_accounted`), but a write that must is never left to that.
//
//   node pion/client-core/scripts/check-structure.mjs [--self-test]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1500;

// Files still over `MAX_LINES`, each with the most lines it may have until it is split.
const OVER = {};

// Rule 7: the most operations that could be shown at once and are not yet (`write-classes.json` `todo`): only falls.
const TODO_MOST = 0;
const WRITE_CLASSES = ["put", "watermark", "outbox", "overlay", "carried", "server", "todo", "read", "local", "stream"];

// Rule 9: the files that may put a row on the `doing` topic, and the calls that do.
const DOING_OWNERS = new Set(["packages/sync/src/doing.pion", "packages/sync/src/cc_call_doing.pion"]);
const DOING_ROW_CALL = /(?<![A-Za-z0-9_])doing\.(start|fail)\s*\(/g;
// Rule 10: where each call's `doing` policy is decided, the classes of a write, and the policies there are.
const CALL_DOING = "packages/sync/src/cc_call_doing.pion";
const WRITE_KINDS = ["put", "overlay", "carried", "outbox", "server"];
const DOING_POLICIES = ["TrackInFlight", "OptimisticFailOnly", "Silent"];

const ACCOUNT_DOC_CALL = /\b(get|put)_account_doc\s*\(/g;
const DEBUG_ASSERT_CALL = /(?<![A-Za-z0-9_])debug_assert\s*\(/g;
/// The bounded views' sources (rule 5), by their path under `packages/`.
const BOUNDED_VIEW = /^packages\/sync\/src\/(cc_topics_profile_detail|cc_topics_profiles_window|cc_topics_pc_[a-z0-9_]+)\.pion$/;
/// What a bounded view may not name (rule 5): every station's overview, a station's whole, the workspace's accounts whole.
const BOUNDED_VIEW_REFUSED = [
  "profile_rows_cached", "profile_rows_listed", "profiles_stations", "profiles_overview_of", "profile_items", "workspace_profile_items",
  "workspace_profiles", "choose_overview", "overview_raw_cached", "overview_held", "station_overview_read", "get_station_doc",
  "station_view_part", "overview_part", "station_infos", "page_stations", "profile_station_parts",
  // (an account's members whole, a share's whole list, a station's or a share's profiles whole)
  "pc_all_members", "pc_allowed_of", "pc_profiles_of_station", "pc_profiles_of_share", "pc_profiles_hosted_by",
];

/// The bounded reads the scale gate holds (rule 6), each a topic the app must ask.
const GATED_TOPICS = ["profileDetail", "profilePlaces", "profiles"];
/// What the list's topic must read of what is kept before it makes the list as before (rule 6), by the source it is in.
const LIST_TOPIC = { file: "packages/sync/src/cc_topics_workspace.pion", fn: "evaluate_profiles_topic", reads: ["pw_profiles_whole", "pw_profiles_window"], before: "profile_rows_cached" };

/// Rule 13: what writes a station's overview, what is kept beside it, or whether it fits.
const STATION_ROW_WRITE = [
  /(?<![A-Za-z0-9_])(?<!fn\s+)sql_station_overview_upsert\s*\(\s*\)/g,
  /\b(INSERT(\s+OR\s+REPLACE)?\s+INTO|DELETE\s+FROM|UPDATE)\s+station(_fit|_part(_profiles)?)?(?![A-Za-z0-9_])/gi,
];
const STATION_DOC_SQL_CALL = /(?<![A-Za-z0-9_])(?<!fn\s+)sql_station_doc_(put|delete[a-z_]*)\s*\(\s*\)/g;
const STATION_DOC_HELPER_CALL = /(?<![A-Za-z0-9_])(?<!fn\s+)(upsert_station_doc_in_burst|upsert_station_doc|delete_station_doc|delete_workspace_station_docs)\s*\(/g;
const STATION_DOC_NON_OVERVIEW_KIND = /^("usage"|"memory\\n[^"]*"(\s*\+\s*[A-Za-z0-9_.]+)?|drive_doc\([^)]*\)|memory_doc_kind\([^)]*\))$/;
/// Rule 13: each file's writes of rule 13, and what lets the station's overview go (or preserves `station_ov_gen`).
const STATION_ROW_WRITERS = {
  // (store SQL definitions + helper calls for `station`: non-overview callers preserve `station_ov_gen` via `station_brief_cache_preserved`)
  "packages/store/src/chat_list.pion": 11,
  // (store `upsert_station_usage_with_tag` / `trim_held_usage_with_tag`: write only `kind = 'usage'` and preserve `station_ov_gen` via `station_brief_cache_preserved`)
  "packages/store/src/station_usage_store.pion": 2,
  // (store trigger definitions for `station_part` / `station_part_profiles` synced on overview writes)
  "packages/store/src/station_parts.pion": 2,
  // The station upsert and the full or partial writes to both projections share the SSE transaction and OverviewChanged.
  "packages/store/src/station_parts_project.pion": 5,
  // (store `prune_station_memory_kind`: deletes non-overview `memory\n*` rows and calls `station_brief_cache_preserved`)
  "packages/store/src/station_link_previews.pion": 1,
  // (store `put_profile_pace`: deletes legacy non-overview `memory\nprofilePace` row and calls `station_brief_cache_preserved`)
  "packages/store/src/profile_pace.pion": 1,
  // (an `overview` or `overview-patch` written: `OverviewChanged` told, its tally lets it go + `rows_account_step`)
  "packages/sync/src/station_events_sse.pion": 1,
  // (what that write says)
  "packages/sync/src/station_events.pion": 1,
  // (whether it fits, written with the overview above, or where none was kept: `station_rows_of` makes every row
  // again where that wrote)
  "packages/sync/src/overview_fit.pion": 2,
  // (a station's updates kept: `overview_changed` told, its tally lets it go + `rows_account_step`)
  "packages/sync/src/cc_calls_software.pion": 1,
  // (an overview a call answered with: `OverlayApplied(…, "overview", "overview")` told, its tally lets it go + `rows_account_step`)
  "packages/sync/src/cc_calls_choose.pion": 1,
  // (writes only `CONTACT_DOC` (`memory\nlastSeen`) via `run_soon` and calls `station_brief_cache_preserved`)
  "packages/sync/src/cc_station_contact.pion": 1,
  // (a workspace, or a station of it, let go of: `forget_stations` lets their overviews go)
  "packages/sync/src/membership_drop.pion": 2,
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The app's packages (rule 6): what it ships is read of them.
const appRoot = path.resolve(root, "..", "app", "packages");
// `pion/rules`, whose tests CI runs with `--release` alone (`pion-ui.yml`), so held to the same `debug_assert` rule.
const rulesRoot = path.resolve(root, "..", "rules");

function lineCount(text) {
  if (text.length === 0) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function productionSources(base = root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) out.push(`${rel}/${e.name}`);
    }
  };
  const pkgs = path.join(base, "packages");
  for (const pkg of fs.readdirSync(pkgs).sort()) {
    const src = path.join(pkgs, pkg, "src");
    if (fs.existsSync(src)) walk(src, `packages/${pkg}/src`);
  }
  return out;
}

// Every `.pion` file under `packages/`, tests too, each named as `prefix` + its path under `base`.
function allSources(base = root, prefix = "") {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion")) out.push(`${rel}/${e.name}`);
    }
  };
  walk(path.join(base, "packages"), `${prefix}packages`);
  return out;
}

// The `.pion` files checked for `debug_assert`: this workspace's, then `pion/rules`' (named from this workspace).
function assertSources(base = root, rules = rulesRoot) {
  return [...allSources(base), ...allSources(rules, "../rules/")];
}

// The text with every literal's and comment's characters blanked out (newlines kept), so a pattern matched in it is
// code. It reads a `.pion` file as pionc's lexer does (`compiler/src/core/lexer.pion` `lex_impl`):
// - `//` to the line's end (`///|` among them); a `#!` line 1 that is not `#![`; no block comments;
// - `#|` to the line's end: a raw string line, words with no escape or interpolation;
// - `'...'` and `b'...'`, `"..."`: ended by their quote or the line's end (a `\` before the line's end too), a `\` taking
//   the character after it;
// - `"...\{` opens an interpolation: what follows is code (a string, a `{ }` and another interpolation among it, over
//   lines too) until the `}` that closes it at its own depth, and the string goes on after that `}`.
const CODE_ONLY = new Map();

function codeOnly(text) {
  // (several rules read the same file: each made once)
  let code = CODE_ONLY.get(text);
  if (code === undefined) {
    code = codeOnlyOf(text);
    CODE_ONLY.set(text, code);
  }
  return code;
}

function codeOnlyOf(text) {
  const n = text.length;
  const out = text.split("");
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // A string's words from `p` (after its `"`, or after the `}` that closed an interpolation): where they end, and how.
  const words = (p) => {
    while (p < n) {
      const c = text[p];
      if (c === "\n") return [p, "open"];
      if (c === '"') return [p + 1, "closed"];
      if (c === "\\" && p + 1 < n) {
        if (text[p + 1] === "\n") return [p + 1, "open"];
        if (text[p + 1] === "{") return [p + 2, "interp"];
        p += 2;
        continue;
      }
      p++;
    }
    return [p, "open"];
  };
  const depths = [];
  let i = 0;
  if (text.startsWith("#!") && text[2] !== "[") {
    while (i < n && text[i] !== "\n") i++;
    blank(0, i);
  }
  while (i < n) {
    const ch = text[i];
    if ((ch === "/" && text[i + 1] === "/") || (ch === "#" && text[i + 1] === "|")) {
      const from = i;
      while (i < n && text[i] !== "\n") i++;
      blank(from, i);
      continue;
    }
    if (ch === "'" || (ch === "b" && text[i + 1] === "'" && !/[A-Za-z0-9_]/.test(text[i - 1] ?? ""))) {
      const from = i;
      i += ch === "b" ? 2 : 1;
      while (i < n) {
        const c = text[i];
        if (c === "\n") break;
        if (c === "'") {
          i++;
          break;
        }
        if (c === "\\" && i + 1 < n) {
          if (text[i + 1] === "\n") {
            i++;
            break;
          }
          i += 2;
          continue;
        }
        i++;
      }
      blank(from, i);
      continue;
    }
    const resumes = ch === "}" && depths.length > 0 && depths[depths.length - 1] === 0;
    if (ch === '"' || resumes) {
      const [end, how] = words(i + 1);
      blank(i, end);
      if (!resumes && how === "interp") depths.push(0);
      if (resumes && how !== "interp") depths.pop();
      i = end;
      continue;
    }
    if (depths.length > 0) {
      if (ch === "{") depths[depths.length - 1]++;
      else if (ch === "}") depths[depths.length - 1]--;
    }
    i++;
  }
  return out.join("");
}

function debugAsserts(text) {
  const code = codeOnly(text);
  return [...code.matchAll(DEBUG_ASSERT_CALL)].map((m) => code.slice(0, m.index).split("\n").length);
}

// The top-level arguments of the call whose `(` is at `open`: brackets and commas counted in code alone (`code`, what
// `codeOnly` makes of `text`), each argument as `text` has it.
function callArgs(text, code, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        args.push(text.slice(start, i).trim());
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

function plainVaultReads(text) {
  const found = [];
  // (calls found in code alone; their arguments read of the text itself, whose string literals they are)
  const code = codeOnly(text);
  for (const m of code.matchAll(ACCOUNT_DOC_CALL)) {
    const args = callArgs(text, code, m.index + m[0].length - 1);
    if (args.some((a) => a === '"vault_secrets"')) found.push(text.slice(0, m.index).split("\n").length);
  }
  return found;
}

// The index of the bracket that closes the one at `open` in `code` (lines and commas between them alike).
function closeOf(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && --depth === 0) return i;
  }
  return code.length;
}

// From `from` in `code`: where the expression that starts there ends (at a newline, a `;` or a `,` outside any
// bracket it opened, or at a bracket it did not open).
function exprEnd(code, from) {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (ch === "\n" || ch === ";" || ch === ",")) return i;
  }
  return code.length;
}

// The parts of a list written between brackets in `code`, from `from` to `to` (its brackets left out), split at its
// own commas, over lines, a trailing comma making no part: each as `[start, end]`, its spaces left out.
function listParts(code, from, to) {
  const parts = [];
  let depth = 0;
  let at = from;
  for (let i = from; i <= to; i++) {
    const ch = code[i];
    if (i < to && (ch === "(" || ch === "[" || ch === "{")) depth++;
    else if (i < to && (ch === ")" || ch === "]" || ch === "}")) depth--;
    else if (i === to || (depth === 0 && ch === ",")) {
      const part = trimmed(code, at, i);
      if (part[0] < part[1]) parts.push(part);
      at = i + 1;
    }
  }
  return parts;
}

// `[from, to]` of `code` with the white space at either end left out.
function trimmed(code, from, to) {
  while (from < to && /\s/.test(code[from])) from++;
  while (to > from && /\s/.test(code[to - 1])) to--;
  return [from, to];
}

// What a write keeps of the expression written at `[from, to]` of `code`: where each closure (`fn(…) …`) and each
// local name it is made of starts, through `Some(…)` and a tuple's parts, never what a call it makes is given (the
// cell keeps the call's answer).
function keptParts(code, from, to) {
  [from, to] = trimmed(code, from, to);
  const head = code.slice(from, to);
  const some = /^Some\s*\(/.exec(head);
  if (some && closeOf(code, from + some[0].length - 1) === to - 1) {
    return listParts(code, from + some[0].length, to - 1).flatMap(([a, b]) => keptParts(code, a, b));
  }
  if (head.startsWith("(") && closeOf(code, from) === to - 1) {
    return listParts(code, from + 1, to - 1).flatMap(([a, b]) => keptParts(code, a, b));
  }
  if (/^fn\s*\(/.test(head)) return [{ fn: from }];
  if (/^[a-z_][A-Za-z0-9_]*$/.test(head)) return [{ name: head, at: from }];
  return [];
}

// Where the value given after an `=` that ends at `at` starts: on its own line, or on the next where nothing but
// white space or a comment follows the `=` in `text` (a literal, blanked in `code`, is the value and ends there).
function valueStart(code, text, eq) {
  let at = eq;
  while (code[at] === " " || code[at] === "\t") at++;
  if (code[at] !== "\n" || !/^\s*(\/\/.*)?$/.test(text.slice(eq, at))) return at;
  while (/\s/.test(code[at] ?? "")) at++;
  return at;
}

// Whether a type, as written after `:`, is a function's (`(…) -> …`) at its top.
function isFnType(type) {
  const t = type.trim();
  if (!t.startsWith("(")) return false;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "(" || t[i] === "[") depth++;
    else if (t[i] === ")" || t[i] === "]") {
      if (--depth === 0) return t.slice(i + 1).trimStart().startsWith("->");
    }
  }
  return false;
}

// The closure or function whose `fn` is at `at` in `code`: where its parameters (inside their brackets) and its body
// (`{` to `}`) are.
function fnAt(code, at) {
  const open = code.indexOf("(", at);
  const shut = closeOf(code, open);
  let body = shut + 1;
  while (body < code.length && code[body] !== "{") body++;
  return { params: [open + 1, shut], body: [body, closeOf(code, body)] };
}

// The names of a file and where each is seen, as `{ … }` blocks scope them: a `let` from the end of what it is given
// to the end of its block (`fn` its closure where it is given one), a function's or closure's parameter in its body;
// `decl`: where its name is written.
function bindings(code, text) {
  const blocks = [];
  for (let i = 0; i < code.length; i++) if (code[i] === "{") blocks.push([i, closeOf(code, i)]);
  const blockEnd = (at) => {
    let end = code.length;
    for (const [from, to] of blocks) if (from < at && at < to && to < end) end = to;
    return end;
  };
  const out = [];
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])let\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]*)?=(?!=)/dg)) {
    const given = valueStart(code, text, m.index + m[0].length);
    out.push({ name: m[1], decl: m.indices[1][0], from: exprEnd(code, given), to: blockEnd(m.index), fn: /^fn\s*\(/.test(code.slice(given, given + 8)) ? given : undefined });
  }
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])fn(?:\s+[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)?)?\s*(?:\[[^\]\n]*\])?\s*\(/g)) {
    const f = fnAt(code, m.index);
    for (const [a, b] of listParts(code, f.params[0], f.params[1])) {
      const p = /^(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:/d.exec(code.slice(a, b));
      if (p) out.push({ name: p[1], decl: a + p.indices[1][0], from: f.body[0], to: f.body[1] });
    }
  }
  return out;
}

// The lines of `text` (`.pion`) where a closure is kept in a cell it reads itself back from (rule 4), each with what.
function selfCells(text) {
  const code = codeOnly(text);
  const lineAt = (i) => code.slice(0, i).split("\n").length;
  const found = [];
  // A local function held in a `let mut`.
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])let\s+mut\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::([^=\n]*))?=(?!=)/g)) {
    const init = code.slice(valueStart(code, text, m.index + m[0].length));
    if (/^fn\s*\(/.test(init) || (m[2] !== undefined && isFnType(m[2]))) {
      found.push([lineAt(m.index), `\`let mut ${m[1]}\` holds a local function`]);
    }
  }
  const names = bindings(code, text);
  const decls = new Set(names.map((b) => b.decl));
  // What `name` said at `at` is: the binding seen there let last (none: a name of no local said here).
  const seenAt = (name, at) => {
    let best;
    for (const b of names) if (b.name === name && b.from <= at && at <= b.to && (best === undefined || b.from >= best.from)) best = b;
    return best;
  };
  // A closure written into a local that names it: `cell[…] = …` and `cell.push(…)`.
  const writes = [];
  // (a slot may be a local's field, `run.next[0] = …`: what holds it is that local, which the closure must not name;
  // never `self`'s. A list pushed to is a local alone: a field's, `entry.waiters.push(…)`, is let go of as it is told)
  const FIELDS = "(?:\\s*\\.\\s*[a-z_][A-Za-z0-9_]*)*";
  for (const m of code.matchAll(new RegExp(`(?<!:\\s*)(?<![A-Za-z0-9_.])([a-z_][A-Za-z0-9_]*)${FIELDS}\\s*\\[[^\\]\\n]*\\]\\s*=(?!=)`, "g"))) {
    const at = valueStart(code, text, m.index + m[0].length);
    if (m[1] !== "self") writes.push([m.index, m[1], [[at, exprEnd(code, at)]]]);
  }
  for (const m of code.matchAll(/(?<![A-Za-z0-9_.])([a-z_][A-Za-z0-9_]*)\s*\.\s*push\s*\(/g)) {
    const at = m.index + m[0].length;
    writes.push([m.index, m[1], listParts(code, at, closeOf(code, at - 1))]);
  }
  for (const [at, cell, exprs] of writes) {
    const held = seenAt(cell, at);
    // Whether the closure whose `fn` is at `f` names the cell, itself or through the local functions it names, each
    // name read as the one seen where it is said.
    const reaches = (f, seen) => {
      const [from, to] = fnAt(code, f).body;
      for (const m of code.slice(from, to).matchAll(/(?<![A-Za-z0-9_.])[a-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])/g)) {
        if (decls.has(from + m.index)) continue;
        const b = seenAt(m[0], from + m.index);
        if (m[0] === cell && b === held) return true;
        if (b === undefined || b.fn === undefined || seen.has(b)) continue;
        seen.add(b);
        if (reaches(b.fn, seen)) return true;
      }
      return false;
    };
    for (const part of exprs.flatMap(([a, b]) => keptParts(code, a, b))) {
      if (part.fn !== undefined) {
        if (reaches(part.fn, new Set())) {
          found.push([lineAt(at), `a closure naming \`${cell}\` is written into it`]);
          break;
        }
      } else {
        const b = seenAt(part.name, part.at);
        if (b !== undefined && b.fn !== undefined && reaches(b.fn, new Set([b]))) {
          found.push([lineAt(at), `\`${part.name}\`, a local function naming \`${cell}\`, is written into it`]);
          break;
        }
      }
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

function checkSelfCells(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const [line, what] of selfCells(read(rel))) {
      errors.push(`${rel}:${line}: ${what}; a closure kept in a cell it reads itself back from is never let go of (no cycle collector): make each step a call of its own`);
    }
  }
  return errors;
}

function check(files, read, over = OVER) {
  const errors = [];
  const seen = new Set();
  for (const rel of files) {
    const text = read(rel);
    const n = lineCount(text);
    const most = over[rel];
    if (most !== undefined) {
      seen.add(rel);
      if (n > most) errors.push(`${rel}: ${n} lines, more than the ${most} it may have until it is split (${MAX_LINES} is the limit)`);
      else if (n <= MAX_LINES) errors.push(`${rel}: ${n} lines fits in ${MAX_LINES}; delete its entry in OVER (scripts/check-structure.mjs)`);
    } else if (n > MAX_LINES) {
      errors.push(`${rel}: ${n} lines, over the ${MAX_LINES}-line limit; split it by domain into files of the same package`);
    }
    for (const line of plainVaultReads(text)) {
      errors.push(`${rel}:${line}: reads or writes a plain "vault_secrets" account document; the vault is always encrypted`);
    }
  }
  for (const rel of Object.keys(over)) {
    if (!seen.has(rel)) errors.push(`${rel}: listed in OVER but not there; delete its entry`);
  }
  return errors;
}

function checkAsserts(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const line of debugAsserts(read(rel))) {
      errors.push(`${rel}:${line}: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)`);
    }
  }
  return errors;
}

/// Count `(upsert|delete)_station_doc` / `delete_workspace_station_docs` calls whose `kind` arg is not explicitly non-overview.
function countStationDocHelperWrites(code) {
  let n = 0;
  for (const m of code.matchAll(STATION_DOC_HELPER_CALL)) {
    let i = m.index + m[0].length;
    let depth = 1;
    let inStr = false;
    let esc = false;
    let argIdx = 0;
    let argStart = i;
    let kindArg = null;
    for (; i < code.length && depth > 0; i++) {
      const ch = code[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
      if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) {
          if (argIdx === 2) kindArg = code.slice(argStart, i).trim();
          break;
        }
        continue;
      }
      if (ch === "," && depth === 1) {
        if (argIdx === 2) kindArg = code.slice(argStart, i).trim();
        argIdx++;
        argStart = i + 1;
      }
    }
    if (kindArg === null || !STATION_DOC_NON_OVERVIEW_KIND.test(kindArg)) n++;
  }
  return n;
}

/// Rule 13: where `files` (read by `read`) write a station's overview, what is kept beside it, or whether it fits, other
/// than `writers` says.
function checkStationRowWriters(files, read, writers = STATION_ROW_WRITERS) {
  const errors = [];
  const seen = {};
  for (const rel of files) {
    if (!/^packages\/(store|sync|core_runtime)\/src\//.test(rel)) continue;
    // (its comments left out: a `//` after a space or at a line's start, never one in an address)
    const code = read(rel).replace(/(^|\s)\/\/[^\n]*/g, "$1");
    let n = 0;
    for (const re of STATION_ROW_WRITE) n += [...code.matchAll(re)].length;
    n += [...code.matchAll(STATION_DOC_SQL_CALL)].length;
    n += countStationDocHelperWrites(code);
    if (n > 0 || writers[rel] !== undefined) seen[rel] = n;
  }
  for (const [rel, n] of Object.entries(seen)) {
    if (writers[rel] !== n) errors.push(`${rel}: ${n} writes of a station's overview, what is kept beside it or whether it fits, where STATION_ROW_WRITERS says ${writers[rel] ?? 0}: say in its entry what lets the station's overview go as each is written (invalidate_overview_cache)`);
  }
  for (const rel of Object.keys(writers)) {
    if (seen[rel] === undefined) errors.push(`${rel}: listed in STATION_ROW_WRITERS and not read`);
  }
  return errors;
}

/// Rule 5: what a bounded view's source names that it may not.
function checkBoundedViews(files, read) {
  const errors = [];
  for (const rel of files) {
    if (!BOUNDED_VIEW.test(rel)) continue;
    const lines = read(rel).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i].replace(/\/\/.*$/, "");
      for (const name of BOUNDED_VIEW_REFUSED) {
        if (new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(code)) {
          errors.push(`${rel}:${i + 1}: a bounded view names \`${name}\`, a read that grows with the workspace; read what is kept apart (pc_*)`);
        }
      }
    }
  }
  return errors;
}

/// The packages the app ships (rule 6): `stillfail`'s `[dependencies]` of `appRoot`'s packages, by their `path`, and
/// theirs, each named by its directory; `readToml` gives a package's `pion.toml` (none where it has none).
function shippedPackages(readToml, top = "stillfail") {
  const seen = new Set();
  const go = (pkg) => {
    if (seen.has(pkg)) return;
    const toml = readToml(pkg);
    if (toml === null) throw new Error(`rule 6: pion/app/packages/${pkg}/pion.toml is not here`);
    seen.add(pkg);
    let section = "";
    for (const line of toml.split("\n")) {
      const head = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (head) {
        section = head[1].trim();
        continue;
      }
      if (section !== "dependencies") continue;
      const dep = /^\s*[A-Za-z0-9_-]+\s*=\s*\{[^}]*\bpath\s*=\s*"\.\.\/([A-Za-z0-9_-]+)"/.exec(line);
      if (dep) go(dep[1]);
    }
  };
  go(top);
  return [...seen].sort();
}

/// The production sources of the packages the app ships (rule 6), named `<package>/src/<path>`.
function shippedSources(pkgs, base = appRoot) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) out.push(`${rel}/${e.name}`);
    }
  };
  for (const pkg of pkgs) {
    const src = path.join(base, pkg, "src");
    if (fs.existsSync(src)) walk(src, `${pkg}/src`);
  }
  return out;
}

/// Rule 6, of the app's shipped production sources (`files`, read by `read`): each gated topic asked in code there
/// (`topic("<name>"`, `(core.topic)("<name>"`, or a page's list of what it asks, `[("<name>", …`), or what fails.
function checkReached(files, read) {
  const errors = [];
  const found = new Map(GATED_TOPICS.map((t) => [t, null]));
  for (const rel of files) {
    // (every one found: nothing more to read)
    if ([...found.values()].every((w) => w)) break;
    const text = read(rel);
    const code = codeOnly(text);
    for (const t of GATED_TOPICS) {
      if (found.get(t)) continue;
      const re = new RegExp(`(?:\\btopic\\)?\\(|\\[\\()\\s*"${t}"`, "g");
      for (let m; (m = re.exec(text)); ) {
        // (the call's or the list's bracket in code: a comment or a string naming it is not a read)
        if (code[m.index] === text[m.index] && code[m.index] !== " ") {
          found.set(t, rel);
          break;
        }
      }
    }
  }
  for (const [t, where] of found) {
    if (!where) errors.push(`rule 6: no production source the app ships (pion/app/packages, stillfail's [dependencies]) asks \`${t}\`: the scale gate would hold a read the app never makes`);
  }
  return errors;
}

/// Rule 6, of the list's topic (`text`, its source): its function reads what is kept, whole and a window, before it
/// makes the list as before.
function checkListTopic(text, spec = LIST_TOPIC) {
  const code = codeOnly(text);
  const at = code.indexOf(`fn ClientCore::${spec.fn}(`);
  if (at < 0) return [`rule 6: ${spec.file} has no \`${spec.fn}\``];
  const rest = code.slice(at + 1);
  const next = rest.search(/\n(?:pub\s+)?fn\s/);
  const body = code.slice(at, next < 0 ? code.length : at + 1 + next);
  const errors = [];
  const made = body.indexOf(spec.before);
  for (const r of spec.reads) {
    const i = body.search(new RegExp(`\\.${r}\\(`));
    if (i < 0) errors.push(`rule 6: \`${spec.fn}\` never reads the list of what is kept by \`${r}\`: the app's list would be made whole of every station's overview`);
    else if (made >= 0 && i > made) errors.push(`rule 6: \`${spec.fn}\` makes the list as before (\`${spec.before}\`) before it reads it of what is kept by \`${r}\``);
  }
  return errors;
}

// Rule 7's dispatchers: where a call reaches this core by its name (its file, its function). Every function one hands
// the name to is read too, and what it hands it to, so a dispatcher added under one is found with no list to keep.
const DISPATCHERS = [
  ["packages/sync/src/cc_calls.pion", "handle_call"],
  ["packages/protocol/src/router.pion", "handle"],
  ["packages/core_runtime/src/core_runtime.pion", "deliver_request"],
  ["packages/core_runtime/src/dispatch.pion", "dispatch_to_core"],
];
// Not read: `call_station_op` answers `ops.ts`' operations (its `PARAMS`, read whole), and the functions below it only
// class an operation's kind; the others only class a call's name for what it changes.
const NOT_DISPATCHERS = new Set(["call_station_op", "is_credential_changing_op", "affected_topic_for_call"]);
// The ways a function handed the name may say it beside those rule 7 follows, each read by the text around it
// (`before` and `after` the name): a guard on its prefix, the rest after it, a test of whether a list holds it or of a
// pattern, words or a label made with it, a struct carrying it on.
const OTHERWISE_FORMS = {
  prefix: (_b, a) => /^\s*\.starts_with\(/.test(a),
  rest: (_b, a) => /^\s*\.(?:slice|length)\(/.test(a),
  member: (b, _a) => /\.contains\(\s*$/.test(b),
  holds: (_b, a) => /^\s*\.contains\(/.test(a),
  pattern: (b, _a) => /\.is_match\(\s*$/.test(b),
  words: (b, a) => /\+\s*$/.test(b) || /^\s*\+/.test(a) || (/\(\s*(?:"[^"\n]*")?\s*,\s*$/.test(b) && /^\s*\)/.test(a)),
  carried: (b, a) => /[{,]\s*(?:\w+\s*:\s*)?$/.test(b) && /^\s*[,}]/.test(a),
};
// Functions handed the name that say it in those ways, which forms each, and why no name it answers is left out of
// what the arms rule 7 reads name whole: read by hand. A use of another form, or one not listed here, fails.
const NAME_READ_OTHERWISE = {
  handle_call: { forms: ["prefix"], why: "guards on `client.` and `composer.` before its arms, answering nothing by the prefix itself" },
  is_picker_call: { forms: ["prefix"], why: "classes a `chat.tabs.*` name for `call_picker`, which names each it answers in `call_chat_tabs`'s arms" },
  call_picker: { forms: ["rest"], why: "hands what is after `chat.tabs.` to `call_chat_tabs`, whose arms name each `chat.tabs.*` (classed whole from the TypeScript core's `TABS_CALLS`)" },
  call_choose: { forms: ["prefix"], why: "reads which params a `pick.*` call needs, answering nothing by the prefix itself" },
  call_lock: { forms: ["prefix"], why: "guards `lockPrompt.*` before handing the name on to `call_lock_prompt`, which names each" },
  is_device_prefs_write_call: { forms: ["prefix"], why: "classes a `composer.*` or `chat.tabs.*` call as a write of the device's, answering nothing by it" },
  call_station_read: { forms: ["prefix", "words"], why: "reads `move.*`, `connect.*` and `slack.*` again after an answer, each named whole by `ops.ts` `PARAMS`, and names the fiber it runs in" },
  call_put: { forms: ["member", "carried"], why: "takes only what `PUT_OPS` names, each classed `put` (rule 7 holds `PUT_OPS` to them), and carries it to its write" },
  call_ways_set: { forms: ["carried"], why: "carries the name to `ways_set_step`, which hands it to `call_station_op` (`ops.ts` `PARAMS`)" },
  ops_request: { forms: ["holds", "prefix"], why: "reads a station operation's name (`ops.ts` `PARAMS`, read whole) for its path" },
  choose_perform_k: { forms: ["words"], why: "names the fiber its station operation runs in" },
  call_passwords: { forms: ["rest"], why: "reads what is after `password.`, reached only from `handle_call`'s arms naming each `password.*` whole" },
  call_download: { forms: ["rest"], why: "reads what is after `download.`, reached only from `handle_call`'s arms naming each `download.*` whole" },
  plugin_ask_of: { forms: ["rest"], why: "reads what is after `plugin.`, reached only from `handle_call`'s arm naming each `plugin.*` whole" },
  is_vault_call_here: { forms: ["prefix"], why: "classes a `vault.*` name for where it is answered; each is named whole by `call_vault`'s arms" },
  comma_unsupported: { forms: ["words"], why: "says the name in the words of a refusal" },
  invalid_params: { forms: ["carried"], why: "says the name in the words of a refusal" },
  start: { forms: ["carried"], why: "keeps the name of a call being done for `doing`, answering nothing by it" },
  coalesce_key: { forms: ["words"], why: "keys an in-flight ask by its call name, station and profile id, answering nothing by it" },
};
// Test drivers, answering no app (`pion/client-core/AGENTS.md`).
const DRIVERS = ["packages/parity_cli/", "packages/live_shell_smoke/", "packages/alloc_gate/"];
const CALL_NAME = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)*$/;

/// The top-level functions of `.pion` sources `files` (read by `read`): by bare name, each its file, the names of its
/// `String` parameters in order, and (made only as it is read: few are) its text with comment lines blanked and its
/// code alone (`codeOnly`).
function pionFunctions(files, read) {
  const fns = new Map();
  for (const rel of files) {
    if (DRIVERS.some((d) => rel.startsWith(d))) continue;
    const raw = read(rel);
    let made = null;
    const file = () => {
      if (made === null) {
        // (a line that is only a comment, blanked: its words name no call)
        const text = raw.split("\n").map((l) => (/^\s*\/\//.test(l) ? " ".repeat(l.length) : l)).join("\n");
        made = { text, code: codeOnly(text) };
      }
      return made;
    };
    const heads = [...raw.matchAll(/^(?:pub\s+)?fn\s+(?:\w+::)?(\w+)(?:\[[^\]]*\])?\(([^)]*)\)/gm)];
    for (let i = 0; i < heads.length; i++) {
      const m = heads[i];
      const names = m[2].split(",").map((p) => /^\s*(\w+)~?\s*:\s*(\S+?)\s*$/.exec(p)).filter((x) => x && x[1] !== "self").map((x) => (x[2] === "String" ? x[1] : ""));
      const from = m.index;
      const next = i + 1 < heads.length ? heads[i + 1].index : raw.length;
      let body = null;
      const of = () => {
        if (body === null) {
          const { text, code } = file();
          const top = code.slice(from + m[0].length, next).search(/\n(?:pub\s+|priv\s+)?(?:let|struct|enum|type|impl|trait|test)\s/);
          const end = top < 0 ? next : from + m[0].length + top;
          body = { body: text.slice(from, end), code: code.slice(from, end) };
        }
        return body;
      };
      const list = fns.get(m[1]) ?? [];
      list.push({ rel, names, of });
      fns.set(m[1], list);
    }
  }
  return fns;
}

/// Rule 7's Pion names: what the dispatchers (and every function they hand the name to) answer by name: the arms of a
/// `match <name> {` and each `<name> == "…"`. Each name with where it is answered.
function pionCallNames(fns, seeds = DISPATCHERS, skip = NOT_DISPATCHERS, otherwise = NAME_READ_OTHERWISE) {
  const names = new Map();
  // (a function handed the name that neither matches it, compares it, lets it under another name nor hands it on:
  // what it answers by that name is read nowhere here, so it is said, never passed over)
  names.unread = [];
  names.reached = new Set();
  const seen = new Set();
  const queue = seeds.map(([rel, fn]) => [fn, "call_name", rel]);
  while (queue.length > 0) {
    const [fn, v, only] = queue.shift();
    if (skip.has(fn) || seen.has(`${fn}/${v}/${only ?? ""}`)) continue;
    seen.add(`${fn}/${v}/${only ?? ""}`);
    for (const d of fns.get(fn) ?? []) {
      if (only && d.rel !== only) continue;
      names.reached.add(fn);
      const def = { rel: d.rel, ...d.of() };
      const where = `${def.rel} ${fn}`;
      const add = (n) => { if (CALL_NAME.test(n) && !names.has(n)) names.set(n, where); };
      // (each place the name is said, read one of the ways followed below; one said any other way is said)
      const code = def.code;
      // (a field of a struct written or a pattern of one, \`{ name: … }\`, is no use of it)
      const uses = [...code.matchAll(new RegExp(`(?<![.\\w])${v}(?![\\w])(?!\\s*:(?!:))`, "g"))].map((m) => m.index);
      const covered = new Set();
      // (its parameter, in the function's head)
      const head = code.indexOf("{");
      for (const at of uses) if (head < 0 || at < head) covered.add(at);
      // (bound again by the request's pattern, \`CoreRequest::Call(id, call_name, …)\`, as the dispatcher is handed it)
      for (const m of code.matchAll(/CoreRequest::Call\(([^()]*)\)/g)) {
        for (const u of uses) if (u > m.index && u < m.index + m[0].length) covered.add(u);
      }
      // (said in the words of a refusal: \`message: name\`, \`message: "…" + name\`)
      for (const m of code.matchAll(new RegExp(`\\bmessage\\s*:\\s*(?:(?:"[^"\\n]*")?\\s*\\+\\s*)?(${v})(?![\\w])`, "g"))) covered.add(m.index + m[0].lastIndexOf(v));
      // (where it is let, as another's alias: \`let name = call_name\`)
      for (const a of code.matchAll(new RegExp(`\\blet\\s+(${v})\\s*(?::\\s*String\\s*)?=`, "g"))) covered.add(a.index + a[0].indexOf(v, 3));
      // (the name let again under another, as it is: \`let name = call_name\`, read as that one too)
      for (const a of code.matchAll(new RegExp(`\\blet\\s+(\\w+)\\s*(?::\\s*String\\s*)?=\\s*(${v})\\s*(?:\\n|;)`, "g"))) {
        covered.add(a.index + a[0].lastIndexOf(v));
        queue.push([fn, a[1], d.rel]);
      }
      for (const m of code.matchAll(new RegExp(`\\bmatch\\s+${v}\\s*\\{`, "g"))) {
        covered.add(m.index + m[0].indexOf(v, 5));
        const open = m.index + m[0].length - 1;
        let depth = 0, k = open;
        for (; k < code.length; k++) {
          if (code[k] === "{") depth++;
          else if (code[k] === "}" && --depth === 0) break;
        }
        const block = def.body.slice(open + 1, k);
        for (const a of block.matchAll(/^\s*((?:\|?\s*"[^"\n]+"\s*)+)(?:if [^\n]*?)?=>/gm)) for (const n of a[1].matchAll(/"([^"]+)"/g)) add(n[1]);
      }
      for (const a of def.body.matchAll(new RegExp(`(?<![.\\w])${v}\\s*[!=]=\\s*"([^"]+)"`, "g"))) {
        covered.add(a.index);
        add(a[1]);
      }
      // (what it hands the name to, as which of that function's \`String\` parameters)
      for (const c of code.matchAll(new RegExp(`(?<![\\w])(\\w+)\\(`, "g"))) {
        if (!fns.has(c[1]) || c[1] === fn) continue;
        const open = c.index + c[0].length - 1;
        const args = callArgs(def.body, code, open).map((a) => a.replace(/^\w+\s*=\s*/, ""));
        const at = args.indexOf(v);
        if (at < 0) continue;
        // (the place it is said in the call: the uses between its parentheses that stand alone as an argument)
        let depth = 0, close = open;
        for (; close < code.length; close++) {
          if (code[close] === "(") depth++;
          else if (code[close] === ")" && --depth === 0) break;
        }
        for (const u of uses) {
          if (u <= open || u >= close) continue;
          const before = code.slice(open + 1, u).replace(/\w+\s*=\s*$/, "");
          const after = code.slice(u + v.length);
          if (/(^|,)\s*$/.test(before) && /^\s*[,)]/.test(after)) covered.add(u);
        }
        for (const d of fns.get(c[1])) if (d.names[at]) queue.push([c[1], d.names[at], d.rel]);
      }
      // (a name let again as another, not as it is: what is said after it in its block is that one, not the name)
      for (const m of code.matchAll(new RegExp(`\\blet\\s+${v}\\s*(?::[^=]*)?=(?!=)\\s*(?!${v}\\s*(?:\\n|;))`, "g"))) {
        let depth = 0, end = m.index;
        for (; end < code.length; end++) {
          if (code[end] === "{") depth++;
          else if (code[end] === "}" && --depth < 0) break;
        }
        for (const u of uses) if (u >= m.index && u < end) covered.add(u);
      }
      {
        const forms = otherwise[fn]?.forms ?? [];
        const left = uses.filter((u) => !covered.has(u) && !forms.some((f) => OTHERWISE_FORMS[f](code.slice(Math.max(0, u - 40), u), code.slice(u + v.length, u + v.length + 40))));
        if (left.length > 0) names.unread.push(`${where} (as \`${v}\`, line ${def.body.slice(0, left[0]).split("\n").length} of it: \`${code.slice(Math.max(0, left[0] - 24), left[0] + v.length + 12).replace(/\s+/g, " ").trim()}\`)`);
      }
    }
  }
  return names;
}

/// The body of TypeScript function `name` in `text` ("" if none).
function tsFunction(text, name) {
  const at = text.search(new RegExp(`function ${name}\\s*\\(`));
  if (at < 0) return "";
  const open = at + text.slice(at).search(/\)\s*(?::[^{]*)?\{\s*\n/);
  const brace = text.indexOf("{", open);
  let depth = 0;
  for (let k = brace; k < text.length; k++) {
    if (text[k] === "{") depth++;
    else if (text[k] === "}" && --depth === 0) return text.slice(brace, k + 1);
  }
  return text.slice(brace);
}

/// Rule 7's TypeScript names: what `client/core-ts/src/core/calls.ts` `parseCall` (`callsText`) takes by name: its
/// `case`s and `name ===`s, its flows' prefixes with their actions, its `<prefix>` + `*_CALLS` tables, the imported
/// `CALLS` lists it takes whole, and the dotted names the parsers it hands `name` to take (`readModule(<import path>)`).
function tsCallNames(callsText, readModule) {
  const names = new Map();
  const add = (n, where) => { if (CALL_NAME.test(n) && !names.has(n)) names.set(n, where); };
  const scan = (body, where, dotted) => {
    for (const m of body.matchAll(/case\s+"([^"]+)"\s*:/g)) if (!dotted || m[1].includes(".")) add(m[1], where);
    for (const m of body.matchAll(/(?<![.\w])name\s*===\s*"([^"]+)"/g)) if (!dotted || m[1].includes(".")) add(m[1], where);
  };
  const body = tsFunction(callsText, "parseCall");
  scan(body, "calls.ts parseCall", false);
  for (const m of body.matchAll(/\[\s*"([^"]+\.)",\s*\[([^\]]*)\]/g)) for (const a of m[2].matchAll(/"([^"]+)"/g)) add(m[1] + a[1], "calls.ts flows");
  for (const m of body.matchAll(/name\.startsWith\("([^"]+)"\)\s*&&\s*(\w+)\.includes/g)) {
    const t = new RegExp(`const ${m[2]}\\s*=\\s*\\[([^\\]]*)\\]`).exec(callsText);
    if (t) for (const a of t[1].matchAll(/"([^"]+)"/g)) add(m[1] + a[1], `calls.ts ${m[2]}`);
  }
  for (const m of body.matchAll(/\b(\w+)\.includes\(name\)/g)) {
    const imp = new RegExp(`import \\{[^}]*\\bCALLS as ${m[1]}\\b[^}]*\\} from "([^"]+)"`).exec(callsText);
    const t = imp && /export const CALLS\s*=\s*\[([^\]]*)\]/.exec(readModule(imp[1]) ?? "");
    if (t) for (const a of t[1].matchAll(/"([^"]+)"/g)) add(a[1], imp[1]);
  }
  for (const m of body.matchAll(/\b(parse[A-Z]\w*)\(name\b/g)) {
    const imp = new RegExp(`import \\{[^}]*\\b${m[1]}\\b[^}]*\\} from "([^"]+)"`).exec(callsText);
    if (imp) scan(tsFunction(readModule(imp[1]) ?? "", m[1]), `${imp[1]} ${m[1]}`, true);
  }
  return names;
}

// Rule 8: the runtimes a station's page and an account's `uses` list (`present_profile.pion` `PP_RUNTIMES`) are the
// TypeScript core's (`format.ts` `RUNTIMES`), in its order: one left out lists no account of it and none of its models.
function runtimesOf(text, name) {
  const m = new RegExp(`${name}\\s*(?::[^=]*)?=\\s*\\[([^\\]]*)\\]`).exec(text);
  return m === null ? null : [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
}
function checkRuntimes(tsText, pionText) {
  const ts = runtimesOf(tsText, "export const RUNTIMES");
  const pion = runtimesOf(pionText, "let PP_RUNTIMES");
  if (ts === null || pion === null) return ["rule 8: format.ts `RUNTIMES` or present_profile.pion `PP_RUNTIMES` not found"];
  return ts.join() === pion.join() ? [] : [`rule 8: present_profile.pion PP_RUNTIMES [${pion.join(", ")}] is not format.ts RUNTIMES [${ts.join(", ")}]`];
}

// Rule 11: the tables counted in `log_bytes` (store's transcript_room.pion `log_cursor_tables`, which are schema.ts
// `LOG_CURSOR_TABLES`'), and the writes into one that skip a row whose key is there (its BEFORE INSERT trigger run, its
// AFTER INSERT one not). An insert that skips into a table it names by a value (`"INSERT OR IGNORE INTO " + t`) is
// refused too unless `uncounted:` on its line or the one before says why none of those tables is counted. Lines that
// are comments are not read.
function countedTablesOf(pionText) {
  const m = /fn log_cursor_tables\(\)[^{]*\{\s*\[([^\]]*)\]/.exec(pionText.replace(/\/\/.*$/gm, ""));
  return m === null ? null : [...m[1].matchAll(/\(\s*"([^"]+)"/g)].map((x) => x[1]);
}
function tsLogTablesOf(tsText) {
  const m = /export const LOG_CURSOR_TABLES\b[^=]*=\s*\[([\s\S]*?)\];/.exec(tsText.replace(/\/\/.*$/gm, ""));
  return m === null ? null : [...m[1].matchAll(/\[\s*"([^"]+)"/g)].map((x) => x[1]);
}
const NAMED_BY_VALUE = /(?:["'`]\s*\+|\$\{)/.source;
function countedSkips(text, tables) {
  const lines = text.split("\n");
  // (a comment not read, whole lines' and what ends one)
  const code = lines.map((l) => l.replace(/\/\/.*$/, "")).join("\n");
  const names = tables.join("|");
  const found = [];
  const at = (m) => code.slice(0, m.index).split("\n").length;
  for (const re of [
    new RegExp(`\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\s+(?:${names})\\b`, "gi"),
    new RegExp(`\\bINTO\\s+(?:${names})\\b[^;]{0,400}?\\bON\\s+CONFLICT\\b[^;]{0,200}?\\bDO\\s+NOTHING\\b`, "gi"),
  ]) for (const m of code.matchAll(re)) found.push(at(m));
  for (const re of [
    new RegExp(`\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\s*${NAMED_BY_VALUE}`, "gi"),
    new RegExp(`\\bINTO\\s*${NAMED_BY_VALUE}[^;]{0,400}?\\bON\\s+CONFLICT\\b[^;]{0,200}?\\bDO\\s+NOTHING\\b`, "gi"),
  ]) {
    for (const m of code.matchAll(re)) {
      const line = at(m);
      if (!/uncounted:/.test(lines[line - 1]) && !(line > 1 && /uncounted:/.test(lines[line - 2]))) found.push(line);
    }
  }
  return found.sort((a, b) => a - b);
}
function checkCountedWrites(files, read, pionTables, tsTables) {
  if (pionTables === null || tsTables === null) return ["rule 11: transcript_room.pion `log_cursor_tables` or schema.ts `LOG_CURSOR_TABLES` not found"];
  if (pionTables.join() !== tsTables.join()) return [`rule 11: transcript_room.pion log_cursor_tables [${pionTables.join(", ")}] is not schema.ts LOG_CURSOR_TABLES [${tsTables.join(", ")}]`];
  const errors = [];
  for (const rel of files) {
    for (const line of countedSkips(read(rel), pionTables)) {
      errors.push(`${rel}:${line}: an insert that skips a row already there, into a table counted in log_bytes (${pionTables.join(", ")}) or one named by a value with no \`uncounted:\` reason, runs its BEFORE INSERT trigger alone, taking the kept row off the count; insert with WHERE NOT EXISTS instead`);
    }
  }
  return errors;
}

// Rule 12: what verifies a person's lock without the core's cache, and the narrow definitions where it may appear.
const PERSON_CRYPTO_CALL = /(?<![A-Za-z0-9_])(native_person_crypto|views_person_crypto|person_lock_crypto)\s*\(/g;
const PERSON_CRYPTO_HOME = new Map([
  ["packages/sync/src/lock_bridge.pion", "native_person_crypto"],
  ["packages/views/src/lock_view_crypto.pion", "views_person_crypto"],
]);
const NONE_CACHE_VALUE = /^(?:\(\s*)*(?:Option::)?None(?:\s*\))*$/;
function fnBodyRange(code, name) {
  const m = new RegExp(`\\bfn\\s+${name}\\s*\\(`).exec(code);
  if (!m) return null;
  const open = code.indexOf("{", m.index + m[0].length);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") {
      depth--;
      if (depth === 0) return [open, i];
    }
  }
  return null;
}
function uncachedPersonCrypto(text, allowedFn = null) {
  const found = [];
  const code = codeOnly(text);
  const allowed = allowedFn ? fnBodyRange(code, allowedFn) : null;
  for (const m of code.matchAll(PERSON_CRYPTO_CALL)) {
    if (/\bfn\s+$/.test(code.slice(Math.max(0, m.index - 8), m.index))) continue;
    if (allowed && m[1] === "person_lock_crypto" && m.index > allowed[0] && m.index < allowed[1]) continue;
    const args = callArgs(text, code, m.index + m[0].length - 1);
    if (m[1] === "person_lock_crypto") {
      const cached = args.some((a) => {
        const cm = /^cache\s*=\s*(.+)$/s.exec(a);
        return cm !== null && !NONE_CACHE_VALUE.test(cm[1].trim());
      });
      if (cached) continue;
    }
    found.push([text.slice(0, m.index).split("\n").length, m[1]]);
  }
  return found;
}
function checkPersonCrypto(files, read) {
  const errors = [];
  for (const rel of files) {
    if (rel.startsWith("packages/parity_cli/")) continue;
    const allowedFn = PERSON_CRYPTO_HOME.get(rel) ?? null;
    for (const [line, name] of uncachedPersonCrypto(read(rel), allowedFn)) {
      errors.push(`rule 12: ${rel}:${line}: \`${name}\` verifies a person's lock without the core's cache; use \`self.verified_person_crypto()\` or take the crypto as a parameter`);
    }
  }
  return errors;
}

/// Rule 7's names: `ops.ts`' `PARAMS` keys, and every name either core answers (`pionCallNames`, `tsCallNames`).
function operationNames(opsText, ...answered) {
  const names = new Set();
  const a = opsText.indexOf("export const PARAMS");
  const b = a < 0 ? -1 : opsText.indexOf("\n};", a);
  if (a >= 0 && b > a) for (const m of opsText.slice(a, b).matchAll(/^\s+"([^"]+)":/gm)) names.add(m[1]);
  for (const map of answered) for (const n of map.keys()) names.add(n);
  return names;
}

/// Rule 7: what `classes` (write-classes.json) gets wrong of `names`, and of `putOps` (`PUT_OPS`).
function checkWriteClasses(classes, names, putOps, todoMost = TODO_MOST) {
  const errors = [];
  const at = new Map();
  for (const [kind, v] of Object.entries(classes)) {
    if (kind === "about") continue;
    if (!WRITE_CLASSES.includes(kind)) {
      errors.push(`write-classes.json: \`${kind}\` is no class (${WRITE_CLASSES.join(", ")})`);
      continue;
    }
    const groups = kind === "server" ? Object.entries(v) : [["", v]];
    for (const [why, list] of groups) {
      if (kind === "server" && why.trim() === "") errors.push("write-classes.json: a `server` group says no reason why");
      for (const n of list) {
        if (at.has(n)) errors.push(`write-classes.json: \`${n}\` is in \`${at.get(n)}\` and \`${kind}\``);
        else at.set(n, kind);
      }
    }
  }
  for (const n of names) if (!at.has(n)) errors.push(`write-classes.json: \`${n}\` is in no class: decide how it is shown`);
  for (const n of at.keys()) if (!names.has(n)) errors.push(`write-classes.json: \`${n}\` names no operation or call`);
  const todo = (classes.todo ?? []).length;
  if (todo > todoMost) errors.push(`write-classes.json: ${todo} \`todo\`, more than TODO_MOST (${todoMost}): show it at once or decide it is the station's`);
  if (todo < todoMost) errors.push(`write-classes.json: ${todo} \`todo\`, fewer than TODO_MOST (${todoMost}): take TODO_MOST down to it`);
  const put = new Set(classes.put ?? []);
  for (const n of putOps) if (!put.has(n)) errors.push(`cc_put_specs.pion: PUT_OPS names \`${n}\`, not a \`put\` in write-classes.json`);
  for (const n of put) if (!putOps.has(n)) errors.push(`write-classes.json: \`${n}\` is a \`put\` PUT_OPS does not name`);
  return errors;
}

/// Rule 9: each place a production source but the tracker and the policy's own puts a row on `doing`.
function checkDoingRows(files, read) {
  const errors = [];
  for (const rel of files) {
    if (DOING_OWNERS.has(rel)) continue;
    const code = codeOnly(read(rel));
    for (const m of code.matchAll(DOING_ROW_CALL)) {
      const line = code.slice(0, m.index).split("\n").length;
      errors.push(`${rel}:${line}: calls doing.${m[1]}( itself; a call's row on \`doing\` is begun and settled by cc_call_doing.pion alone (its policy, begin_call_doing / finish_call, doing_fail_brief)`);
    }
  }
  return errors;
}

/// The body of `fn <name>(` in `text` (to its closing `}` at the line's start), null where there is none.
function fnBodyOf(text, name) {
  const at = text.search(new RegExp(`\\bfn ${name}\\(`));
  if (at < 0) return null;
  const end = text.indexOf("\n}\n", at);
  return text.slice(at, end < 0 ? text.length : end);
}

/// A `match`'s arms in `body`: each string pattern (`"a" | "b"`, over lines) with what follows its `=>`.
function armsOf(body) {
  const out = [];
  for (const m of body.matchAll(/((?:"[^"\n]+"\s*\|\s*)*"[^"\n]+")\s*=>\s*([^\n]*)/g)) {
    for (const n of m[1].matchAll(/"([^"\n]+)"/g)) out.push([n[1], m[2].trim()]);
  }
  return out;
}

/// Rule 10: what `text` (cc_call_doing.pion) gets wrong of `classes` (write-classes.json).
function checkCallDoing(classes, text) {
  const errors = [];
  const written = fnBodyOf(text ?? "", "call_doing_written");
  const asked = fnBodyOf(text ?? "", "call_doing_asked");
  if (written === null || asked === null) return [`${CALL_DOING}: \`call_doing_written\` or \`call_doing_asked\` not found`];
  const writes = new Map();
  for (const kind of WRITE_KINDS) {
    const groups = kind === "server" ? Object.values(classes.server ?? {}) : [classes[kind] ?? []];
    for (const list of groups) for (const n of list) writes.set(n, kind);
  }
  const optimistic = new Set([...(classes.put ?? []), ...(classes.overlay ?? []).filter((n) => n === "workspace.rename" || n.startsWith("project."))]);
  const seen = new Map();
  for (const [n, what] of armsOf(written)) {
    const m = /^Some\(CallDoingPolicy::(\w+)\)$/.exec(what);
    if (m === null || !DOING_POLICIES.includes(m[1])) {
      errors.push(`${CALL_DOING}: call_doing_written says \`${n}\` is \`${what}\`, no Some(CallDoingPolicy::…) of ${DOING_POLICIES.join(", ")}`);
      continue;
    }
    if (seen.has(n)) errors.push(`${CALL_DOING}: call_doing_written names \`${n}\` twice`);
    seen.set(n, m[1]);
    if (!writes.has(n)) errors.push(`${CALL_DOING}: call_doing_written names \`${n}\`, no write of write-classes.json (${WRITE_KINDS.join(", ")})`);
    else if (optimistic.has(n) !== (m[1] === "OptimisticFailOnly")) {
      errors.push(`${CALL_DOING}: \`${n}\` is \`${m[1]}\`; OptimisticFailOnly is the \`put\`s and workspace.rename and project overlays, each shown at once by its own engine`);
    }
  }
  for (const [n, kind] of writes) {
    if (!seen.has(n)) errors.push(`${CALL_DOING}: \`${n}\` (\`${kind}\` in write-classes.json) has no doing policy: decide it in call_doing_written`);
  }
  for (const [n] of armsOf(asked)) {
    if (writes.has(n)) errors.push(`${CALL_DOING}: call_doing_asked names \`${n}\`, a write of write-classes.json whose policy is call_doing_written's`);
  }
  return errors;
}

function putOpsOf(text) {
  const m = /let PUT_OPS : Array\[String\] = \[([^\]]*)\]/.exec(text);
  return new Set(m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : []);
}

function selfTest() {
  const assert = (cond, what) => {
    if (!cond) {
      console.error(`check-structure self-test failed: ${what}`);
      process.exit(1);
    }
  };
  const lines = (n) => "x\n".repeat(n);
  // OVER as it stands, and a made-up one for the rules of a listed file (OVER may be empty).
  const run = (files, listed = OVER) => check(Object.keys(files), (rel) => files[rel], listed);
  const over = Object.fromEntries(Object.entries(OVER).map(([rel, most]) => [rel, lines(most)]));
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES) }).length === 0, "a file at the limit passes");
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES + 1) }).length === 1, "a file over the limit fails");
  const first = "packages/a/src/big.pion";
  const most = MAX_LINES + 100;
  const listed = { [first]: most };
  assert(run({ [first]: lines(most) }, listed).length === 0, "a listed file at its most passes");
  assert(run({ [first]: lines(most + 1) }, listed).length === 1, "a listed file that grew fails");
  assert(run({ [first]: lines(MAX_LINES) }, listed).length === 1, "a listed file that fits fails until unlisted");
  assert(run({}, listed).length === 1, "a listed file that is gone fails");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_secrets")').length === 1, "one-line read found");
  assert(plainVaultReads('let _ = store::put_account_doc(\n    db,\n    "vault_secrets",\n    "[]",\n  )').length === 1, "multi-line write found");
  assert(plainVaultReads('store::get_account_doc(self.db(), "vault_secrets")').length === 1, "a call as the first argument found");
  assert(plainVaultReads('get_account_doc(dbs[pick(a, b)], "vault_secrets")').length === 1, "nested brackets found");
  assert(plainVaultReads('put_account_doc(db, "vault_secrets", "[{\\"a\\":\\"(\\"}]")').length === 1, "a body with brackets in a string found");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_status")').length === 0, "other documents pass");
  assert(plainVaultReads('store::get_account_doc(db, name) // "vault_secrets"').length === 0, "a name outside the call passes");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "check-structure-"));
  try {
    for (const f of ["packages/a/src/a.pion", "packages/a/src/a_test.pion", "packages/a/src/deep/b.pion", "packages/a/native/c.pion", "packages/a/README.md", "rules/packages/r/src/r.pion", "rules/packages/r/r_test.pion"]) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f), "");
    }
    const found = productionSources(tmp).join(",");
    const ruled = assertSources(tmp, path.join(tmp, "rules")).join(",");
    assert(ruled === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion,../rules/packages/r/r_test.pion,../rules/packages/r/src/r.pion", `pion/rules walked for debug_assert too, tests at a package's top too: ${ruled}`);
    assert(found === "packages/a/src/a.pion,packages/a/src/deep/b.pion", `sources walked at any depth under src/, tests left out: ${found}`);
    const raw = "packages/a/src/a_test.pion";
    fs.writeFileSync(path.join(tmp, raw), 'test "t" {\n  let s =\n    #|a "quote\n  debug_assert(s == "", "x")\n}\n');
    const onDisk = checkAsserts([raw], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDisk.length === 1 && onDisk[0].startsWith(`${raw}:4:`), `a debug_assert after a #| quote found on disk: ${onDisk.join("; ")}`);
    const every = allSources(tmp).join(",");
    assert(every === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion", `every .pion walked for debug_assert, tests too: ${every}`);
    const interp = "packages/a/src/b_test.pion";
    fs.writeFileSync(path.join(tmp, interp), 'test "t" {\n  let s = "a \\{ if x {\n    debug_assert(false, "in")\n  } else { "" } } b \\{"c"} debug_assert("\n}\n');
    const inInterp = checkAsserts([interp], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(inInterp.length === 1 && inInterp[0].startsWith(`${interp}:3:`), `a debug_assert in an interpolation found on disk: ${inInterp.join("; ")}`);
    const loop = "packages/a/src/c_test.pion";
    fs.writeFileSync(path.join(tmp, loop), 'test "t" {\n  let s =\n    #|step[0] = fn() -> Unit { (step[0])() }\n  let step : Array[() -> Unit] = [fn() -> Unit { () }]\n  step[0] = fn() -> Unit {\n    (step[0])()\n  }\n}\n');
    const onDiskLoop = checkSelfCells(allSources(tmp), (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDiskLoop.length === 1 && onDiskLoop[0].startsWith(`${loop}:5:`), `a self-kept closure in a test file found on disk past a #| line: ${onDiskLoop.join("; ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert(plainVaultReads('if name == "vault_secrets" {').length === 0, "a refusal by name passes");
  assert(debugAsserts('  debug_assert(x == 1, "one")').length === 1, "a debug_assert statement found");
  assert(debugAsserts('    Some(v) => debug_assert(v > 0, "v")\n').length === 1, "a debug_assert in a match arm found");
  assert(debugAsserts('let a = 1\ndebug_assert (a == 1, "a")').join() === "2", "a debug_assert with a space found on its line");
  assert(debugAsserts('a()\n  debug_assert(\n    b,\n    "c",\n  )').join() === "2", "a multi-line debug_assert found by its first line");
  assert(debugAsserts('let s = "\\"debug_assert(x)"\nlet t = 1').length === 0, "one in a string with an escaped quote passes");
  assert(debugAsserts('let c = \'"\'\ndebug_assert(x, "y")').join() === "2", "a quote char literal does not hide the code after it");
  assert(debugAsserts('// never debug_assert(x)\nlet a = 1 // debug_assert(y)').length === 0, "comments pass");
  assert(debugAsserts('my_debug_assert(x, "y")\nfoo.debug_assert_ok(z)').length === 0, "other names pass");
  assert(debugAsserts('fn_must(x, "debug_assert(")').length === 0, "a message naming it passes");
  assert(checkAsserts(["packages/a/src/a_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').length === 1, "a test file is checked too");
  assert(debugAsserts('let s =\n  #|say "hi\n  #|and debug_assert(x) here\ndebug_assert(y, "z")').join() === "4", "a #| line's quote opens no string, its words are no code");
  assert(debugAsserts('let s = "open\ndebug_assert(y, "z")').join() === "2", "a string left open ends at its line");
  assert(debugAsserts("let c = 'open\ndebug_assert(y, \"z\")").join() === "2", "a char literal left open ends at its line");
  assert(debugAsserts('let s = "a\\\\"\ndebug_assert(y, "z")').join() === "2", "an escaped backslash ends no string early");
  assert(debugAsserts("let b = b'\"'\ndebug_assert(y, \"z\")").join() === "2", "a byte char literal of a quote passes");
  assert(plainVaultReads('let s =\n  #|"\nstore::get_account_doc(db, "vault_secrets")').join() === "3", "a vault read after a #| quote found");
  assert(plainVaultReads('// get_account_doc(db, "vault_secrets")\n  #|put_account_doc(db, "vault_secrets")').length === 0, "a call in a comment or #| line passes");
  assert(checkAsserts(["../rules/packages/r/r_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').join() === "../rules/packages/r/r_test.pion:2: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)", "a pion/rules test file is checked too");
  const real = assertSources();
  assert(real.some((f) => f.startsWith("../rules/packages/") && f.endsWith("_test.pion")), "the real pion/rules tests are walked");
  // Interpolations (`"...\{expr}..."`): their code is code, the string goes on after them.
  const r = String.raw;
  assert(debugAsserts(r`let s = "a\{debug_assert(false, "x")}b"`).join() === "1", "a debug_assert in an interpolation found");
  assert(debugAsserts(r`let s = "a\{foo("debug_assert(")}b"`).length === 0, "a string in an interpolation naming it passes");
  assert(debugAsserts(r`let s = "a\{if true { debug_assert(false, "x") } else { "" }}b"`).join() === "1", "one in braces inside an interpolation found");
  assert(debugAsserts(r`let s = "\{x} debug_assert(y) \{z} debug_assert(w)"`).length === 0, "the string's words after its interpolations pass");
  assert(debugAsserts(r`let s = "a\{"b\{debug_assert(c, "d")}e"}f"`).join() === "1", "one in an interpolation of a string in an interpolation found");
  assert(debugAsserts(r`let s = "a\{"b\{c}debug_assert(" + d}f debug_assert("`).length === 0, "words of nested strings after their interpolations pass");
  assert(debugAsserts(r`let s = "a\{
  debug_assert(x, "y")
}b debug_assert(" + "c"
debug_assert(z, "w")`).join() === "2,4", "an interpolation over lines is code until its own }, then the string goes on");
  assert(debugAsserts(r`let s = "a\\{debug_assert(x)}"`).length === 0, "an escaped backslash before { opens no interpolation");
  assert(debugAsserts(r`let s = "a\{m["k"]}" + 'x' + "\{ { 1 } }debug_assert(""`).length === 0, "brackets and a block in an interpolation keep its depth");
  assert(debugAsserts("#!/usr/bin/env pionc debug_assert(x)\ndebug_assert(y, \"z\")").join() === "2", "a #! first line passes, the code after it is read");
  assert(debugAsserts("#![verify] debug_assert(x)").join() === "1", "#![ is code");
  assert(plainVaultReads(r`let s = "\{store::get_account_doc(db, "vault_secrets")}"`).join() === "1", "a vault read in an interpolation found");
  assert(plainVaultReads(r`store::put_account_doc(db, "vault\{x}", "{\"a\":\"(\"}")`).length === 0, "a document named through an interpolation is not the plain one");
  // Rule 4: no closure kept in a cell it reads itself back from.
  const cells = (t) => selfCells(t).map(([line]) => line).join();
  assert(cells("let mut f = fn() -> Unit {\n  f()\n}") === "1", "let mut f = fn(…) found");
  assert(cells("let mut run_attempt : (Int) -> Unit = fn(_i : Int) -> Unit { () }\nrun_attempt = fn(i : Int) -> Unit { run_attempt(i + 1) }") === "1", "let mut of a function type found");
  assert(cells("let mut give_back : () -> Unit = noop") === "1", "let mut of a function type given a name found");
  assert(cells("let mut n : Int = 0\nlet mut t : (Int, Int) = (1, 2)\nlet mut w : Option[() -> Unit] = None\nlet mut s = fn_name(1)") === "", "let mut of a value, a tuple, an option or a call's answer passes");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = fn() -> Unit { (step[0])() }") === "2", "a single slot naming itself found");
  assert(cells("let step : Array[(Int) -> Unit] = []\nstep.push(fn(i : Int) -> Unit {\n  if i < 3 {\n    (step[0])(i + 1)\n  }\n})") === "2", "a closure pushed naming its list found by the push's line");
  assert(cells("let step_ref : Array[() -> Unit] = []\nlet step = fn() -> Unit { (step_ref[0])() }\nstep_ref.push(step)") === "3", "a local function let before naming the list found");
  assert(cells("let attempt_ref : Array[() -> Unit] = []\nlet again = fn() -> Unit { (attempt_ref[0])() }\nlet attempt = fn() -> Unit {\n  again()\n}\nattempt_ref.push(attempt)") === "6", "a local function naming one that names the list found");
  assert(cells("let whole_again : Array[() -> Unit] = [fn() -> Unit { () }]\nlet attempt = fn(again : Bool) -> Unit { if again { (whole_again[0])() } }\nwhole_again[0] = fn() -> Unit { attempt(true) }") === "3", "a closure calling a local function naming the slot found");
  assert(cells("let next : Array[Option[() -> Unit]] = [None]\nnext[0] = Some(fn() -> Unit {\n  match next[0] {\n    Some(f) => f()\n    None => ()\n  }\n})") === "2", "a closure in Some(…) found");
  assert(cells("let ks : Array[(Int, () -> Unit)] = []\nks.push((1, fn() -> Unit { ks.clear() }))") === "2", "a closure in a tuple found");
  assert(cells("run.reopen[0] = Some(again)") === "", "a field's slot given a name not let here passes");
  assert(cells("let again = fn() -> Unit { run.go() }\nrun.reopen[0] = Some(again)") === "2", "a local's field slot given a function naming that local found");
  assert(cells("self.reopen[0] = Some(fn() -> Unit { self.go() })\nentry.waiters.push(fn() -> Unit { entry.done() })") === "", "self's slots and a field's list of waiters pass");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = fn() -> Unit { log(\"\\{step.length()}\") }") === "2", "a slot named in an interpolation of its closure found");
  assert(cells("let s = \"step[0] = fn() -> Unit { (step[0])() }\"\n// step[0] = fn() -> Unit { (step[0])() }\nlet t =\n  #|step.push(fn() -> Unit { (step[0])() })") === "", "a string, a comment or a #| line passes");
  // (`file_ranges.pion`'s `detach`: its closure lets the range's listener go, naming no slot of its own)
  assert(cells("let detach : Array[() -> Unit] = [fn() -> Unit { () }]\nhandle.leave = fn() -> Unit {\n  (detach[0])()\n}\ndetach[0] = fn() -> Unit { range.listeners.remove(lid) }") === "", "detach's closure naming no slot passes");
  assert(cells("let rest : Array[() -> Unit] = []\nfor i in 0..<waiting.length() {\n  rest.push(waiting[i])\n}\nwaiting.clear()\nfor i in 0..<rest.length() {\n  (rest[i])()\n}") === "", "a list of waiters drained passes");
  assert(cells("let timer : Array[Option[Timer]] = [None]\nlet end = fn() -> Unit { cancel(timer[0]) }\ntimer[0] = Some(self.rt.after(10, end))") === "", "a slot given a call's answer passes, whatever it is handed");
  assert(cells("let step : Array[() -> Unit] = []\nstep.push(fn() -> Unit { run.step.clear(); other_step() })") === "", "a field or a longer name of the same words is not the list");
  assert(cells("let x : Option[Int] = Some(1)\nif cell[0] == fn_of(cell) { () }") === "", "a type and a comparison are no write");
  assert(cells("let a = fn() -> Unit { cell.len() }\nlet cell : Array[() -> Unit] = []\nlet b = fn() -> Unit { () }\ncell.push(b)") === "", "a local function naming the list but not pushed passes");
  // As `pionc fmt` writes them over lines.
  assert(cells("let step : Array[() -> Unit] = []\nstep.push(\n  fn() -> Unit { (step[0])() },\n)") === "2", "a push over lines with a trailing comma found");
  assert(cells("let step_ref : Array[() -> Unit] = []\nlet step = fn() -> Unit { (step_ref[0])() }\nstep_ref.push(\n  step,\n)") === "3", "a local function pushed over lines found");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] =\n  fn() -> Unit { (step[0])() }") === "2", "a slot given a closure on the next line found");
  assert(cells("let next : Array[Option[() -> Unit]] = [None]\nnext[0] = Some(\n  fn() -> Unit {\n    match next[0] {\n      Some(f) => f()\n      None => ()\n    }\n  },\n)") === "2", "Some(…) over lines with a trailing comma found");
  assert(cells("let ks : Array[(Int, () -> Unit)] = []\nks.push((\n  1,\n  fn() -> Unit { ks.clear() },\n))") === "2", "a tuple over lines found");
  // Each local is the one of where it is said.
  assert(cells("fn f1() -> Unit {\n  let step = fn() -> Unit { items.length() }\n  step()\n}\n\nfn f2(step : Int) -> Unit {\n  let items : Array[Int] = []\n  items.push(step)\n}") === "", "a function's local function is not another function's local");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  let cell = [1]\n  cell.length()\n})") === "", "a closure's own let of the name is not the cell");
  assert(cells("let cell : Array[(Int) -> Unit] = []\ncell.push(fn(cell : Int) -> Unit { log(cell) })") === "", "a closure's parameter of the name is not the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet go = fn() -> Unit { () }\nlet step = fn() -> Unit { go() }\ncell.push(step)") === "", "a local function names the last let of a name before it");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet step = fn() -> Unit { go() }\nlet go = fn() -> Unit { () }\ncell.push(step)") === "5", "a let after the local function that names it changes nothing of it");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  cell.clear()\n  let cell = 1\n})") === "2", "a name said before the closure's own let of it is the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet step = fn() -> Unit { go() }\nlet go = fn() -> Unit { () }\nlet outer = fn() -> Unit { step() }\ncell.push(outer)") === "6", "each local function along the way names what was let before it");
  assert(cells("let cell : Array[(Int) -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\ncell.push(fn(go : Int) -> Unit { log(go) })") === "", "a closure's parameter is not the local function of its name");
  // Each name is the one its `{ … }` blocks let it be where it is said.
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  if ok {\n    let cell = 1\n  }\n  cell.length()\n})") === "2", "a name said after a block that let it anew is the cell again");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  let cell = cell.length()\n  log(cell)\n})") === "2", "a let's own value naming the name is the cell");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  if ok {\n    let cell = 1\n    log(cell)\n  }\n})") === "", "a block's own let of the name, read only in it, is not the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { () }\nif ok {\n  let go = fn() -> Unit { (cell[0])() }\n  go()\n}\ncell.push(go)") === "", "a local function let in a block is not seen after it");
  assert(cells("let cell : Array[() -> Unit] = []\nif ok {\n  let go = fn() -> Unit { (cell[0])() }\n  cell.push(go)\n}") === "4", "a local function let in a block is seen in it");
  assert(cells("let mut_cell : Array[() -> Unit] = []\nlet mut ut = 1\nmut_cell.push(fn() -> Unit { (mut_cell[0])() })") === "3", "a name next to mut is read whole");
  assert(cells("fn work() -> Unit {\n  let callbacks : Array[() -> Int] = []\n  let next = fn() -> Int { callbacks.length() }; callbacks.push(next)\n}") === "3", "a let ended by a `;` is seen after it");
  assert(cells("fn work() -> Unit {\n  let callbacks : Array[() -> Int] = []\n  callbacks.push(fn() -> Int {\n    let callbacks = \"local\"\n    callbacks.length()\n  })\n}") === "", "a let given a literal ends on its line");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = // again\n  fn() -> Unit { (step[0])() }") === "2", "a value on the line after an `=` and a comment found");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go =\n  fn() -> Unit { (cell[0])() }\ncell.push(go)") === "4", "a local function given on the line after its `=` found");
  assert(checkSelfCells(["packages/a/src/a.pion"], () => "let mut f = fn() -> Unit { f() }").join() === "packages/a/src/a.pion:1: `let mut f` holds a local function; a closure kept in a cell it reads itself back from is never let go of (no cycle collector): make each step a call of its own", "rule 4's message");
  const view = "packages/sync/src/cc_topics_profile_detail.pion";
  assert(checkBoundedViews([view], () => "let x = self.profile_rows_cached(memo, ws, infos, false)").length === 1, "a bounded view reading the accounts whole fails");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_pc_usage.pion"], () => "match store::get_station_doc(self.db, a) {").length === 1, "a later bounded view reading an overview fails");
  assert(checkBoundedViews([view], () => "// (never profile_rows_cached: the accounts whole)\nlet a = store::pc_account_of(self.db, ws, k)").length === 0, "a comment naming it, a kept read: passes");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_profiles_window.pion"], () => "let members = match self.pc_all_members(ws, key) {").length === 1, "a window row reading its account's members whole fails");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_profiles_window.pion"], () => "let names = store::pc_allowed_of(self.db, a, p)").length === 1, "a window row reading a share's whole list fails");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_workspace.pion"], () => "self.profile_rows_cached(m, ws, i, false)").length === 0, "another source is not a bounded view");
  // (rule 6: the packages the app ships, by path, their dependencies' too, never a dev-dependency)
  const tomls = {
    stillfail: '[package]\nname = "stillfail"\n\n[dependencies]\nsf = { workspace = true }\nsfapp = { path = "../sfapp" }\n\n[dev-dependencies]\nsffixture = { path = "../sffixture" }\n',
    sfapp: '[dependencies]\nsettings = { path = "../settings" }\n[dev-dependencies]\nsfkept = { path = "../sfkept" }\n',
    settings: "[package]\nname = \"settings\"\n",
  };
  assert(shippedPackages((p) => tomls[p] ?? null).join() === "settings,sfapp,stillfail", "rule 6: what the app ships, a dependency's dependency among it, no dev-dependency");
  let missing = "";
  try {
    shippedPackages((p) => (p === "sfapp" ? null : tomls[p] ?? null));
  } catch (e) {
    missing = String(e.message);
  }
  assert(/sfapp\/pion\.toml is not here/.test(missing), "rule 6: a shipped package not here fails, never taken as none");
  const asks = {
    "settings/src/a.pion": 'fn a() { (core.topic)("profileDetail", p).get() }\nfn b() { (core.topic)("profilePlaces", p).get() }',
    "sfapp/src/b.pion": 'let ts = src.topic("profiles", m).get()',
  };
  const readAsks = (over) => (rel) => ({ ...asks, ...over })[rel];
  assert(checkReached(Object.keys(asks), readAsks({})).length === 0, "rule 6: every gated topic asked passes");
  assert(checkReached(Object.keys(asks), readAsks({ "sfapp/src/b.pion": "let x = 1" })).join().includes("`profiles`"), "rule 6: the list's read taken away fails");
  assert(checkReached(Object.keys(asks), readAsks({ "sfapp/src/b.pion": '// src.topic("profiles", m)' })).length === 1, "rule 6: a comment naming the read is no read");
  assert(checkReached(Object.keys(asks), readAsks({ "sfapp/src/b.pion": 'let w = "src.topic(\\"profiles\\", m)"' })).length === 1, "rule 6: a string naming the read is no read");
  assert(checkReached(["settings/src/a.pion"], readAsks({})).length === 1, "rule 6: a read only in a source the app does not ship fails");
  assert(checkReached(["sfapp/src/b.pion", "settings/src/c.pion"], readAsks({ "settings/src/c.pion": '[("profileDetail", ({ m })), ("x", n)]\n(core.topic)("profilePlaces", p)' })).length === 0, "rule 6: a page's list of what it asks is a read");
  const listTopic = "fn ClientCore::evaluate_profiles_topic(self : ClientCore) -> Unit {\n  match self.pw_profiles_window(id, t, ws) {}\n  match self.pw_profiles_whole(id, ws) {}\n  let kept = self.profile_rows_cached(m, ws, i, false)\n}\n\nfn other() -> Unit { self.pw_profiles_whole(id, ws) }\n";
  assert(checkListTopic(listTopic).length === 0, "rule 6: the list's topic reading what is kept first passes");
  assert(checkListTopic(listTopic.replace("  match self.pw_profiles_whole(id, ws) {}\n", "").replace("fn other()", "pub fn other()")).join().includes("pw_profiles_whole"), "rule 6: a `pub fn` after the list's topic is not read as its body");
  assert(checkListTopic(listTopic.replace("self.pw_profiles_whole(id, ws) {}", "1 {}")).join().includes("pw_profiles_whole"), "rule 6: the list whole no more read of what is kept fails, whoever else calls it");
  assert(checkListTopic(listTopic.replace("self.pw_profiles_window(id, t, ws)", "// self.pw_profiles_window(id, t, ws)\n 1")).join().includes("pw_profiles_window"), "rule 6: a comment calling it is no call");
  assert(checkListTopic("fn ClientCore::evaluate_profiles_topic(self : ClientCore) -> Unit {\n  let kept = self.profile_rows_cached(m, ws, i, false)\n  self.pw_profiles_window(id, t, ws)\n  self.pw_profiles_whole(id, ws)\n}\n").length === 2, "rule 6: what is kept read after the list made as before fails");
  const pion = (files) => pionCallNames(pionFunctions(Object.keys(files), (rel) => files[rel]), [["packages/a/src/calls.pion", "handle_call"]], new Set(["is_kind"]), { is_pick: { forms: ["prefix"], why: "classes a `p.*` name" } });
  const calls = {
    "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" | "b.go" => 1\n    "a.set" if ok => 2\n    _ => ()\n  }\n  // if call_name == "c.said" in words\n  if is_pick(call_name) { return self.call_pick(id, call_name) }\n  if is_kind(call_name) { return }\n}\npub fn other(call_name : String) -> Unit {\n  match call_name {\n    "c.no" => 3\n  }\n}\n',
    "packages/a/src/pick.pion": 'fn is_pick(name : String) -> Bool {\n  name == "p.one" || name.starts_with("p.")\n}\n\nfn ClientCore::call_pick(self : ClientCore, id : Int, name : String) -> Unit {\n  match name {\n    "p.two" => ()\n    _ => ()\n  }\n}\n\nfn is_kind(op : String) -> Bool {\n  op == "k.dead"\n}\n',
  };
  assert([...pion(calls).keys()].sort().join() === "a.set,b.do,b.go,p.one,p.two", "rule 7 reads the dispatchers' arms and what they hand the name to, never a comment, a function not reached or one only classing it");
  const ts = tsCallNames('import { parseAsk } from "../asks.ts";\nimport { CALLS as BROWSE } from "../browse.ts";\nexport const X_CALLS = ["state", "lock"];\nexport function parseCall(name: string, params: unknown): Call {\n  const flows = [["f.form.", ["open", "save"], "k", "t"]];\n  if (name === "t.one") return 1;\n  if (name.startsWith("x.") && X_CALLS.includes(name.slice(2))) return 2;\n  if (BROWSE.includes(name)) return 3;\n  const ask = parseAsk(name, params);\n  switch (name) {\n    case "t.two":\n      return 4;\n  }\n}\n', (imp) => ({ "../asks.ts": 'export function parseAsk(name: string, p: unknown): Ask | null {\n  switch (name) {\n    case "ask.dev": return 1;\n    case "bare": return 2;\n  }\n}\n', "../browse.ts": 'export const CALLS = ["drive.browse"];\n' })[imp]);
  assert([...ts.keys()].sort().join() === "ask.dev,drive.browse,f.form.open,f.form.save,t.one,t.two,x.lock,x.state", "rule 7 reads parseCall's names, flows, tables, lists and its parsers' dotted names: " + [...ts.keys()].sort().join());
  assert(pion(calls).unread.length === 0, "rule 7: every function handed the name reads it: " + pion(calls).unread.join());
  const aliased = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  let name = call_name\n  match name {\n    "al.one" => 1\n    _ => ()\n  }\n}\n' };
  assert([...pion(aliased).keys()].join() === "al.one" && pion(aliased).unread.length === 0, "rule 7 reads a name let again under another (`let name = call_name`, then `match name`): " + [...pion(aliased).keys()].join());
  const blind = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" => 1\n    _ => self.call_blind(id, call_name)\n  }\n}\nfn ClientCore::call_blind(self : ClientCore, id : Int, op : String) -> Unit {\n  let n = op.to_lower()\n  match n {\n    "bl.hid" => 1\n    _ => ()\n  }\n}\n' };
  assert(pion(blind).unread.join().includes("call_blind") && !pion(blind).has("bl.hid"), "rule 7: a function handed the name that reads it in no way rule 7 follows is said: " + pion(blind).unread.join());
  const mixed = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" => 1\n    _ => ()\n  }\n  if ["mx.one", "mx.two"].contains(call_name) { return self.answer_any(id) }\n}\nfn ClientCore::answer_any(self : ClientCore, id : Int) -> Unit {\n  ()\n}\n' };
  assert(pion(mixed).unread.join().includes("handle_call") && !pion(mixed).has("mx.one"), "rule 7: a dispatcher that also says the name another way (a list holding it) fails for that use, its arms read or not: " + pion(mixed).unread.join());
  const listedForm = pionCallNames(pionFunctions(Object.keys(mixed), (rel) => mixed[rel]), [["packages/a/src/calls.pion", "handle_call"]], new Set(), { handle_call: { forms: ["prefix"], why: "guards on a prefix" } });
  assert(listedForm.unread.join().includes("handle_call"), "rule 7: a use of a form its entry does not list fails");
  const held = pionCallNames(pionFunctions(Object.keys(mixed), (rel) => mixed[rel]), [["packages/a/src/calls.pion", "handle_call"]], new Set(), { handle_call: { forms: ["member"], why: "a list's" } });
  assert(held.unread.length === 0, "rule 7: a use of a form its entry lists, saying why, passes");
  const unused = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" => self.call_do(id, call_name)\n    _ => ()\n  }\n  if call_name != "ne.one" { return }\n}\nfn ClientCore::call_do(self : ClientCore, id : Int, op : String) -> Unit {\n  ()\n}\n' };
  assert(pion(unused).unread.length === 0 && pion(unused).has("ne.one"), "rule 7: a function handed the name and never saying it reads nothing by it, and a `!=` names one: " + pion(unused).unread.join());
  const names = operationNames('export const PARAMS: Record<string, string> = {\n  "a.set": "on:boolean",\n  "a.get": "",\n};', pion({ "packages/a/src/calls.pion": calls["packages/a/src/calls.pion"].replace(/  if is_pick[^\n]*\n/, "") }));
  assert([...names].sort().join() === "a.get,a.set,b.do,b.go", "rule 7 reads PARAMS and what the cores answer by name");
  // (a name another dispatcher answers left out of write-classes.json fails)
  const withPick = operationNames("", pion(calls));
  assert(checkWriteClasses({ put: ["a.set"], local: ["b.do", "b.go"], read: ["p.one"], todo: [] }, withPick, new Set(["a.set"]), 0).join().includes("`p.two` is in no class"), "rule 7: a name only another dispatcher answers, classed nowhere, fails");
  const good = { put: ["a.set"], read: ["a.get"], local: ["b.do"], server: { "the station's": ["b.go"] }, todo: [] };
  assert(checkWriteClasses(good, names, new Set(["a.set"]), 0).length === 0, "every name classed once passes");
  assert(checkWriteClasses({ ...good, local: [] }, names, new Set(["a.set"]), 0).length === 1, "a name in no class fails");
  assert(checkWriteClasses({ ...good, read: ["a.get", "b.do"] }, names, new Set(["a.set"]), 0).length === 1, "a name in two classes fails");
  assert(checkWriteClasses({ ...good, server: { " ": ["b.go"] } }, names, new Set(["a.set"]), 0).length === 1, "a reason left empty fails");
  assert(checkWriteClasses({ ...good, todo: ["x.y"] }, names, new Set(["a.set"]), 1).length === 1, "a todo naming nothing fails");
  assert(checkWriteClasses({ ...good, put: [], todo: ["a.set"] }, names, new Set(), 0).length === 1, "a todo over TODO_MOST fails");
  assert(checkWriteClasses({ ...good, put: [], todo: ["a.set"] }, names, new Set(), 2).length === 1, "TODO_MOST above the todo fails");
  assert(checkWriteClasses(good, names, new Set(), 0).length === 1, "a put PUT_OPS leaves out fails");
  assert(checkWriteClasses({ ...good, put: [], todo: [], read: ["a.get", "a.set"] }, names, new Set(["a.set"]), 0).length === 1, "PUT_OPS naming one not a put fails");
  assert([...putOpsOf('let PUT_OPS : Array[String] = [\n  "a.set", "b.go",\n]')].join() === "a.set,b.go", "PUT_OPS read");
  assert(checkRuntimes('export const RUNTIMES = ["a", "b"];', 'let PP_RUNTIMES : Array[String] = ["a", "b"]').length === 0, "rule 8: the same runtimes pass");
  {
    const files = ["packages/sync/src/doing.pion", "packages/sync/src/cc_call_doing.pion", "packages/sync/src/cc_x.pion"];
    const src = {
      "packages/sync/src/doing.pion": "fn f() { self.doing.start(a) }",
      "packages/sync/src/cc_call_doing.pion": "fn g() { self.doing.fail(e, w) }",
      "packages/sync/src/cc_x.pion": '// doing.start( in a comment\nfn h() { let s = "doing.fail(" }\nfn k() { self.doing.end(e) }',
    };
    assert(checkDoingRows(files, (r) => src[r]).length === 0, "rule 9: the tracker, the policy's own, a comment, a string and an end pass");
    src["packages/sync/src/cc_x.pion"] = "fn h() {\n  let e = self.doing.start(n, p, t)\n  core.doing.fail (e, w)\n}";
    assert(checkDoingRows(files, (r) => src[r]).length === 2, "rule 9: a row begun or failed elsewhere fails");
  }
  {
    const classes = { put: ["a.put"], overlay: ["workspace.rename", "c.pin"], carried: [], outbox: ["c.send"], server: { why: ["s.go", "s.read"] }, read: ["r.get"] };
    const pion = (written, asked) => `fn call_doing_written(name : String) -> Option[CallDoingPolicy] {\n  match name {\n${written}\n    _ => None\n  }\n}\n\nfn call_doing_asked(name : String, params : base_codec::Json) -> Bool {\n  match name {\n${asked}\n    _ => false\n  }\n}\n`;
    const good = pion(
      '    "c.pin" |\n    "s.go" => Some(CallDoingPolicy::TrackInFlight)\n    "a.put" | "workspace.rename" => Some(CallDoingPolicy::OptimisticFailOnly)\n    "c.send" | "s.read" => Some(CallDoingPolicy::Silent)',
      '    "r.get" | "x.y" => true',
    );
    for (const op of ["project.updateInfo", "project.merge", "project.rename"]) {
      const projects = { ...classes, overlay: [...classes.overlay, op] };
      assert(checkCallDoing(projects, good.replace('"c.pin"', JSON.stringify(op) + ' | "c.pin"')).length === 1, "rule 10: tracking a project overlay in flight fails");
      assert(checkCallDoing(projects, good.replace('"a.put"', JSON.stringify(op) + ' | "a.put"')).length === 0, "rule 10: a project overlay shows only failures");
    }
    assert(checkCallDoing(classes, good).length === 0, "rule 10: every write decided once passes");
    assert(checkCallDoing({ ...classes, outbox: ["c.send", "c.new"] }, good).length === 1, "rule 10: a write left undecided fails");
    assert(checkCallDoing(classes, good.replace('"s.go" =>', '"s.go" | "z.z" =>')).length === 1, "rule 10: a name no write fails");
    assert(checkCallDoing(classes, good.replace('"c.pin" |\n    "s.go"', '"c.pin" | "a.put" |\n    "s.go"')).length === 2, "rule 10: a put tracked and named twice fails");
    assert(checkCallDoing(classes, good.replace('"c.send" | "s.read"', '"c.send" | "s.read" | "c.pin"').replace('"c.pin" |\n    "s.go"', '"s.go"')).length === 0, "rule 10: a write said silent passes");
    assert(checkCallDoing(classes, good.replace('"r.get" | "x.y"', '"r.get" | "s.go"')).length === 1, "rule 10: a write named among the asked fails");
    assert(checkCallDoing(classes, good.replace("Some(CallDoingPolicy::Silent)", "Some(CallDoingPolicy::Quiet)")).length === 4, "rule 10: no such policy fails, and leaves its writes undecided");
    assert(checkCallDoing(classes, "fn other() {}").length === 1, "rule 10: no table fails");
  }
  assert(checkRuntimes('export const RUNTIMES = ["a", "b"];', 'let PP_RUNTIMES : Array[String] = ["a"]').length === 1, "rule 8: one left out fails");
  assert(checkRuntimes('export const RUNTIMES = ["a", "b"];', 'let X = 1').length === 1, "rule 8: no list fails");
  const LT = ["entry", "transcript", "md_kept"];
  assert(countedSkips('  "INSERT OR IGNORE INTO entry(station,thread,n,json) VALUES (?,?,?,?)"', LT).join() === "1", "rule 11: an ignored insert into entry found");
  assert(countedSkips('x\n"insert or ignore into transcript (station, session, i, json)"', LT).join() === "2", "rule 11: any case found");
  assert(countedSkips('"INSERT INTO entry (station, n) VALUES (?, ?)\n ON CONFLICT (station, n) DO NOTHING"', LT).length === 1, "rule 11: DO NOTHING over lines found");
  assert(countedSkips('"INSERT INTO md_kept (station, key) VALUES (?, ?) ON CONFLICT (station, key) DO NOTHING"', LT).length === 1, "rule 11: md_kept DO NOTHING found");
  assert(countedSkips('"INSERT OR IGNORE INTO md_kept (station, key, of, size, used, json) VALUES (?, ?, ?, ?, ?, ?)"', LT).length === 1, "rule 11: md_kept INSERT OR IGNORE found");
  assert(countedSkips('"INSERT INTO entry (station, thread, n, json) SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM entry WHERE station = ?1)"', LT).length === 0, "rule 11: WHERE NOT EXISTS passes");
  assert(countedSkips('"INSERT OR IGNORE INTO entry_seen (a) VALUES (?)"; "INSERT OR IGNORE INTO thread (a) VALUES (?)"', LT).length === 0, "rule 11: other tables pass");
  assert(countedSkips('"INSERT OR IGNORE INTO thread (a) VALUES (?)"', [...LT, "thread"]).length === 1, "rule 11: a table counted later is held as soon as the list names it");
  assert(countedSkips('"INSERT INTO entry (a) VALUES (?) ON CONFLICT (a) DO UPDATE SET b = 1"', LT).length === 0, "rule 11: DO UPDATE passes");
  assert(countedSkips('  // INSERT OR IGNORE INTO entry was what it did', LT).length === 0, "rule 11: a comment passes");
  assert(countedSkips('copy("INSERT OR IGNORE INTO " + t + "(a) VALUES (?)")', LT).join() === "1", "rule 11: a table named by a value found");
  assert(countedSkips('const q = `INSERT OR IGNORE INTO ${t} (a) VALUES (?)`;', LT).join() === "1", "rule 11: an interpolated table found");
  assert(countedSkips('copy("INSERT OR IGNORE INTO " + t + "(a) VALUES (?)") // uncounted: none of them is counted', LT).length === 0, "rule 11: a reason on its line passes");
  assert(countedSkips('// uncounted: none of them is counted\ncopy("INSERT OR IGNORE INTO " + t + "(a)")', LT).length === 0, "rule 11: a reason on the line before passes");
  assert(countedSkips("copy('INSERT OR IGNORE INTO ' + t + '(a)')", LT).join() === "1", "rule 11: a table named by a value in single quotes found");
  assert(countedSkips("copy(`INSERT OR IGNORE INTO ` + t + `(a)`)", LT).join() === "1", "rule 11: a table named by a value in backquotes found");
  assert(countedSkips('copy(a) // was INSERT OR IGNORE INTO entry', LT).length === 0, "rule 11: a comment ending a line passes");
  assert(countedTablesOf('pub fn log_cursor_tables() -> Array[(String, String, String)] {\n  // note: x\n  [("entry", "thread", "n")]\n}').join() === "entry", "rule 11: a comment in store's list not read");
  assert(tsLogTablesOf('export const LOG_CURSOR_TABLES = [\n  // note: x\n  ["entry", "thread", "n"],\n];').join() === "entry", "rule 11: a comment in schema.ts' list not read");
  assert(countedTablesOf('pub fn log_cursor_tables() -> Array[(String, String, String)] {\n  [("entry", "thread", "n"), ("transcript", "session", "i"), ("md_kept", "of", "key")]\n}').join() === "entry,transcript,md_kept", "rule 11: store's list read");
  assert(tsLogTablesOf('export const LOG_CURSOR_TABLES: readonly (readonly [string, string, string])[] = [\n  ["entry", "thread", "n"],\n  ["transcript", "session", "i"],\n  ["md_kept", "of", "key"],\n];').join() === "entry,transcript,md_kept", "rule 11: schema.ts' list read");
  assert(checkCountedWrites([], () => "", ["entry"], ["entry", "transcript"]).length === 1, "rule 11: lists that differ fail");
  assert(checkCountedWrites([], () => "", null, ["entry"]).length === 1, "rule 11: no list fails");
  assert(uncachedPersonCrypto("let c = native_person_crypto()").length === 1, "rule 12: an uncached person crypto found");
  assert(uncachedPersonCrypto("pub fn native_person_crypto() -> lock::Crypto {").length === 0, "rule 12: its definition passes");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto(cache=Some(v))").length === 0, "rule 12: a cached one passes");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto()").length === 1, "rule 12: an uncached vault one found");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto(cache=None)").length === 1, "rule 12: cache=None rejected");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto(cache=Option::None)").length === 1, "rule 12: cache=Option::None rejected");
  assert(uncachedPersonCrypto("// native_person_crypto()\nlet s = \"views_person_crypto()\"").length === 0, "rule 12: comments and strings pass");
  assert(checkPersonCrypto(["packages/parity_cli/src/a.pion", "packages/sync/src/b.pion"], (r) => r.includes("parity") ? "native_person_crypto()" : "f(self.verified_person_crypto())").length === 0, "rule 12: the test driver and the cache pass");
  assert(checkPersonCrypto(["packages/views/src/lock_view_crypto.pion"], () => "pub fn views_person_crypto() -> lock::Crypto {\n  vault_core::person_lock_crypto()\n}").length === 0, "rule 12: a home's definition passes");
  assert(checkPersonCrypto(["packages/views/src/lock_view_crypto.pion"], () => "pub fn views_person_crypto() -> lock::Crypto {\n  vault_core::person_lock_crypto()\n}\npub fn other() -> lock::Crypto {\n  vault_core::person_lock_crypto()\n}").length === 1, "rule 12: another function in the home file calling person_lock_crypto() fails");
  assert(checkPersonCrypto(["packages/vault/src/sig.pion"], () => "pub fn person_lock_crypto(cache : Option[VerifiedCache] = None) -> lock::Crypto {\n  lock::Crypto::{}\n}").length === 0, "rule 12: person_lock_crypto definition in vault passes");
  assert(checkPersonCrypto(["packages/vault/src/other.pion"], () => "pub fn bad() -> lock::Crypto {\n  person_lock_crypto()\n}").length === 1, "rule 12: vault package is not exempt from calling person_lock_crypto()");
  assert(checkPersonCrypto(["packages/views/src/lock_view.pion"], () => "keep(x, views_person_crypto())").length === 1, "rule 12: a view calling it fails");
  // Rule 13: a write of a station's overview no entry says fails, as does an entry no longer true.
  {
    const src = {
      "packages/sync/src/a.pion": 'fn f() {\n  db.run("INSERT OR REPLACE INTO station_fit(address) VALUES (?)")\n}\n',
      "packages/sync/src/b.pion": 'fn g() {\n  // sql_station_overview_upsert()\n  store::upsert_station_doc(db, st, "usage", "{}")\n  store::upsert_station_doc(db, st, "memory\\nfoo", "{}")\n}\n',
      "packages/sync/src/c.pion": "fn h(kindVar : String) {\n  store::upsert_station_doc(db, st, kindVar, \"{}\")\n}\n",
      "packages/sync/src/d.pion": "fn k() {\n  db.run_soon(store::sql_station_doc_put(), [])\n}\n",
      "packages/store/src/x.pion": "fn m(kindVar : String) {\n  upsert_station_doc(db, st, kindVar, \"{}\")\n}\n",
      "packages/sync/src/e.pion": "fn q(kindVar : String) {\n  store::upsert_station_doc_in_burst(b, st, kindVar, \"{}\")\n}\n",
    };
    const r = (rel) => src[rel];
    assert(checkStationRowWriters(["packages/sync/src/a.pion", "packages/sync/src/b.pion"], r, { "packages/sync/src/a.pion": 1 }).length === 0, "rule 13: a listed write passes, comments and explicit non-overview kinds do not count");
    assert(checkStationRowWriters(["packages/sync/src/a.pion"], r, {}).length === 1, "rule 13: a write not listed fails");
    assert(checkStationRowWriters(["packages/sync/src/a.pion", "packages/sync/src/b.pion"], r, { "packages/sync/src/a.pion": 1, "packages/sync/src/b.pion": 1 }).length === 1, "rule 13: an entry no longer true fails");
    assert(checkStationRowWriters(["packages/sync/src/c.pion"], r, {}).length === 1, "rule 13: upsert_station_doc with variable kindVar fails unless listed");
    assert(checkStationRowWriters(["packages/sync/src/d.pion"], r, {}).length === 1, "rule 13: run_soon(store::sql_station_doc_put(), ...) fails unless listed");
    assert(checkStationRowWriters(["packages/store/src/x.pion"], r, {}).length === 1, "rule 13: store upsert_station_doc with variable kindVar fails unless listed");
    assert(checkStationRowWriters(["packages/sync/src/e.pion"], r, {}).length === 1, "rule 13: upsert_station_doc_in_burst with variable kindVar fails unless listed");
  }
  console.log("check-structure self-test: ok");
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const files = productionSources();
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const every = assertSources();
  const cells = allSources();
  if (!fs.existsSync(appRoot)) {
    console.error("check-structure: rule 6 reads the app's sources and pion/app/packages is not here (check it out)");
    process.exit(1);
  }
  const shipped = shippedSources(shippedPackages((p) => {
    const f = path.join(appRoot, p, "pion.toml");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
  }));
  const coreTs = (rel) => path.resolve(root, "..", "..", "client", "core-ts", "src", rel);
  const readTs = (rel) => (fs.existsSync(coreTs(rel)) ? fs.readFileSync(coreTs(rel), "utf8") : null);
  // (rules 7 and 11 read TypeScript core sources: a file not here would leave names unclassed or tables unchecked, so stop)
  const needTs = (rel, rule = 7) => {
    const text = readTs(rel);
    if (text === null) {
      console.error(`check-structure: rule ${rule} reads client/core-ts/src/${rel} and it is not here (check it out)`);
      process.exit(1);
    }
    return text;
  };
  const pionNames = pionCallNames(pionFunctions(files, read));
  const names = operationNames(needTs("ops.ts"), pionNames, tsCallNames(needTs("core/calls.ts"), (imp) => needTs(path.join("core", imp))));
  const classes = JSON.parse(needTs("write-classes.json"));
  const writes = checkWriteClasses(classes, names, putOpsOf(read("packages/sync/src/cc_put_specs.pion")));
  const errors = [
    ...writes,
    ...pionNames.unread.map((w) => `write-classes.json: ${w} is handed the name a call is answered by and reads it in no way rule 7 follows (a \`match\`, an \`==\`, a \`let\` of it as it is, or a call handing it on): read it so, or say in NAME_READ_OTHERWISE why no name it answers is left out`),
    ...Object.keys(NAME_READ_OTHERWISE).filter((f) => !pionNames.reached.has(f)).map((f) => `check-structure.mjs: NAME_READ_OTHERWISE's \`${f}\` is handed no call's name: take it out`),
    ...check(files, read), ...checkAsserts(every, read), ...checkSelfCells(cells, read), ...checkBoundedViews(files, read),
    ...checkReached(shipped, (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8")), ...checkListTopic(read(LIST_TOPIC.file)),
    ...checkPersonCrypto(files, read),
    ...checkRuntimes(fs.readFileSync(path.resolve(root, "..", "..", "client", "core-ts", "src", "format.ts"), "utf8"), read("packages/present/src/present_profile.pion")),
    ...checkDoingRows(files, read), ...checkCallDoing(classes, read(CALL_DOING)),
    ...checkCountedWrites(files, read, countedTablesOf(read("packages/store/src/transcript_room.pion")), tsLogTablesOf(needTs("db/schema.ts", 11))),
    ...checkStationRowWriters(files, read),
  ];
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const listed = Object.keys(OVER).length;
  console.log(`check-structure: ${files.length} production .pion files within ${MAX_LINES} lines (${listed} listed in OVER), no plain vault_secrets reads, no debug_assert in ${every.length} .pion files (pion/rules' among them), no closure kept in a cell naming itself in ${cells.length} .pion files, bounded views reading what is kept alone, every gated read asked by the app (${shipped.length} shipped sources) and the list read of what is kept, ${names.size} operations and calls each classed once (${(classes.todo ?? []).length} todo), rows on doing put by cc_call_doing.pion alone and its policy of every write decided, no counted row kept by an ignored insert, a person's lock verified through the core's cache`);
}
