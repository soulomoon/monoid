// Real TS-vs-Pion differential parity test + `TOPIC_SHAPES` wire contract verification for:
//   - `format_view.pion` (`format_day_label`, `plain_text_preview` via `regex-v0.1.0`,
//     `maker_of_model`, `present_listed_agent`, `parse_md_ast` via `markdown-v0.3.0` with its formulas, code spans and
//     a code block's `ink` as `md_math.pion` / `highlight_view.pion` read them)
//   - `marks_view.pion` (`project_workspace_marks` via `chat_marked` index + `prefs` + `outbox`)
//   - `chats_view.pion` & `chat_view.pion` (`project_chats`, `project_chat` with `MdStore` cache hit)
//
// Compiles a temporary standalone Pion driver in `os.tmpdir()` (zero edits to `packages/parity_cli`),
// feeds the EXACT same inputs to BOTH real `client/core-ts/src/*.ts` AND compiled native Pion code,
// asserts 0 diffs, and validates Pion's actual JSON outputs through `conform(TOPIC_SHAPES.*)`.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { plainText } from "../../../client/core-ts/src/plain.ts";
import * as formatTs from "../../../client/core-ts/src/format.ts";
import * as presentTs from "../../../client/core-ts/src/present.ts";
import { badgeOf, Counts, failureOf } from "../../../client/core-ts/src/views/marks.ts";
import { quickOptions } from "../../../client/core-ts/src/decisions.ts";
import { parse as parseMdTs } from "../../../client/core-ts/src/markdown.ts";
import { conform } from "../../../client/core-ts/src/conform.ts";
import { sessionSpeedMarkText } from "../../../client/core-ts/src/choose.ts";
import { attention as attentionTs, find as findTs, runnableOn as runnableOnTs, quotaFor as quotaForTs } from "../../../client/core-ts/src/views/models.ts";
import { AGY_FILE_INPUT_NAME, isThreadCommand, makeAgyFileInputName } from "../../../client/core-ts/src/agy-file-input.ts";
import { cleanReceivedMessageText } from "../../../client/core-ts/src/history.ts";
import { newerWorkspaceSettings, workspaceSettingsOf } from "../../../client/core-ts/src/workspace-settings.ts";
import { SHAPES, TOPIC_SHAPES } from "../../../client/core-ts/src/shapes/schema.ts";
import { holdLanguage, setCurrent } from "../../../client/core-ts/src/i18n.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PIONC = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

let tmpDir = "";
let driverBin = "";

function callDriver(requests) {
  const input = requests.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const res = spawnSync(driverBin, [], {
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`views parity driver failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  }
  return res.stdout
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "views-parity-"));
  fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });

  // A workspace of its own with the client core's dependencies, their paths made absolute.
  const ccRoot = path.join(REPO_ROOT, "pion/client-core");
  const wsDeps = fs
    .readFileSync(path.join(ccRoot, "pion.toml"), "utf8")
    .split("[workspace.dependencies]")[1]
    .replace(/path = "([^"]+)"/g, (_, p) => `path = "${path.resolve(ccRoot, p)}"`);
  const toml = `[package]
name = "views_parity_driver"
version = "0.1.0"

[workspace]
members = ["."]

[workspace.dependencies]${wsDeps}
[dependencies]
base_codec = { workspace = true }
effect = { workspace = true }
outbox = { workspace = true }
present = { workspace = true }
protocol = { workspace = true }
shell = { workspace = true }
sql = { workspace = true }
store = { workspace = true }
sync = { workspace = true }
views = { workspace = true }
wire = { workspace = true }
`;

  const mainPion = `import "base_codec"
import "effect"
import "outbox"
import "present"
import "protocol"
import "shell"
import "sql"
import "store"
import "sync"
import "views"
import "wire"

fn jstr(j : base_codec::Json, k : String) -> String {
  match base_codec::json_get(j, k) {
    Some(base_codec::Json::Str(s)) => s
    _ => ""
  }
}

fn jint64(j : base_codec::Json, k : String) -> Int64 {
  match base_codec::json_get(j, k) {
    Some(base_codec::Json::Num(n, repr)) => {
      if repr.length() > 0 {
        match base_codec::parse_int64_str(repr) { Some(v) => v; None => n.to_int64() }
      } else { n.to_int64() }
    }
    _ => 0L
  }
}

fn jint(j : base_codec::Json, k : String) -> Int {
  jint64(j, k).to_int()
}

fn make_mem_db(
  workspaces : Array[(String, String)],
  stations : Array[(String, String)],
  chats : Array[(String, String, Int, Int64, Int, String)],
  entries : Array[(String, Int, Int, String)],
  outboxes : Array[(String, Int, String)],
  md_kept : Array[(String, String, String)],
) -> sql::Sql {
  let sh = shell::Shell::stood_in(
    effect::Runtime::new(),
    fn(_ : Int64, _ : String, _ : base_codec::Json, _ : Option[Bytes]) -> Unit {},
    fn(op : String, args : base_codec::Json) -> shell::AskResult {
      if op == "sql.open" { return shell::AskResult::Ok(base_codec::json_obj([("id", base_codec::json_int(1))])) }
      if op == "sql.close" || op == "sql.exec" { return shell::AskResult::Ok(base_codec::json_null()) }
      let stmt = jstr(args, "sql")
      let p = match base_codec::json_get(args, "params") { Some(base_codec::Json::Arr(a)) => a; _ => [] }
      let p0 = if p.length() > 0 { match p[0] { base_codec::Json::Str(s) => s; _ => "" } } else { "" }
      let p1 = if p.length() > 1 { match p[1] { base_codec::Json::Str(s) => s; _ => "" } } else { "" }
      let p2 = if p.length() > 2 { match p[2] { base_codec::Json::Str(s) => s; _ => "" } } else { "" }
      let rows : Array[base_codec::Json] = []
      if stmt == "SELECT id, json, confirmed FROM workspace ORDER BY id" {
        for i in 0..<workspaces.length() {
          rows.push(base_codec::json_arr([base_codec::json_str(workspaces[i].0), base_codec::json_str(workspaces[i].1), base_codec::json_int(1)]))
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == "SELECT address, kind, json, confirmed FROM station WHERE kind = ? ORDER BY address" {
        for i in 0..<stations.length() {
          rows.push(base_codec::json_arr([base_codec::json_str(stations[i].0), base_codec::json_str("overview"), base_codec::json_str(stations[i].1), base_codec::json_int(1)]))
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == "SELECT id, last_active, json, unread FROM chat WHERE station = ? AND archived = 0 AND coalesce(led, 0) = 0 AND (tone IS NOT NULL OR asks = 1)" || stmt == "SELECT id, last_active, json, unread FROM chat WHERE station = ? AND archived = 0 AND (tone IS NOT NULL OR asks = 1)" {
        for i in 0..<chats.length() {
          if chats[i].0 == p0 {
            rows.push(base_codec::json_arr([
              base_codec::json_str(chats[i].1),
              base_codec::json_int64(chats[i].3),
              base_codec::json_str(chats[i].5),
              base_codec::json_int(chats[i].4),
            ]))
          }
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == store::sql_outbox_all() {
        for i in 0..<outboxes.length() {
          rows.push(base_codec::json_arr([base_codec::json_str(outboxes[i].0), base_codec::json_int(outboxes[i].1), base_codec::json_str(outboxes[i].2)]))
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == "SELECT thread, json FROM outbox WHERE station = ?" {
        for i in 0..<outboxes.length() {
          if outboxes[i].0 == p0 {
            rows.push(base_codec::json_arr([base_codec::json_int(outboxes[i].1), base_codec::json_str(outboxes[i].2)]))
          }
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == store::sql_chat_window() {
        for i in 0..<chats.length() {
          let c = chats[i]
          rows.push(base_codec::json_arr([
            base_codec::json_str(c.0),
            base_codec::json_int(0),
            base_codec::json_str(c.1),
            base_codec::json_null(),
            base_codec::json_int64(c.3),
            base_codec::json_num(i.to_double()),
          ]))
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == store::sql_chat_window_payloads() {
        match base_codec::json_parse(p0) {
          base_codec::JsonParseResult::Ok(base_codec::Json::Arr(keys)) => {
            for key in keys {
              match key {
                base_codec::Json::Arr(parts) if sql::col_int(parts, 1) == 0 => {
                  let st = sql::col_text(parts, 0)
                  let id = sql::col_text(parts, 2)
                  for c in chats {
                    if c.0 == st && c.1 == id {
                      rows.push(base_codec::json_arr([
                        base_codec::json_str(st), base_codec::json_str(id),
                        base_codec::json_str(c.5), base_codec::json_int(c.4),
                      ]))
                    }
                  }
                }
                _ => ()
              }
            }
          }
          _ => ()
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt == store::sql_chat_by_key() {
        for i in 0..<chats.length() {
          let c = chats[i]
          if c.0 == p0 && c.1 == p2 {
            rows.push(base_codec::json_arr([
              base_codec::json_str(c.0), base_codec::json_int(0), base_codec::json_str(c.1),
              base_codec::json_str(c.5),
            ]))
          }
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt.contains("min(n)") {
        rows.push(base_codec::json_arr([base_codec::json_int(1), base_codec::json_int(2), base_codec::json_int(2)]))
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt.contains("FROM entry") {
        if stmt.contains("DESC") {
          let mut i = entries.length() - 1
          while i >= 0 {
            let e = entries[i]
            rows.push(base_codec::json_arr([base_codec::json_int(e.2), base_codec::json_str(e.3)]))
            i -= 1
          }
        } else {
          for i in 0..<entries.length() {
            let e = entries[i]
            rows.push(base_codec::json_arr([base_codec::json_int(e.2), base_codec::json_str(e.3)]))
          }
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      if stmt.contains("FROM md_kept") {
        for i in 0..<md_kept.length() {
          rows.push(base_codec::json_arr([base_codec::json_str(md_kept[i].1), base_codec::json_int64(1795460000000L), base_codec::json_str(md_kept[i].2)]))
        }
        return shell::AskResult::Ok(base_codec::json_arr(rows))
      }
      shell::AskResult::Ok(base_codec::json_arr(rows))
    },
    fn(n : Int) -> Bytes { Bytes::new(n) },
  )
  match sql::Sql::open(sh, "mem") {
    sql::SqlResult::Ok(d) => d
    sql::SqlResult::Err(e) => panic(e.message)
  }
}

fn handle(world : World, req : base_codec::Json) -> String {
  let op = jstr(req, "op")
  let args = match base_codec::json_get(req, "args") { Some(v) => v; None => base_codec::json_null() }
  if op == "e2e_sse_marks_read" {
    let rt = effect::Runtime::new()
    let sh = shell::Shell::stood_in(
      rt,
      fn(_ : Int64, _ : String, _ : base_codec::Json, _ : Option[Bytes]) -> Unit {},
      fn(sop : String, sargs : base_codec::Json) -> shell::AskResult {
        io_println(world, base_codec::json_stringify(base_codec::json_obj([
          ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str(sop)), ("args", sargs)])),
        ])))
        match io_read_line(world) {
          Some(line) => match base_codec::json_parse(line) {
            base_codec::JsonParseResult::Ok(resp) => match base_codec::json_get(resp, "err") {
              Some(base_codec::Json::Str(e)) => shell::AskResult::Err(shell::ShellError::{ message: e })
              _ => match base_codec::json_get(resp, "ok") {
                Some(v) => shell::AskResult::Ok(v)
                None => shell::AskResult::Ok(base_codec::json_null())
              }
            }
            base_codec::JsonParseResult::Err(e) => shell::AskResult::Err(shell::ShellError::{ message: e })
          }
          None => shell::AskResult::Err(shell::ShellError::{ message: "eof" })
        }
      },
      fn(n : Int) -> Bytes { Bytes::new(n) },
    )
    let acct = match store::open_account_db(sh, "e2e") {
      sql::SqlResult::Ok(a) => a
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    let db = acct.db
    match store::ensure_shared_sidecar(db) {
      sql::SqlResult::Ok(_) => ()
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    match db.exec("CREATE INDEX IF NOT EXISTS chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND coalesce(led, 0) = 0 AND (tone IS NOT NULL OR asks = 1); DROP INDEX IF EXISTS chat_marked;") {
      sql::SqlResult::Ok(_) => ()
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    let st = "ws-live/st-1"
    // Seed workspace.json (empty station table!) and local thread read cursors (read=5 for threads 11 & 14).
    let _ = db.run(
      "INSERT INTO workspace (id, json, confirmed) VALUES (?, ?, 1)",
      params=[base_codec::json_str("ws-live"), base_codec::json_str(jstr(args, "wsJson"))],
    )
    let _ = db.run(
      "INSERT INTO thread (station, id, listed, last, read, unread, json) VALUES (?, 11, 1, 10, 5, 1, '{}')",
      params=[base_codec::json_str(st)],
    )
    let _ = db.run(
      "INSERT INTO thread (station, id, listed, last, read, unread, json) VALUES (?, 14, 1, 10, 5, 1, '{}')",
      params=[base_codec::json_str(st)],
    )
    let ob : outbox::FrameOutbox[sync::CoreEvent] = outbox::FrameOutbox::new(fn() -> Unit {})
    let tr = sync::StationTransport::{
      request_k: fn(_m : String, _p : String, _h : Array[(String, String)], _b : Bytes, k : (effect::Exit[sync::HttpReply]) -> Unit) -> Unit {
        k(effect::Exit::Interrupted)
      },
      stream_k: fn(_p : String, _h : Array[(String, String)], _on : (Bytes) -> Unit, k : (effect::Exit[Unit]) -> Unit) -> Unit {
        k(effect::Exit::Succeeded(()))
      },
    }
    let se = sync::StationEvents::new("ws-live", st, db, ob, tr)
    se.set_viewer_email("alice@still.fail")
    let evs : Array[wire::Event] = [
      wire::Event::{ id: Some("e-1"), name: "chat-shared", data: jstr(args, "evUnread") },
      wire::Event::{ id: Some("e-2"), name: "chat-shared", data: jstr(args, "evFailed") },
      wire::Event::{ id: Some("e-3"), name: "chat-shared", data: jstr(args, "evCard") },
      wire::Event::{ id: Some("e-4"), name: "chat-shared", data: jstr(args, "evNeed") },
    ]
    match se.apply_sse_batch(evs) {
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
      sql::SqlResult::Ok(_) => ()
    }
    let marks_before = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh") {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    match store::update_thread_read(db, st, 11, 10, 0) {
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
      sql::SqlResult::Ok(_) => ()
    }
    match store::update_thread_read(db, st, 14, 10, 0) {
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
      sql::SqlResult::Ok(_) => ()
    }
    let marks_after_read = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh") {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    let dismiss_evs : Array[wire::Event] = [
      wire::Event::{ id: Some("e-5"), name: "dismiss", data: jstr(args, "evDismiss") },
    ]
    match se.apply_sse_batch(dismiss_evs) {
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
      sql::SqlResult::Ok(_) => ()
    }
    let marks_after_dismiss = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh") {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    return base_codec::json_stringify(base_codec::json_obj([
      ("ok", base_codec::json_obj([
        ("marksBefore", marks_before),
        ("marksAfterRead", marks_after_read),
        ("marksAfterDismiss", marks_after_dismiss),
      ])),
    ]))
  }
  if op == "e2e_r5_read_reconcile" {
    let rt = effect::Runtime::new()
    let sh = shell::Shell::stood_in(
      rt,
      fn(_ : Int64, _ : String, _ : base_codec::Json, _ : Option[Bytes]) -> Unit {},
      fn(sop : String, sargs : base_codec::Json) -> shell::AskResult {
        io_println(world, base_codec::json_stringify(base_codec::json_obj([
          ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str(sop)), ("args", sargs)])),
        ])))
        match io_read_line(world) {
          Some(line) => match base_codec::json_parse(line) {
            base_codec::JsonParseResult::Ok(resp) => match base_codec::json_get(resp, "err") {
              Some(base_codec::Json::Str(e)) => shell::AskResult::Err(shell::ShellError::{ message: e })
              _ => match base_codec::json_get(resp, "ok") {
                Some(v) => shell::AskResult::Ok(v)
                None => shell::AskResult::Ok(base_codec::json_null())
              }
            }
            base_codec::JsonParseResult::Err(e) => shell::AskResult::Err(shell::ShellError::{ message: e })
          }
          None => shell::AskResult::Err(shell::ShellError::{ message: "eof" })
        }
      },
      fn(n : Int) -> Bytes { Bytes::new(n) },
    )
    let acct = match store::open_account_db(sh, "e2e-r5") {
      sql::SqlResult::Ok(a) => a
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
    }
    let db = acct.db
    let _ = store::ensure_shared_sidecar(db)
    let ws = "01M3HNG540559HJG7H4RCWW0TF"
    let st = "01M3HNG540559HJG7H4RCWW0TF/st-1"
    let _ = db.run(
      "INSERT INTO workspace (id, json, confirmed) VALUES (?, ?, 1000)",
      params=[base_codec::json_str(ws), base_codec::json_str(jstr(args, "wsJson"))],
    )
    let _ = store::upsert_station_doc(db, st, "overview", jstr(args, "overviewJson"), confirmed=Some(1000L))
    let _ = db.run("INSERT INTO list (station, list, confirmed, rev) VALUES (?, 'chats', NULL, 1)", params=[base_codec::json_str(st)])
    let _ = db.run(
      "INSERT INTO thread (station, id, listed, last, read, unread, json) VALUES (?, 7, 1, 10, 2, 8, '{}')",
      params=[base_codec::json_str(st)],
    )
    let _ = db.run(
      "INSERT INTO thread (station, id, listed, last, read, unread, json) VALUES (?, 8, 1, 10, 2, 8, '{}')",
      params=[base_codec::json_str(st)],
    )
    let _ = db.run(
      "INSERT INTO thread (station, id, listed, last, read, unread, json) VALUES (?, 9, 1, 10, 2, 8, '{}')",
      params=[base_codec::json_str(st)],
    )
    let ob0 : outbox::FrameOutbox[sync::CoreEvent] = outbox::FrameOutbox::new(fn() -> Unit {})
    let tr_idle = sync::StationTransport::{
      request_k: fn(_m : String, _p : String, _h : Array[(String, String)], _b : Bytes, k : (effect::Exit[sync::HttpReply]) -> Unit) -> Unit {
        k(effect::Exit::Interrupted)
      },
      stream_k: fn(_p : String, _h : Array[(String, String)], _on : (Bytes) -> Unit, k : (effect::Exit[Unit]) -> Unit) -> Unit {
        k(effect::Exit::Succeeded(()))
      },
    }
    let se = sync::StationEvents::new(ws, st, db, ob0, tr_idle)
    se.set_viewer_email("alice@example.com")
    match se.apply_sse_batch([
      wire::Event::{ id: Some("e-1"), name: "chat-shared", data: jstr(args, "chat7") },
      wire::Event::{ id: Some("e-2"), name: "chat-shared", data: jstr(args, "chat9") },
    ]) {
      sql::SqlResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e.message))]))
      sql::SqlResult::Ok(_) => ()
    }

    let stream_chunks : Array[(Bytes) -> Unit] = []
    let held_put8 : Array[(effect::Exit[sync::HttpReply]) -> Unit] = []
    let put8_count : Array[Int] = [0]
    let held_put9 : Array[(effect::Exit[sync::HttpReply]) -> Unit] = []
    let chat7_raw = jstr(args, "chat7")
    let summary7_raw = jstr(args, "summary7")
    let chat9_raw = jstr(args, "chat9")
    let overview_raw = jstr(args, "overviewJson")
    let marks_raw = jstr(args, "marksJson")
    let threads_raw = jstr(args, "threadsJson")
    let tr_live = sync::StationTransport::{
      request_k: fn(method_name : String, path : String, _h : Array[(String, String)], body : Bytes, k : (effect::Exit[sync::HttpReply]) -> Unit) -> Unit {
        if path == "/changed/shared" || path == "/batch" {
          k(effect::Exit::Succeeded(sync::HttpReply::{ status: 404, headers: [], body: "{}".to_bytes() }))
          return
        }
        if path == "/overview" {
          k(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: overview_raw.to_bytes() }))
          return
        }
        if method_name == "PUT" && path == "/threads/8/read" {
          put8_count[0] = put8_count[0] + 1
          if put8_count[0] == 1 {
            held_put8.push(k)
          } else {
            k(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: body }))
          }
          return
        }
        if method_name == "PUT" && path == "/threads/9/read" {
          held_put9.push(k)
          return
        }
        if method_name == "PUT" && path == "/threads/7/read" {
          k(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: body }))
          return
        }
        if path.starts_with("/chats?marks=1") {
          k(effect::Exit::Succeeded(sync::HttpReply::{
            status: 200,
            headers: [("content-type", "application/json")],
            body: marks_raw.to_bytes(),
          }))
          return
        }
        if path.starts_with("/chats?shared=1") {
          k(effect::Exit::Succeeded(sync::HttpReply::{
            status: 200,
            headers: [("content-type", "application/json")],
            body: ("[" + chat7_raw + "," + chat9_raw + "]").to_bytes(),
          }))
          return
        }
        if path == "/threads/7" && summary7_raw.length() > 0 {
          k(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: summary7_raw.to_bytes() }))
          return
        }
        if path.starts_with("/threads") {
          k(effect::Exit::Succeeded(sync::HttpReply::{
            status: 200,
            headers: [("content-type", "application/json")],
            body: threads_raw.to_bytes(),
          }))
          return
        }
        k(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: "[]".to_bytes() }))
      },
      stream_k: fn(_p : String, _h : Array[(String, String)], on_chunk : (Bytes) -> Unit, _k : (effect::Exit[Unit]) -> Unit) -> Unit {
        stream_chunks.push(on_chunk)
        on_chunk(": ok\\n\\n".to_bytes())
      },
    }

    let wire_frames : Array[String] = []
    let core = sync::ClientCore::new(ws, st, rt, db, tr_live, fn() -> Unit {})
    let _ = core.set_db_account_sub("u-alice")
    match base_codec::json_parse(jstr(args, "meJson")) {
      base_codec::JsonParseResult::Ok(me_j) => match sync::parse_cloud_me_strict(me_j) {
        Ok(me) => { let _ = core.commit_cloud_me(me, req_seq=1L) }
        Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e))]))
      }
      base_codec::JsonParseResult::Err(e) => return base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str(e))]))
    }
    core.set_viewer("alice@example.com", sub="u-alice", role="owner", device_id="dev-1")
    core.set_wire_sink(fn(txt : String, _b : Option[Bytes]) -> Unit { wire_frames.push(txt) })
    core.attach_station_transport(st, tr_live, workspace=ws)
    core.start()
    let _ = rt.run_ready()
    rt.advance(40)
    let _ = rt.run_ready()

    // Seed legacy row c-legacy (with unread: true inside json and made = 3) and verify c-partial starts with made = 3 and no $.unread!
    io_println(world, base_codec::json_stringify(base_codec::json_obj([
      ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str("seed_legacy_and_check_initial_7")), ("args", base_codec::json_null())])),
    ])))
    let _ = io_read_line(world)

    // 1. Subscribe to chats (unread: true) and chats (unread: true, tag: "ops").
    let sub_unread_0 = match core.handle_wire(jstr(args, "subUnreadCmd")) {
      Some((t, _)) => t
      None => ""
    }
    let sub_tag_0 = match core.handle_wire(jstr(args, "subTagCmd")) {
      Some((t, _)) => t
      None => ""
    }

    // Partial read on thread 7: chat.read(seq=5) (last.seq = 10) -> keeps chat.unread = 1 & chat_tag.unread = 1!
    let _ = core.handle_wire(jstr(args, "read7_5"))
    let _ = rt.run_ready()
    rt.advance(20)
    let _ = rt.run_ready()
    let sub_unread_after_5 = match core.router.refresh_sub_force(10L) {
      Some((_, ev)) => (protocol::encode_core_event(ev)).0
      None => ""
    }
    let sub_tag_after_5 = match core.router.refresh_sub_force(11L) {
      Some((_, ev)) => (protocol::encode_core_event(ev)).0
      None => ""
    }
    io_println(world, base_codec::json_stringify(base_codec::json_obj([
      ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str("checkpoint_after_partial_7")), ("args", base_codec::json_null())])),
    ])))
    let _ = io_read_line(world)

    if jstr(args, "readEventFirst") == "yes" {
      if stream_chunks.length() == 0 { panic("station stream not open") }
      (stream_chunks[stream_chunks.length() - 1])("id: abcd.1\\nevent: read\\ndata: {\\"thread\\":7,\\"n\\":10}\\n\\n".to_bytes())
      let _ = rt.run_ready()
      io_println(world, "{\\"sql_rpc\\":{\\"op\\":\\"checkpoint_after_sse_read\\",\\"args\\":null}}")
      let _ = io_read_line(world)
    }
    if summary7_raw.length() > 0 {
      rt.advance(400)
      let _ = rt.run_ready()
      io_println(world, "{\\"sql_rpc\\":{\\"op\\":\\"checkpoint_after_summary\\",\\"args\\":null}}")
      let _ = io_read_line(world)
    }
    // Full read on thread 7: chat.read(seq=10) -> clears chat.unread = 0 & chat_tag.unread = 0!
    let _ = core.handle_wire(jstr(args, "read7_10"))
    let _ = rt.run_ready()
    rt.advance(20)
    let _ = rt.run_ready()
    let sub_unread_after_10 = match core.router.refresh_sub_force(10L) {
      Some((_, ev)) => (protocol::encode_core_event(ev)).0
      None => ""
    }
    let sub_tag_after_10 = match core.router.refresh_sub_force(11L) {
      Some((_, ev)) => (protocol::encode_core_event(ev)).0
      None => ""
    }

    // 2. Late PUT(5) on thread 8 after newer summary advances SQLite thread 8 to read = 8, unread = 2!
    let _ = core.handle_wire(jstr(args, "read8_5"))
    let _ = rt.run_ready()
    let _ = db.run("UPDATE thread SET last = 10, read = 8, unread = 2 WHERE station = ? AND id = 8", params=[base_codec::json_str(st)])
    if held_put8.length() > 0 {
      (held_put8[0])(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: jstr(args, "put8Reply").to_bytes() }))
    }
    let _ = rt.run_ready()
    rt.advance(20)
    let _ = rt.run_ready()
    let conf8_after_late_put = core.effective_read_position(st, 8).unwrap_or(-1)
    io_println(world, base_codec::json_stringify(base_codec::json_obj([
      ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str("checkpoint_after_late_put_8")), ("args", base_codec::json_null())])),
    ])))
    let _ = io_read_line(world)

    // Explicit chat.read(seq=8) on thread 8 MUST NOT short-circuit because confirmed_reads stayed 5!
    let _ = core.handle_wire(jstr(args, "read8_8"))
    let _ = rt.run_ready()
    rt.advance(20)
    let _ = rt.run_ready()
    let conf8_after_explicit_8 = core.effective_read_position(st, 8).unwrap_or(-1)

    // 3. Dispatch chat.read(seq=10) on thread 9, arm 1-shot SELECT fault in JS harness right before 200 reply, verify sql_error + retry clean!
    let _ = core.handle_wire(jstr(args, "read9_10_1"))
    let _ = rt.run_ready()
    io_println(world, base_codec::json_stringify(base_codec::json_obj([
      ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str("arm_1shot_thread_select_fail")), ("args", base_codec::json_null())])),
    ])))
    let _ = io_read_line(world)
    if held_put9.length() > 0 {
      (held_put9[0])(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: jstr(args, "put9Reply").to_bytes() }))
    }
    let _ = rt.run_ready()
    rt.advance(20)
    let _ = rt.run_ready()
    io_println(world, base_codec::json_stringify(base_codec::json_obj([
      ("sql_rpc", base_codec::json_obj([("op", base_codec::json_str("checkpoint_after_select_fail_9")), ("args", base_codec::json_null())])),
    ])))
    let _ = io_read_line(world)
    let conf9_after_fail = core.effective_read_position(st, 9).unwrap_or(-1)

    let _ = core.handle_wire(jstr(args, "read9_10_2"))
    let _ = rt.run_ready()
    if held_put9.length() > 1 {
      (held_put9[1])(effect::Exit::Succeeded(sync::HttpReply::{ status: 200, headers: [("content-type", "application/json")], body: jstr(args, "put9Reply").to_bytes() }))
    }
    let _ = rt.run_ready()
    rt.advance(20)
    let _ = rt.run_ready()
    let conf9_after_retry = core.effective_read_position(st, 9).unwrap_or(-1)

    core.stop()
    let _ = rt.run_ready()
    let frames_j : Array[base_codec::Json] = []
    for f in wire_frames { frames_j.push(base_codec::json_str(f)) }
    return base_codec::json_stringify(base_codec::json_obj([
      ("ok", base_codec::json_obj([
        ("subUnread0", base_codec::json_str(sub_unread_0)),
        ("subTag0", base_codec::json_str(sub_tag_0)),
        ("subUnreadAfter5", base_codec::json_str(sub_unread_after_5)),
        ("subTagAfter5", base_codec::json_str(sub_tag_after_5)),
        ("subUnreadAfter10", base_codec::json_str(sub_unread_after_10)),
        ("subTagAfter10", base_codec::json_str(sub_tag_after_10)),
        ("conf8AfterLatePut", base_codec::json_int(conf8_after_late_put)),
        ("conf8AfterExplicit8", base_codec::json_int(conf8_after_explicit_8)),
        ("put8Count", base_codec::json_int(put8_count[0])),
        ("conf9AfterFail", base_codec::json_int(conf9_after_fail)),
        ("conf9AfterRetry", base_codec::json_int(conf9_after_retry)),
        ("frames", base_codec::json_arr(frames_j)),
      ])),
    ]))
  }
  if op == "plain_text_preview" {
    let out = views::plain_text_preview(jstr(args, "text"), lang=jstr(args, "lang"))
    return base_codec::json_stringify(base_codec::json_obj([("ok", base_codec::json_str(out))]))
  }
  if op == "format_day_label" {
    let out = views::format_day_label(jint64(args, "ms"), jint64(args, "now"), jint(args, "offset"), jstr(args, "lang"))
    return base_codec::json_stringify(base_codec::json_obj([("ok", base_codec::json_str(out))]))
  }
  if op == "maker_of_model" {
    let out = match views::maker_of_model(jstr(args, "model"), lang=jstr(args, "lang")) {
      Some((id, name)) => base_codec::json_obj([("id", base_codec::json_str(id)), ("name", base_codec::json_str(name))])
      None => base_codec::json_null()
    }
    return base_codec::json_stringify(base_codec::json_obj([("ok", out)]))
  }
  if op == "present_listed_agent" {
    let ag = match base_codec::json_get(args, "agent") { Some(v) => v; None => base_codec::json_obj([]) }
    let out = views::present_listed_agent(ag, lang=jstr(args, "lang"))
    return base_codec::json_stringify(base_codec::json_obj([("ok", out)]))
  }
  if op == "parse_md_ast" {
    let out = views::parse_md_ast(jstr(args, "text"))
    return base_codec::json_stringify(base_codec::json_obj([("ok", out)]))
  }
  if op == "failure_key_of" {
    let row = match base_codec::json_get(args, "row") { Some(v) => v; None => base_codec::json_obj([]) }
    let out = views::failure_key_of(jstr(args, "station"), row)
    return base_codec::json_stringify(base_codec::json_obj([("ok", base_codec::json_str(out))]))
  }
  if op == "project_bundle" {
    // Build realistic 205-chat workspace (chat #205 pending card + chat #1 unread + chat #2 failed + failed outbox)
    // and run real Pion project_chats, project_chat (with MdStore cache hit), and project_workspace_marks!
    let now = 1795460000000L
    let ws_id = "ws-demo"
    let st_addr = "ws-demo/st-tokyo"
    let chats : Array[(String, String, Int, Int64, Int, String)] = []
    for i in 1..<206 {
      let cid = "c-" + i.to_string()
      let is_unread = i == 1
      let is_failed = i == 2
      let is_card = i == 205
      let ags : Array[base_codec::Json] = if is_failed {
        [base_codec::json_obj([
          ("key", base_codec::json_str("s-2")),
          ("runtime", base_codec::json_str("claude")),
          ("model", base_codec::json_str("claude-opus-5-5")),
          ("lastTurn", base_codec::json_obj([("outcome", base_codec::json_str("failed")), ("endedAt", base_codec::json_int64(now - 5000L))])),
        ])]
      } else {
        [base_codec::json_obj([
          ("key", base_codec::json_str("s-" + i.to_string())),
          ("runtime", base_codec::json_str("agy")),
          ("model", base_codec::json_str("gemini-4-neon")),
        ])]
      }
      // Match real Hermes TS DB (db/chats.ts): strip unread from chat.json completely
      // and store it ONLY in SQL column chat.unread (1 for c-1, 0 otherwise).
      let cf : Array[(String, base_codec::Json)] = [
        ("id", base_codec::json_str(cid)),
        ("session", base_codec::json_str(cid)),
        ("thread", base_codec::json_int(i)),
        ("title", base_codec::json_str("Chat " + i.to_string())),
        ("mine", base_codec::json_bool(true)),
        ("pinned", base_codec::json_bool(false)),
        ("lastActiveAt", base_codec::json_int64(now - (i * 1000).to_int64())),
        ("agents", base_codec::json_arr(ags)),
        ("creator", base_codec::json_obj([("id", base_codec::json_str("u-alice")), ("email", base_codec::json_str("alice@still.fail"))])),
        ("last", base_codec::json_obj([("seq", base_codec::json_int(1)), ("authorKind", base_codec::json_str("agent")), ("text", base_codec::json_str("已完成 **任务** https://still.fail/你"))])),
      ]
      if is_card {
        cf.push(("card", base_codec::json_obj([
          ("seq", base_codec::json_int(9)),
          ("card", base_codec::json_obj([
            ("type", base_codec::json_str("options")),
            ("assignee", base_codec::json_str("alice@still.fail")),
            ("options", base_codec::json_arr([
              base_codec::json_obj([("label", base_codec::json_str("Approve")), ("recommended", base_codec::json_bool(true))]),
              base_codec::json_obj([("label", base_codec::json_str("  Later ")), ("detail", base_codec::json_str("  稍后再看：先等 CI 全绿再合并，避免主干变红😀 并通知值班同学和所有相关的人，这一段很长要截到六十个单位以内😀😀才放进行里 "))]),
              base_codec::json_obj([("label", base_codec::json_str(""))]),
            ])),
          ])),
        ])))
      }
      chats.push((st_addr, cid, i, now - (i * 1000).to_int64(), if is_unread { 1 } else { 0 }, base_codec::json_stringify(base_codec::json_obj(cf))))
    }
    let cached_md_text = "### Cached Heading\\n\\nBody with *italic*"
    let cached_md_json = "[{\\"cached\\":true}]"
    let uncached_md_text = "> Quote\\n\\n| A | B |\\n| --- | --- |\\n| 1 | ~~2~~ |"
    let entries : Array[(String, Int, Int, String)] = [
      (st_addr, 1, 1, base_codec::json_stringify(base_codec::json_obj([
        ("n", base_codec::json_int(1)), ("kind", base_codec::json_str("message")), ("authorKind", base_codec::json_str("agent")),
        ("author", base_codec::json_str("s-1")), ("authorModel", base_codec::json_str("gemini-4-neon")), ("at", base_codec::json_int64(now - 60000L)),
        ("text", base_codec::json_str(cached_md_text)),
      ]))),
      (st_addr, 1, 2, base_codec::json_stringify(base_codec::json_obj([
        ("n", base_codec::json_int(2)), ("kind", base_codec::json_str("message")), ("authorKind", base_codec::json_str("agent")),
        ("author", base_codec::json_str("s-1")), ("authorModel", base_codec::json_str("gemini-4-neon")), ("at", base_codec::json_int64(now - 30000L)),
        ("text", base_codec::json_str(uncached_md_text)),
      ]))),
    ]
    let outboxes : Array[(String, Int, String)] = [
      (st_addr, 99, base_codec::json_stringify(base_codec::json_arr([
        base_codec::json_obj([("state", base_codec::json_str("failed")), ("text", base_codec::json_str("离线发送失败")), ("at", base_codec::json_int64(now - 1000L))]),
      ]))),
      // Duplicate-thread guard: thread 3 ALSO exists in chat table (unread) + has failed outbox -> MUST count ONCE as alert, never twice!
      (st_addr, 3, base_codec::json_stringify(base_codec::json_arr([
        base_codec::json_obj([("status", base_codec::json_str("failed")), ("text", base_codec::json_str("同线程重复计数防线")), ("at", base_codec::json_int64(now - 2000L))]),
      ]))),
    ]
    // Add second workspace ws-other with 1 unread chat to verify cross-workspace others & othersLabel!
    let ws2_id = "ws-other"
    let st2_addr = "ws-other/st-osaka"
    chats.push((st2_addr, "c-other-1", 1, now - 500L, 1, base_codec::json_stringify(base_codec::json_obj([
      ("id", base_codec::json_str("c-other-1")),
      ("session", base_codec::json_str("c-other-1")),
      ("thread", base_codec::json_int(1)),
      ("title", base_codec::json_str("Other WS Chat")),
      ("mine", base_codec::json_bool(true)),
      ("lastActiveAt", base_codec::json_int64(now - 500L)),
      ("agents", base_codec::json_arr([])),
      ("creator", base_codec::json_obj([("id", base_codec::json_str("u-alice")), ("email", base_codec::json_str("alice@still.fail"))])),
    ]))))
    let md_kept : Array[(String, String, String)] = [
      (st_addr, store::md_key(cached_md_text), cached_md_json),
    ]
    let db = make_mem_db(
      [(ws_id, "{\\"id\\":\\"ws-demo\\",\\"name\\":\\"Monoid Lab\\"}"), (ws2_id, "{\\"id\\":\\"ws-other\\",\\"name\\":\\"Other Lab\\"}")],
      [(st_addr, "{\\"id\\":\\"st-tokyo\\",\\"name\\":\\"Tokyo Studio\\"}"), (st2_addr, "{\\"id\\":\\"st-osaka\\",\\"name\\":\\"Osaka Studio\\"}")],
      chats,
      entries,
      outboxes,
      md_kept,
    )
    let st_brief = views::StationBrief::{
      address: st_addr, id: "st-tokyo", name: "Tokyo Studio", emoji: None, icon: None,
      online: false, updating: false, offline_text: Some("Tokyo Studio 离线"), reconnecting_text: None, running: 0,
    }
    let memo = views::RowsMemo::new()
    let vmarks = views::ViewerMarks::new("alice@still.fail")
    let chats_v = match views::project_chats(db, ws_id, [st_brief], now, memo, vmarks, window_limit=5, tz_offset_ms=540L * 60000L, lang="zh") {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => panic(e.message)
    }
    let md_store = store::MdStore::new(db, st_addr)
    let chat_v = match views::project_chat(db, md_store, st_addr, 1, "alice@still.fail", now, utc_offset_min=540, lang="zh", online=false, station_name="Tokyo Studio") {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => panic(e.message)
    }
    let marks_all = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh") {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => panic(e.message)
    }
    let fail_key = st_addr + "/c-2@" + (now - 5000L).to_string()
    let custom_prefs = base_codec::json_obj([
      ("badgeKinds", base_codec::json_obj([
        ("on", base_codec::json_bool(true)), ("wait", base_codec::json_bool(true)),
        ("failed", base_codec::json_bool(true)), ("done", base_codec::json_bool(false)),
        ("message", base_codec::json_bool(true)), ("services", base_codec::json_bool(true)),
      ])),
      ("failsGone", base_codec::json_obj([(ws_id, base_codec::json_arr([base_codec::json_str(fail_key)]))])),
    ])
    let marks_filtered = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh", prefs=Some(custom_prefs)) {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => panic(e.message)
    }
    let badge_off_prefs = base_codec::json_obj([
      ("badgeKinds", base_codec::json_obj([
        ("on", base_codec::json_bool(true)), ("wait", base_codec::json_bool(false)),
        ("failed", base_codec::json_bool(false)), ("done", base_codec::json_bool(true)),
        ("message", base_codec::json_bool(true)), ("services", base_codec::json_bool(true)),
      ])),
    ])
    let marks_badge_off = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh", prefs=Some(badge_off_prefs)) {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => panic(e.message)
    }
    let marks_muted = match views::project_workspace_marks(db, "alice@still.fail", viewer_id="u-alice", lang="zh", summary=true, muted=[ws_id]) {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(e) => panic(e.message)
    }
    return base_codec::json_stringify(base_codec::json_obj([
      ("ok", base_codec::json_obj([
        ("chats", chats_v),
        ("chat", chat_v),
        ("marksAll", marks_all),
        ("marksFiltered", marks_filtered),
        ("marksBadgeOff", marks_badge_off),
        ("marksMuted", marks_muted),
      ])),
    ]))
  }
  if op == "notice_chat" {
    // still.fail's notices on a chat's page: folded, a profile's, an account cap's, a runtime not installed under the
    // message waiting for it, a software failure, what a turn offers (\`notice_shown.pion\`)
    let st = "ws-demo/st-tokyo"
    let e = fn(n : Int, kind : String, text : String, extra : String) -> (String, Int, Int, String) {
      (st, 7, n, "{\\"kind\\":\\"message\\",\\"authorKind\\":\\"" + kind + "\\",\\"author\\":\\"x\\",\\"ts\\":\\"t" + n.to_string() + "\\",\\"text\\":" + base_codec::json_stringify(base_codec::json_str(text)) + ",\\"at\\":" + (n * 1000).to_string() + extra + "}")
    }
    let entries = [
      e(1, "person", "go", ",\\"author\\":\\"alice@still.fail\\",\\"waiting\\":true"),
      e(2, "ember", "⚠️ 此 station 尚未安装 Codex", ",\\"runtime\\":\\"codex\\""),
      e(3, "ember", "⚠️ 与模型服务的连接中断，回复即可重试\\n\\n\`\`\`\\nfirst\\n\`\`\`", ""),
      e(4, "ember", "⚠️ 与模型服务的连接中断，回复即可重试", ""),
      e(5, "ember", "⚠️ 账号认证失败：重新登录", ",\\"profile\\":\\"p1\\""),
      e(6, "ember", "⏳ 排队中：账号「a@example.com」已达并发上限（8/8），有空位后自动启动。回复或点重试可插队，也可在账号设置调整上限", ""),
      e(7, "ember", "⚠️ Codex 更新失败：网络错误", ""),
      e(8, "ember", "⚠️ 本轮出错：boom", ""),
    ]
    let db = make_mem_db([], [], [], entries, [], [])
    let meta = match base_codec::json_parse("{\\"agents\\":[{\\"key\\":\\"k\\",\\"pending\\":1,\\"lastTurn\\":{\\"kind\\":\\"input\\",\\"declared\\":null,\\"startedAt\\":8,\\"outcome\\":\\"failed\\",\\"detail\\":\\"other: session_cap\\",\\"endedAt\\":9,\\"about\\":{\\"thread\\":7,\\"seq\\":6,\\"ts\\":\\"t6\\"}}}]}") {
      base_codec::JsonParseResult::Ok(j) => j
      base_codec::JsonParseResult::Err(x) => panic(x)
    }
    let ov = match base_codec::json_parse("{\\"feedback\\":true,\\"profiles\\":[{\\"id\\":\\"p1\\",\\"name\\":\\"Work\\"}],\\"updates\\":[{\\"id\\":\\"codex\\",\\"name\\":\\"Codex\\",\\"updatable\\":true,\\"repairable\\":true,\\"state\\":\\"failed\\",\\"message\\":\\"npm ERR\\"}]}") {
      base_codec::JsonParseResult::Ok(j) => j
      base_codec::JsonParseResult::Err(x) => panic(x)
    }
    let chat_v = match views::project_chat(db, store::MdStore::new(db, st), st, 7, "alice@still.fail", 1795460000000L, lang="zh", chat_meta=Some(meta), notices=Some(views::NoticeContext::new(ov, true, "still.fail"))) {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(x) => panic(x.message)
    }
    return base_codec::json_stringify(base_codec::json_obj([("ok", chat_v)]))
  }
  if op == "agy_pure" {
    // \`agy-file-input.ts\`, \`history.ts\` \`cleanReceivedMessageText\` and \`workspace-settings.ts\`, each vector as \`kind\` says
    let kind = jstr(args, "kind")
    let parse = fn(k : String) -> base_codec::Json {
      match base_codec::json_parse(jstr(args, k)) {
        base_codec::JsonParseResult::Ok(j) => j
        base_codec::JsonParseResult::Err(x) => panic(x)
      }
    }
    let out = if kind == "clean" {
      let texts = parse("texts")
      base_codec::json_str(views::clean_received_message_text(jstr(args, "raw"), fn(path : String) -> Option[String] {
        match base_codec::json_get(texts, path) {
          Some(base_codec::Json::Str(t)) => Some(t)
          _ => None
        }
      }, lang=jstr(args, "lang")))
    } else if kind == "name" {
      base_codec::json_str(views::make_agy_file_input_name(base_codec::hex_decode(jstr(args, "hex")).unwrap_or(Bytes::new(0))))
    } else if kind == "command" {
      base_codec::json_bool(views::is_thread_command(jstr(args, "text")))
    } else if kind == "named" {
      base_codec::json_bool(views::is_agy_file_input_name(jstr(args, "text")))
    } else if kind == "settings" {
      match views::workspace_settings_of(parse("raw")) {
        Ok(s) => base_codec::json_obj([("ok", views::workspace_settings_json(s))])
        Err(e) => base_codec::json_obj([("err", base_codec::json_str(e))])
      }
    } else if kind == "newer" {
      match (views::workspace_settings_of(parse("a")), views::workspace_settings_of(parse("b"))) {
        (Ok(a), Ok(b)) => views::workspace_settings_json(views::newer_workspace_settings(a, b))
        _ => base_codec::json_null()
      }
    } else {
      base_codec::json_null()
    }
    return base_codec::json_stringify(base_codec::json_obj([("ok", out)]))
  }
  if op == "chat_agents" {
    // a chat's agents as its page reads them (\`ChatAgent\`): the row's agents and \`connect\` given whole as \`meta\`,
    // the station's overview as \`overview\` (its profiles, which the speed mark reads)
    let st = "ws-demo/st-tokyo"
    let entries = [(st, 7, 1, "{\\"kind\\":\\"message\\",\\"authorKind\\":\\"person\\",\\"author\\":\\"alice@still.fail\\",\\"ts\\":\\"t1\\",\\"text\\":\\"go\\",\\"at\\":1000}")]
    let db = make_mem_db([], [], [], entries, [], [])
    let parse = fn(k : String) -> base_codec::Json {
      match base_codec::json_parse(jstr(args, k)) {
        base_codec::JsonParseResult::Ok(j) => j
        base_codec::JsonParseResult::Err(x) => panic(x)
      }
    }
    let chat_v = match views::project_chat(db, store::MdStore::new(db, st), st, 7, "alice@still.fail", 1795460000000L, lang=jstr(args, "lang"), chat_meta=Some(parse("meta")), reads=sync::chat_agent_reads(parse("overview"), present::PresentClock::{ now: 1795460000000L, offset_min: 0, lang: jstr(args, "lang"), origin: "" })) {
      sql::SqlResult::Ok(v) => v
      sql::SqlResult::Err(x) => panic(x.message)
    }
    return base_codec::json_stringify(base_codec::json_obj([("ok", chat_v)]))
  }
  base_codec::json_stringify(base_codec::json_obj([("err", base_codec::json_str("unknown op: " + op))]))
}

fn main(world : World) -> Unit {
  while true {
    match io_read_line(world) {
      None => break
      Some(line) => {
        if line.length() == 0 { continue }
        match base_codec::json_parse(line) {
          base_codec::JsonParseResult::Ok(req) => io_println(world, handle(world, req))
          base_codec::JsonParseResult::Err(e) => io_println(world, "{\\"err\\":\\"" + e + "\\"}")
        }
      }
    }
  }
}
`;

  fs.writeFileSync(path.join(tmpDir, "pion.toml"), toml);
  fs.copyFileSync(path.join(ccRoot, "pion.lock"), path.join(tmpDir, "pion.lock"));
  fs.writeFileSync(path.join(tmpDir, "src/main.pion"), mainPion);
  driverBin = path.join(tmpDir, "driver");
  execFileSync(PIONC, ["build", "-o", driverBin, tmpDir], { stdio: "pipe", encoding: "utf8" });
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("TS plain.ts + titles.ts vs compiled Pion plain_text_preview (zh & en, 0 diffs)", () => {
  const vectors = [
    // UTF-8 0xA0 CJK trail-byte safety (你 E4 BD A0, 无 E6 97 A0, 加 E5 8A A0)
    "https://still.fail/你",
    "无加你",
    "看 https://still.fail/无加你 之后",
    "前缀\u00A0后缀",
    "全角\u3000空格",
    // Bold / italic / strikethrough & word boundaries
    "**bold** and *italic* and _under_ and ~~strike~~",
    "foo_bar_baz stays intact",
    "a*b*c stays intact",
    "*单字* 和 _下划线_",
    "__double__ ~~del~~",
    // Backslash escapes
    "a\\*b\\* c\\_d\\_ \\[x\\] \\`tick\\`",
    // Markdown links & images
    "已完成 **Invar 渲染管线** 对齐，请审阅 [方案说明](https://still.fail/spec)",
    "[](https://still.fail/spec)",
    "[](photo.png)",
    "[](report.pdf)",
    "![图](https://a.b/x.png)",
    "![本地图](shot.webp?w=100)",
    "![附件](archive.zip)",
    // Slack tokens & mentions
    "<https://a.b/x|点我> 和 <https://a.b/y>",
    "<#C123ABC|general> <@U999XYZ|alice>",
    "<@U999XYZ> 你好",
    "<!here> <!channel|channel> <!everyone>",
    // Inline code spans preserved verbatim
    "keep `**raw** *code* https://a.b` here",
    "double `` `nested` **raw** `` end",
    "**run `**literal**` now**",
    "[use `foo_bar`](https://example.com)",
    "\uE001 `a` \uE000 `b\uE002` \uF8FF",
    "https://example.com`code` https://example.com\uE000",
    "![`gone`](photo.png) **`kept`**",
    "\uE000".repeat(6400) + "\uF8FF`**overflow**`",
    // Tables, HR, fences, headings, blockquotes, lists, HTML entities
    "| 列一 | 列二 |\n| --- | :---: |\n| 值1 | **值2** |",
    "---\n***\n___\n正文",
    "```pion\nlet x = 1\n```\n结束",
    "> ### 标题\n- [x] 已完成\n1. 第一步\n• 项目",
    "&lt;tag&gt; &amp; ok",
    "普通纯文本",
    "   多   余\t\n  空白  ",
    "https://a.b/1 (括号内 https://a.b/2)",
    "mailto:alice@still.fail 和 [邮件](mailto:alice@still.fail)",
    "~单波浪~ 与 *未闭合",
  ];

  const reqs = [];
  for (const lang of ["zh", "en"]) {
    for (const text of vectors) {
      reqs.push({ op: "plain_text_preview", args: { text, lang } });
    }
  }
  const replies = callDriver(reqs);
  let idx = 0;
  for (const lang of ["zh", "en"]) {
    const words = lang === "en" ? { link: "[link]", image: "[image]", file: "[file]" } : { link: "[链接]", image: "[图片]", file: "[文件]" };
    for (const text of vectors) {
      const expected = formatTs.cleanText(plainText(text, words));
      const actual = replies[idx++].ok;
      assert.equal(actual, expected, `plain_text_preview mismatch [${lang}] for ${JSON.stringify(text)}`);
    }
  }
});

test("TS format.ts + present.ts vs compiled Pion format_day_label, maker_of_model, present_listed_agent (0 diffs)", () => {
  const dayMs = 86_400_000;
  const nowMs = 1795460000000; // 2026-11-24T03:53:20+09:00
  const offsets = [540, 0, -480];
  const deltas = [0, 1, 2, 3, 6, 7, 14, 40];
  const models = [
    "gemini-4-neon",
    "claude-opus-5-5",
    "claude-sonnet-4-5-20250929",
    "gpt-6-astra",
    "deepseek-v4",
    "grok-4",
    "qwen-3-coder",
    "kimi-k2",
    "minimax-m2",
    "glm-4-7",
    "o3-mini",
    "unknown-custom-model",
  ];

  const reqs = [];
  for (const lang of ["zh", "en"]) {
    for (const offset of offsets) {
      for (const d of deltas) {
        reqs.push({ op: "format_day_label", args: { ms: nowMs - d * dayMs, now: nowMs, offset, lang } });
      }
    }
    for (const model of models) {
      reqs.push({ op: "maker_of_model", args: { model, lang } });
      reqs.push({
        op: "present_listed_agent",
        args: { agent: { key: "s-1", runtime: "agy", model, effort: "high" }, lang },
      });
    }
  }

  const replies = callDriver(reqs);
  let idx = 0;
  for (const lang of ["zh", "en"]) {
    holdLanguage(lang, () => {
      for (const offset of offsets) {
        for (const d of deltas) {
          const ms = nowMs - d * dayMs;
          const expected = formatTs.dayLabelIn(ms, nowMs, offset, lang);
          const actual = replies[idx++].ok;
          assert.equal(actual, expected, `dayLabelIn mismatch [${lang} off=${offset} d=${d}]`);
        }
      }
      for (const model of models) {
        const tsMaker = presentTs.maker(model);
        const pionMaker = replies[idx++].ok;
        assert.equal(pionMaker?.id ?? null, tsMaker?.id ?? null, `maker_of_model id mismatch [${lang}] for ${model}`);
        const tsAgent = presentTs.listedAgent({ key: "s-1", runtime: "agy", model, effort: "high" });
        const pionAgent = replies[idx++].ok;
        assert.equal(pionAgent.maker?.id ?? null, tsAgent.maker?.id ?? null, `listedAgent.maker mismatch [${lang}] for ${model}`);
        assert.equal(pionAgent.runtime, tsAgent.runtime);
      }
    });
  }
});

test("Real Pion project_chats / project_chat (MdStore + markdown-v0.2.1) / project_workspace_marks (>200 chats + prefs + outbox) conform to TOPIC_SHAPES & match TS marks.ts", () => {
  const [bundleResp, failKeyResp] = callDriver([
    { op: "project_bundle", args: {} },
    {
      op: "failure_key_of",
      args: {
        station: "ws-demo/st-tokyo",
        row: {
          id: "c-2",
          agents: [{ key: "s-2", lastTurn: { outcome: "failed", endedAt: 1795459995000 } }],
        },
      },
    },
  ]);

  const { chats, chat, marksAll, marksFiltered, marksBadgeOff, marksMuted } = bundleResp.ok;

  // 1. Validate REAL Pion JSON outputs through real `conform(TOPIC_SHAPES.*, payload)`!
  const chatsRes = conform(TOPIC_SHAPES.chats, chats);
  assert.ok("ok" in chatsRes, `Pion ChatsView failed conform: ${chatsRes.error}`);
  const chatRes = conform(TOPIC_SHAPES.chat, chat);
  assert.ok("ok" in chatRes, `Pion ChatView failed conform: ${chatRes.error}`);
  const marksAllRes = conform(TOPIC_SHAPES.workspaceMarks, marksAll);
  assert.ok("ok" in marksAllRes, `Pion WorkspaceMarksView failed conform: ${marksAllRes.error}`);
  const marksFiltRes = conform(TOPIC_SHAPES.workspaceMarks, marksFiltered);
  assert.ok("ok" in marksFiltRes, `Pion filtered WorkspaceMarksView failed conform: ${marksFiltRes.error}`);

  // 2. Verify MdStore cache hit on message #1 vs markdown-v0.2.1 GFM AST (quote + table + strikethrough) on message #2
  assert.deepEqual(chat.messages[0].md, [{ cached: true }], "message #1 must hit MdStore cache without re-parsing");
  const md2Str = JSON.stringify(chat.messages[1].md);
  assert.ok(md2Str.includes('"quote"') && md2Str.includes('"table"') && md2Str.includes('"s"'), `message #2 must parse GFM via markdown-v0.2.1, got: ${md2Str}`);

  // 3. Verify >200 chats (chat #205 pending card NOT dropped!), failed agent #2 + failed outbox #99 + SQL-only unread #1
  const listedItems = chats.days.flatMap((d) => d.items);
  const c1 = listedItems.find((x) => x.id === "c-1");
  const c2 = listedItems.find((x) => x.id === "c-2");
  assert.equal(c1?.unread, true, "c-1 must read unread=true from SQL column even when chat.json omits unread");
  assert.equal(c2?.unread, false, "c-2 must read unread=false from SQL column");
  const wsAll = marksAll.workspaces["ws-demo"];
  assert.equal(wsAll.wait, 1, "chat #205 pending card must be counted (no 200-row cap)");
  assert.equal(wsAll.alert, 3, "failed agent chat #2 + failed outbox #99 + deduped thread #3 must be 3 (no double-count)");
  assert.equal(wsAll.unread, 1, "unread chat #1 must be counted");
  assert.equal(wsAll.badge, badgeOf(null, new Counts(3, 1, 1), 0), "badge must match TS marks.ts badgeOf");
  // Verify non-unsent alert item carries `failure` key (marks.ts:299)
  const c2AlertItem = wsAll.items.find((it) => it.session === "c-2");
  assert.equal(c2AlertItem?.failure, failKeyResp.ok, "non-unsent alert item must carry failure key");
  // Verify cross-workspace `others` & `othersLabel` (marks.ts:359-375) against real TS Counts.labelIn("zh")
  assert.equal(wsAll.others, "done", "ws-demo.others must reflect ws-other's unread chat");
  assert.equal(wsAll.othersLabel, `其他 workspace：${new Counts(0, 0, 1).labelIn("zh")}`);
  const wsOther = marksAll.workspaces["ws-other"];
  assert.equal(wsOther.others, "alert", "ws-other.others must reflect ws-demo's alert");

  // 4. Verify `failure_key_of` matches TS `failureOf` byte-for-byte
  const tsFailKey = failureOf("ws-demo/st-tokyo", {
    id: "c-2",
    agents: [{ key: "s-2", lastTurn: { outcome: "failed", endedAt: 1795459995000 } }],
  });
  assert.equal(failKeyResp.ok, tsFailKey);

  // 5. Verify `prefs` (`badgeKinds.done = false` + `failsGone` suppressing c-2) matches TS `badgeOf`; `items` keeps the
  // unread all the same (what the badge counts is the app icon's number alone).
  const wsFilt = marksFiltered.workspaces["ws-demo"];
  assert.equal(wsFilt.alert, 2, "failsGone must suppress c-2 leaving only failed outbox #99 + #3");
  assert.equal(wsFilt.wait, 1);
  assert.equal(wsFilt.unread, 1);
  assert.equal(wsFilt.items.some((it) => it.kind === "done"), true, "badgeKinds.done=false must not drop done items from items[] (marks.ts computeStationMark)");
  const expectedFilteredBadge = badgeOf({ badgeKinds: { on: true, wait: true, failed: true, done: false, message: true, services: true } }, new Counts(2, 1, 1), 0);
  assert.equal(wsFilt.badge, expectedFilteredBadge, "filtered badge must match TS marks.ts badgeOf");

  // 5b. A plain card's answers ride with it for 待处理's row, as TS `quickOptions` makes them.
  const card205 = wsAll.items.find((it) => it.session === "c-205");
  const quick205 = quickOptions({ type: "options", options: [{ label: "Approve", recommended: true }, { label: "  Later ", detail: "  稍后再看：先等 CI 全绿再合并，避免主干变红😀 并通知值班同学和所有相关的人，这一段很长要截到六十个单位以内😀😀才放进行里 " }, { label: "" }] });
  assert.deepEqual(card205?.options, quick205.labels);
  assert.deepEqual(card205?.options, ["Later", "Approve"]);
  // (an answer that says more of itself: each one's detail beside it, cut as TS cuts it, "" for one that says none)
  assert.deepEqual(card205?.optionDetails, quick205.details);
  assert.ok(card205?.optionDetails[0].length <= 60 && card205?.optionDetails[0].endsWith("…"));
  assert.equal(card205?.optionDetails[1], "");

  // 5c. A workspace turned off on the notifications page says so and adds nothing to the badge; the bell's count is
  // what is failed and what waits (`marks.ts` `marks`, `workspaceMark` `actionCount`).
  const wsMuted = marksMuted.workspaces["ws-demo"];
  assert.equal(wsMuted.muted, true);
  assert.equal(marksMuted.workspaces["ws-other"].muted, undefined);
  assert.equal(wsMuted.actionCount, wsMuted.alert + (wsMuted.wait ?? 0));
  assert.deepEqual(wsMuted.items, []);
  assert.equal(marksMuted.badge, marksAll.badge - marksAll.workspaces["ws-demo"].badge);

  // 6. The badge's kinds are the app icon's number alone: with its cards and failures off, 待处理 still lists every one.
  const wsOff = marksBadgeOff.workspaces["ws-demo"];
  const kindsOf = (items) => items.map((it) => it.kind).sort().join(",");
  assert.equal(kindsOf(wsOff.items), kindsOf(wsAll.items), "badgeKinds.wait/failed=false must not drop cards or failures from items[]");
  assert.equal(wsOff.badge, badgeOf({ badgeKinds: { on: true, wait: false, failed: false, done: true, message: true, services: true } }, new Counts(3, 1, 1), 0));
});

test("Real SQLite 3,000-row EXPLAIN QUERY PLAN: marks_view hits chat_marks partial index (ZERO SCAN chat)", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE chat (
      station TEXT NOT NULL, id TEXT NOT NULL, archived INTEGER NOT NULL, ord REAL NOT NULL,
      thread INTEGER, session TEXT, client_key TEXT,
      last_active INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER,
      unread INTEGER, mine INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
      tone TEXT, asks INTEGER NOT NULL DEFAULT 0, desk INTEGER NOT NULL DEFAULT 0,
      led INTEGER NOT NULL DEFAULT 0,
      json TEXT NOT NULL,
      PRIMARY KEY (station, archived, id)
    );
    CREATE INDEX chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND coalesce(led, 0) = 0 AND (tone IS NOT NULL OR asks = 1);
  `);
  const ins = db.prepare(
    "INSERT INTO chat (station, id, archived, ord, last_active, unread, mine, tone, asks, json) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)"
  );
  db.exec("BEGIN");
  for (let i = 0; i < 3000; i++) {
    const isMarked = i % 250 === 0;
    const tone = isMarked ? "done" : null;
    const asks = i === 1500 ? 1 : 0;
    ins.run("ws/st-1", `c-${i}`, 0, i, 1795460000000 - i * 1000, isMarked ? 1 : 0, tone, asks, "{}");
  }
  db.exec("COMMIT");
  db.exec("ANALYZE");

  const planRows = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT id, last_active, json, unread FROM chat WHERE station = ? AND archived = 0 AND coalesce(led, 0) = 0 AND (tone IS NOT NULL OR asks = 1)"
    )
    .all("ws/st-1");
  const planText = planRows.map((r) => r.detail).join("\n");
  assert.ok(planText.includes("USING INDEX chat_marks"), `Expected USING INDEX chat_marks, got:\n${planText}`);
  assert.ok(!planText.includes("SCAN chat"), `Forbidden full-table SCAN chat in plan:\n${planText}`);
  db.close();
});

test("Real Pion project_chat with still.fail's notices conforms strictly to TOPIC_SHAPES.chat, nothing stripped", () => {
  const [resp] = callDriver([{ op: "notice_chat", args: {} }]);
  // (its agents as its row lists them, which the notices read, said whole as `ChatAgent`: nothing stripped either)
  const chat = resp.ok;
  assert.equal(chat.agents.length, 1, "its row's agent is on its page");
  const res = conform(TOPIC_SHAPES.chat, chat);
  assert.ok("ok" in res, `notices' ChatView failed conform: ${res.error}`);
  assert.deepEqual(res.ok, chat, "conform stripped or changed nothing of the notices");
  const ms = chat.messages;
  const words = ms.map((m) => m.notice?.words ?? null);
  assert.deepEqual(ms[0].blocked, { runtime: "codex", state: "failed", title: "无法安装 Codex", detail: "npm ERR", action: "重试" }, "the runtime not installed said under the message waiting for it");
  assert.equal(words.includes("此 station 尚未安装 Codex"), false, "and gone as a notice of its own");
  const folded = ms.find((m) => m.notice?.count !== undefined);
  assert.equal(folded.notice.count, 2);
  assert.equal(folded.notice.lastSeq, 4);
  const cap = ms.find((m) => m.notice?.short !== undefined);
  assert.equal(cap.notice.againSession, "k", "the account cap's notice offers 重试 (#9842)");
  assert.equal(ms.find((m) => m.notice?.profileAction !== undefined).notice.words, "「Work」认证失败");
  assert.equal(ms.find((m) => m.notice?.software !== undefined).notice.software.kind, "repair");
  assert.equal(ms.at(-1).reportable, true);
});

test("A chat's agents (`build_chat_agent` → `chat_agent_shown`) match TS `views.ts` `agent(…, forChat)` of its row's agents and the station's overview, and conform to ChatAgent whole, nothing stripped", () => {
  const creator = { id: "alice@still.fail", name: "Alice", email: "alice@still.fail", via: "cloud", shown: { name: "Alice", display: "你", mine: true }, extra: 1 };
  const agents = [
    // a Codex agent at rest, its turn done, kept to one account that runs fast
    { key: "s-codex", runtime: "codex", model: "gpt-6.1-sol", effort: "high", process: "warm", pending: 0, speed: "fast", profile: "p1", profilePinned: true, profiles: ["p1"], creator, createdAt: 1795450000000, lastActiveAt: 1795459000000, title: "Ship it", workspace: "/srv/w", context: 200000, lastTurn: { id: "t1", kind: "input", ending: "all_done", need: " shipped ", startedAt: 1, endedAt: 2, outcome: "done" }, time: { createdAt: { at: 1795450000000, ago: "1 小时前", full: "12-01 10:00", until: "", past: true } }, unknownField: "dropped" },
    // a Claude agent at work: its turn not ended, its context actions not offered while it runs
    { key: "s-claude", runtime: "claude", model: "claude-opus-5-5", process: "running", pending: 1, runtimeSessionId: "r1", contextActions: ["compact", "clear"], lastTurn: { kind: "input", startedAt: 1795459990000, endedAt: null, outcome: null } },
    // an Antigravity agent keeping watch: its turn ended waiting on CI
    { key: "s-agy", runtime: "agy", model: "gemini-4-neon", process: "cold", pending: 0, watch: { names: ["CI"], since: 1, at: 2 }, lastTurn: { kind: "input", ending: "waiting", waitFor: "CI", waitSeconds: 600, startedAt: 5, endedAt: 100, outcome: "done" } },
    // an Antigravity agent whose turn said it waits but has not ended: its context can be cleared (the station stops it first), not compacted
    { key: "s-agy-open", runtime: "agy", model: "gemini-4-neon", process: "running", running: true, pending: 0, runtimeSessionId: "r3", contextActions: ["clear"], lastTurn: { kind: "input", declared: "waiting", waitSeconds: 600, startedAt: 5, endedAt: null, outcome: null } },
    // the same, its turn's end not said at all
    { key: "s-agy-open2", runtime: "agy", process: "running", running: true, pending: 0, runtimeSessionId: "r4", contextActions: ["clear"], lastTurn: { kind: "input", declared: "waiting", startedAt: 5 } },
    // the same waiting without a watch: its wait said
    { key: "s-wait", runtime: "claude", process: "cold", pending: 0, lastTurn: { kind: "input", ending: "waiting", waitFor: "CI", waitSeconds: 60, startedAt: 5, endedAt: 100, outcome: "done" } },
    // a DeepSeek agent whose turn failed on a model's own limit
    { key: "s-dsh", runtime: "dsh", model: "deepseek-v4.1-flash", process: "cold", pending: 0, lastTurn: { kind: "input", startedAt: 1, endedAt: 3, outcome: "failed", detail: "rate_limit: You've reached your Fable limit." } },
    // one that could not start, titled by its first words
    { key: "s-start", runtime: "claude", process: "cold", pending: 2, startFailed: true, title: "", firstText: "<@U12AB> hello   world\nnext" },
    // one that needs a person, between turns with a context
    { key: "s-block", runtime: "grok", process: "cold", pending: 0, runtimeSessionId: "r2", contextActions: ["compact"], lastTurn: { kind: "input", ending: "need_help", need: "approve the deploy", startedAt: 1, endedAt: 2, outcome: "done", about: { thread: 7, seq: 1, ts: "t1" } } },
    // a Codex agent on an Ultrafast model with no account kept: no mark known
    { key: "s-ultra", runtime: "codex", model: "gpt-6-astra", process: "cold", pending: 0, speed: "ultrafast" },
  ];
  const meta = { agents, connect: "slack-1" };
  const overview = {
    connects: [{ id: "slack-1", name: "Acme bot", kind: "slack", connection: { state: "connected" } }],
    disk: { freeBytes: 2 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 },
    profiles: [
      { id: "p1", name: "Lin's Pro", runtime: "codex", runtimes: ["codex"], fast: false, model: "gpt-6.1-sol", models: ["gpt-6.1-sol"], access: { kind: "subscription" }, check: { state: "ok", plan: "pro" }, quota: { state: "ok", checkedAt: 1795459000000, windows: [{ label: "5 小时", usedPercent: 91, resetsAt: 1795463600000 }] } },
      { id: "p2", runtime: "claude", access: { kind: "subscription" } },
    ],
  };
  const NOW = 1795460000000;
  for (const lang of ["zh", "en"]) {
    const [resp] = callDriver([{ op: "chat_agents", args: { meta: JSON.stringify(meta), overview: JSON.stringify(overview), lang } }]);
    const chat = resp.ok;
    const res = conform(TOPIC_SHAPES.chat, chat);
    assert.ok("ok" in res, `ChatView with agents failed conform: ${res.error}`);
    assert.deepEqual(res.ok, chat, `conform stripped or changed nothing of the chat's agents (${lang})`);
    setCurrent(lang);
    const want = agents.map((raw) => {
      // (`views.ts` `agent(station, key, true)` of `#rowAgent`: the row's agent with the row's connect, no overview read)
      const session = presentTs.session({ ...structuredClone(raw), connect: meta.connect }, NOW);
      const lastTurn = raw.lastTurn;
      const since = lastTurn && typeof lastTurn === "object" && (lastTurn.endedAt === undefined || lastTurn.endedAt === null) ? (lastTurn.startedAt ?? null) : null;
      // (`#chatOverviewFor`: the overview with the agent's profile alone)
      const own = overview.profiles.find((p) => p.id === session.profile);
      const part = { ...overview, profiles: own === undefined ? [] : [own] };
      const profile = presentTs.profile(findTs(part.profiles, session.profile));
      let account = runnableOnTs(part, session, NOW).find((p) => p.current === true) ?? null;
      if (account === null && profile !== null && typeof profile === "object") {
        account = { id: profile.id, name: presentTs.profileName(profile), current: true, kind: profile.access?.kind, runtime: profile.runtime || null, quota: quotaForTs(profile.quota ?? null, session.model ?? profile.model ?? null) };
        if (typeof profile.providerMark === "string") account.mark = profile.providerMark;
        if (typeof profile.planText === "string" && profile.planText !== "") account.planText = profile.planText;
      }
      const fastText = sessionSpeedMarkText(session, account, (id) => overview.profiles.find((p) => p.id === id));
      const timed = presentTs.times({ connect: presentTs.connect(findTs(part.connects, session.connect)), profile, account, attention: attentionTs(part, session, NOW) }, { now: NOW, offsetMin: 0 });
      const agent = {
        status: presentTs.shownStatus(session),
        badge: presentTs.markOf(session),
        session,
        ...(fastText !== null ? { fastText } : {}),
        ...timed,
        since,
        wait: presentTs.watching(session) ? null : presentTs.waiting(session),
        jobs: [],
      };
      const shaped = conform("ChatAgent", agent);
      assert.ok("ok" in shaped, `TS ChatAgent failed conform: ${shaped.error}`);
      return shaped.ok;
    });
    setCurrent("zh");
    assert.deepEqual(chat.agents, want, `Pion's chat agents are TS's, field for field (${lang})`);
    const open = chat.agents.find((a) => a.session.key === "s-agy-open").session;
    assert.deepEqual([open.canCompact, open.canClear], [false, true], "a turn that said it waits and goes on can be cleared");
    const open2 = chat.agents.find((a) => a.session.key === "s-agy-open2").session;
    assert.equal(open2.canClear, true, "a turn with no end said is open too");
    const busy = chat.agents.find((a) => a.session.key === "s-claude").session;
    assert.deepEqual([busy.canCompact, busy.canClear], [false, false], "a turn at work cannot");
  }
});

test("TS agy-file-input.ts, history.ts cleanReceivedMessageText and workspace-settings.ts vs compiled Pion (0 diffs)", () => {
  const agy = "/srv/w/.stillfail/uploads/pasted-text-a9f10000-0000-4000-8000-000000000000.txt";
  const texts = { [agy]: "the words\nin two lines" };
  const cleans = [
    "plain words",
    `Attached files:\n- ${agy} (pasted-text-a9f10000-0000-4000-8000-000000000000.txt, 22 bytes)`,
    `The user pasted text into the composer; its full contents are in these text attachments. Read them as part of the user's message:\n- ${agy}\n\nAttached files:\n- ${agy} (pasted-text-a9f10000-0000-4000-8000-000000000000.txt, 22 bytes)`,
    `hi\n\nThe user pasted text into the composer; its full contents are in these text attachments. Read them as part of the user's message:\n- /x/pasted-text-1.txt\n\nAttached files:\n- /x/pasted-text-1.txt (pasted-text-1.txt, 5 bytes)\n- C:\\w\\a b.png (a b.png, 12 bytes)`,
    `Attached files:\n- /srv/w/.stillfail/uploads/pasted-text-a9f10000-1111-4000-8000-000000000000.txt (pasted-text-a9f10000-1111-4000-8000-000000000000.txt, 3 bytes)\n- relative/dir/file.txt`,
    `[Quote] From Ann:\n> first line that is quoted\n> second\nTheir comment on it: agreed  \n\nmine`,
    `before\n\n[Quote] From Bob:\n> ${"长".repeat(120)}\n\n\n\nafter`,
    `[Quote] From Cy:\n>\n> \nTheir comment on it:\nrest`,
    `a\n\n\n\nb   `,
    `Attached files:\n- /\n- //\\`,
  ];
  const names = ["00".repeat(16), "ff".repeat(16), "0123456789abcdef0123456789abcdef", "deadbeef"];
  const commands = ["-stop", " -STOP ", "<@U1> -compact", "<@U1><@U2>   -clear", "<@> -stop", "<@U-1> -stop", "-stopnow", "please -stop", "<@U1 -stop", "-Clear\n"];
  const named = ["pasted-text-a9f10000-0000-4000-8000-000000000000.txt", "pasted-text-a9f10000-0000-5000-8000-000000000000.txt", "pasted-text-a9f10001-0000-4000-8000-000000000000.txt", "pasted-text-a9f10000-0000-4000-c000-000000000000.txt", "x/pasted-text-a9f10000-0000-4000-8000-000000000000.txt"];
  const settings = [
    { agyFileInput: true, rev: 1, at: 0 },
    { agyFileInput: false, rev: 9007199254740991, at: 5 },
    { agyFileInput: true, rev: 0, at: 0 },
    { agyFileInput: true, rev: 1.5, at: 0 },
    { agyFileInput: true, rev: 1, at: -1 },
    { agyFileInput: "true", rev: 1, at: 0 },
    { agyFileInput: true, rev: 9007199254740992, at: 0 },
    [],
    null,
  ];
  const pairs = [
    [{ agyFileInput: true, rev: 2, at: 1 }, { agyFileInput: false, rev: 1, at: 9 }],
    [{ agyFileInput: true, rev: 2, at: 1 }, { agyFileInput: false, rev: 2, at: 9 }],
    [{ agyFileInput: true, rev: 2, at: 9 }, { agyFileInput: false, rev: 2, at: 9 }],
    [{ agyFileInput: false, rev: 2, at: 9 }, { agyFileInput: true, rev: 2, at: 9 }],
  ];
  const reqs = [];
  for (const lang of ["zh", "en"]) for (const raw of cleans) reqs.push({ op: "agy_pure", args: { kind: "clean", raw, texts: JSON.stringify(texts), lang } });
  for (const hex of names) reqs.push({ op: "agy_pure", args: { kind: "name", hex } });
  for (const text of commands) reqs.push({ op: "agy_pure", args: { kind: "command", text } });
  for (const text of named) reqs.push({ op: "agy_pure", args: { kind: "named", text } });
  for (const raw of settings) reqs.push({ op: "agy_pure", args: { kind: "settings", raw: JSON.stringify(raw) } });
  for (const [a, b] of pairs) reqs.push({ op: "agy_pure", args: { kind: "newer", a: JSON.stringify(a), b: JSON.stringify(b) } });
  const replies = callDriver(reqs);
  let i = 0;
  for (const lang of ["zh", "en"]) {
    setCurrent(lang);
    for (const raw of cleans) assert.equal(replies[i++].ok, cleanReceivedMessageText(raw, (p) => texts[p]), `cleanReceivedMessageText [${lang}] ${JSON.stringify(raw)}`);
  }
  setCurrent("zh");
  for (const hex of names) {
    const bytes = new Uint8Array(16);
    bytes.set(Buffer.from(hex, "hex").subarray(0, 16));
    const want = makeAgyFileInputName(bytes);
    assert.equal(replies[i++].ok, want, `makeAgyFileInputName ${hex}`);
    assert.ok(AGY_FILE_INPUT_NAME.test(want), "a name of its own kind");
  }
  for (const text of commands) assert.equal(replies[i++].ok, isThreadCommand(text), `isThreadCommand ${JSON.stringify(text)}`);
  for (const text of named) assert.equal(replies[i++].ok, AGY_FILE_INPUT_NAME.test(text), `AGY_FILE_INPUT_NAME ${text}`);
  for (const raw of settings) {
    let want;
    try {
      want = { ok: workspaceSettingsOf(raw) };
    } catch (e) {
      want = { err: e.message };
    }
    assert.deepEqual(replies[i++].ok, want, `workspaceSettingsOf ${JSON.stringify(raw)}`);
  }
  for (const [a, b] of pairs) assert.deepEqual(replies[i++].ok, newerWorkspaceSettings(a, b), `newerWorkspaceSettings ${JSON.stringify([a, b])}`);
});

test("TS markdown.ts parse() vs compiled Pion parse_md_ast (16 structural vectors, 0 diffs)", () => {
  // (both trees as they are, each run of words `[start, end]` where it is the text's own; formulas' drawings aside)
  const strip = (node) => {
    if (Array.isArray(node)) return node.map(strip);
    if (node === null || typeof node !== "object") return node;
    return Object.fromEntries(Object.entries(node).filter(([k]) => k !== "drawing").map(([k, v]) => [k, strip(v)]));
  };

  const mdVectors = [
    "Hello **bold** and *italic* and ~~strike~~ text.",
    "# Heading 1\n\n### Heading 3",
    "Check `src/app.ts:42` and `/Users/alice/work/a/b/c/d/file.pion` and `plain_var`.",
    "```pion\nlet x = 1\n```\n\n```\nplain block\n```",
    "> Quoted paragraph\n>\n> Second quote",
    "- apple\n- banana\n- cherry",
    "1. first\n2. second",
    "5. fifth\n6. sixth",
    "- [x] completed task\n- [ ] pending task",
    "| Name | Score | Align |\n| :--- | :---: | ---: |\n| Alice | 100 | right |\n| Bob | 95 | left |",
    "![logo](https://still.fail/logo.png) and ![](https://still.fail/blank.png)",
    "[docs](https://still.fail/docs \"Docs\") and [https://still.fail/bare](https://still.fail/bare)",
    "Visit https://still.fail/guide and （https://still.fail/zh）继续",
    "Above\n\n---\n\nBelow",
    // what each link is to (`refLinks.ts` `linkTo`): a web service's never a chat's (#9845)
    "打开 [监控面板](https://app.still.fail/o/ws1/st1/c-1?service=job_1) 或 https://app.still.fail/o/ws1/st1/c-1?service=job_1，见 [对话](https://app.still.fail/o/ws1/st1/c-1)",
    "[s](https://app.still.fail/w/ws1/s/st1/screen/browser%3Atab1) [t](/w/ws1/s/st1/terminal/term-1) [adb](/w/ws1/s/st1/adb) https://github.com/a/b/pull/12 https://github.com/a/b/actions/runs/3",
  ];

  const reqs = mdVectors.map((text) => ({ op: "parse_md_ast", args: { text } }));
  const replies = callDriver(reqs);
  for (let i = 0; i < mdVectors.length; i++) {
    const src = mdVectors[i];
    const tsExpected = strip(JSON.parse(JSON.stringify(parseMdTs(src))));
    const pionActual = strip(replies[i].ok);
    assert.deepEqual(pionActual, tsExpected, `parse_md_ast mismatch on vector #${i}: ${JSON.stringify(src)}`);
  }
});

test("Cached regex plain_text_preview throughput: 1,000 calls complete without per-call regex recompilation", () => {
  const sample = "已完成 **Invar 渲染管线** 对齐，请审阅 [方案说明](https://still.fail/spec) 和 <@U123|alice> `src/a.pion`";
  const reqs = Array.from({ length: 1000 }, () => ({ op: "plain_text_preview", args: { text: sample, lang: "zh" } }));
  const t0 = performance.now();
  const replies = callDriver(reqs);
  const elapsedMs = performance.now() - t0;
  assert.equal(replies.length, 1000);
  assert.equal(replies[0].ok, "已完成 Invar 渲染管线 对齐，请审阅 方案说明 和 @alice src/a.pion");
  assert.ok(elapsedMs < 1500, `Expected 1000 cached-regex calls well under 1500ms, took ${elapsedMs.toFixed(1)}ms`);
});

test("W24-v5 real Station chat-shared (mine:false, unread:false, mineOf+said) + store::open_account_db + chat.read + event:dismiss on real node:sqlite", async () => {
  const db = new DatabaseSync(":memory:");
  const now = 1795460000000;
  const wsJson = JSON.stringify({ id: "ws-live", name: "Live WS", stations: [{ id: "st-1", name: "Tokyo Studio" }] });

  // Authentic Station `chat-shared` payloads (station/mb/src/readops/shared.mbt:508-526):
  // literal `"mine": false, "unread": false`, ZERO `tone`/`asks` fields, real `mineOf` + `said`!
  const evUnread = JSON.stringify({
    workspace: "ws-live",
    id: "c-unread",
    session: "c-unread",
    thread: 11,
    title: "Unread Done Chat",
    mine: false,
    unread: false,
    mineOf: [{ email: "alice@still.fail" }],
    said: { n: 10, other: 10, author: "agent-1", authorKind: "agent" },
    lastActiveAt: now - 1000,
    agents: [{ key: "s-1", runtime: "agy", model: "gemini-4-neon" }],
    creator: { id: "u-alice", email: "alice@still.fail" },
  });
  const evFailed = JSON.stringify({
    workspace: "ws-live",
    id: "c-failed",
    session: "c-failed",
    thread: 12,
    title: "Failed Agent Chat",
    mine: false,
    unread: false,
    mineOf: [{ email: "alice@still.fail" }],
    lastActiveAt: now - 2000,
    agents: [{ key: "s-2", runtime: "claude", model: "claude-opus-5-5", state: "failed", lastTurn: { outcome: "failed", endedAt: now - 2500 } }],
    creator: { id: "u-alice", email: "alice@still.fail" },
  });
  const evCard = JSON.stringify({
    workspace: "ws-live",
    id: "c-card",
    session: "c-card",
    thread: 13,
    title: "Pending Card Chat",
    mine: false,
    unread: false,
    mineOf: [{ email: "alice@still.fail" }],
    said: { n: 7, other: 7, author: "agent-3", authorKind: "agent" },
    lastActiveAt: now - 3000,
    agents: [],
    card: { seq: 5, card: { type: "options", assignee: "alice@still.fail", options: [{ label: "OK" }] } },
    creator: { id: "u-alice", email: "alice@still.fail" },
  });
  const evNeed = JSON.stringify({
    workspace: "ws-live",
    id: "c-need",
    session: "c-need",
    thread: 14,
    title: "Need Help Chat",
    mine: false,
    unread: false,
    mineOf: [{ email: "alice@still.fail" }],
    said: { n: 10, other: 10, author: "agent-4", authorKind: "agent" },
    lastActiveAt: now - 4000,
    agents: [{ key: "s-4", runtime: "agy", model: "gemini-4-neon", lastTurn: { ending: "need_help" } }],
    need: { seq: 9, message: { text: "Need API key" } },
    creator: { id: "u-alice", email: "alice@still.fail" },
  });
  const evDismiss = JSON.stringify({ workspace: "ws-live", thread: 13, n: 5 });

  const child = spawn(driverBin, [], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const result = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.stderr.on("data", (d) => reject(new Error(`driver stderr: ${d.toString()}`)));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.sql_rpc) {
          const { op, args } = msg.sql_rpc;
          try {
            if (op === "sql.open") {
              child.stdin.write(JSON.stringify({ ok: { id: 1 } }) + "\n");
            } else if (op === "sql.close") {
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "sql.exec") {
              db.exec(args.sql);
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "sql.run") {
              const r = db.prepare(args.sql).run(...(args.params ?? []));
              child.stdin.write(JSON.stringify({ ok: { changes: Number(r.changes ?? 0) } }) + "\n");
            } else if (op === "sql.all") {
              const stmt = db.prepare(args.sql);
              stmt.setReturnArrays(true);
              const rows = stmt.all(...(args.params ?? []));
              child.stdin.write(JSON.stringify({ ok: rows }) + "\n");
            } else {
              child.stdin.write(JSON.stringify({ err: `unknown sql op: ${op}` }) + "\n");
            }
          } catch (err) {
            child.stdin.write(JSON.stringify({ err: String(err?.message ?? err) }) + "\n");
          }
        } else {
          child.stdin.end();
          resolve(msg);
        }
      }
    });
    child.stdin.write(
      JSON.stringify({ op: "e2e_sse_marks_read", args: { wsJson, evUnread, evFailed, evCard, evNeed, evDismiss } }) + "\n"
    );
  });

  assert.ok(result.ok, `e2e_sse_marks_read failed: ${result.err}`);
  const { marksBefore, marksAfterRead, marksAfterDismiss } = result.ok;

  // 1. Before chat.read: authentic shared rows (`mine:false, unread:false`) derived via `mineOf` + `said` + `thread.read=5`:
  //    c-unread -> unread=1 (tone='done'), c-failed -> alert=1 (tone='alert'), c-card & c-need -> wait=2 (asks=1, c-need blocked NOT done).
  const wsBefore = marksBefore.workspaces["ws-live"];
  assert.equal(wsBefore.unread, 1, "c-unread must derive mine=1, unread=1, tone='done' (c-need blocked must NOT count as done)");
  assert.equal(wsBefore.alert, 1, "c-failed must derive tone='alert'");
  assert.equal(wsBefore.wait, 2, "c-card + c-need must both derive asks=1 and count as wait=2");
  assert.equal(wsBefore.badge, 4, "total badge before chat.read must be 4");

  // 2. After chat.read on thread 11 & thread 14: unread drops to 0, c-unread.tone cleared to NULL, c-need keeps asks=1 & wait=2!
  const wsAfterRead = marksAfterRead.workspaces["ws-live"];
  assert.equal(wsAfterRead.unread, 0, "unread must drop to 0 after chat.read");
  assert.equal(wsAfterRead.alert, 1);
  assert.equal(wsAfterRead.wait, 2, "chat.read on thread 14 must NOT drop wait=2");
  assert.equal(wsAfterRead.badge, 3);

  // 3. After SSE `event: dismiss` {thread:13, n:5}: real `shared_mark(k='13:5', v='1')` persisted, c-card.asks=0, wait drops 2 -> 1!
  const smRow = db.prepare("SELECT k, v FROM shared_mark WHERE station = 'ws-live/st-1' AND kind = 'dismissed' AND k = '13:5'").get();
  assert.equal(smRow?.v, "1", "real shared_mark(k='13:5', v='1') must be written by event: dismiss");

  const rowUnread = db.prepare("SELECT unread, tone, asks FROM chat WHERE id = 'c-unread'").get();
  const rowFailed = db.prepare("SELECT unread, tone, asks FROM chat WHERE id = 'c-failed'").get();
  const rowCard = db.prepare("SELECT unread, tone, asks FROM chat WHERE id = 'c-card'").get();
  const rowNeed = db.prepare("SELECT unread, tone, asks FROM chat WHERE id = 'c-need'").get();
  assert.equal(rowUnread.unread, 0);
  assert.equal(rowUnread.tone, null, "chat.read must clear tone='done' back to NULL");
  assert.equal(rowFailed.tone, "alert");
  assert.equal(rowCard.asks, 0, "event: dismiss must recompute c-card.asks -> 0");
  assert.equal(rowCard.tone, "done", "unread chat with dismissed card must preserve tone='done' (marks.ts rowTone)");
  assert.equal(rowNeed.asks, 1, "c-need.asks must remain 1");

  const wsAfterDismiss = marksAfterDismiss.workspaces["ws-live"];
  assert.equal(wsAfterDismiss.unread, 1, "dismissed unread thread 13 must now count as unread=1");
  assert.equal(wsAfterDismiss.alert, 1);
  assert.equal(wsAfterDismiss.wait, 1, "wait must drop from 2 to 1 after event: dismiss");
  assert.equal(wsAfterDismiss.badge, 3, "badge must be 3 (1 alert + 1 wait + 1 unread) after dismissing unread card");
  db.close();
});

for (const readMode of ["PUT alone", "SSE before PUT", "authoritative GET"]) test(
  `Real SQLite read reconciliation (${readMode})`,
  async () => {
  const readEventFirst = readMode === "SSE before PUT";
  const summaryFirst = readMode === "authoritative GET";
  const db = new DatabaseSync(":memory:");
  const now = 1795460000000;
  let afterReadEvent;
  let afterSummary;
  const wsId = "01M3HNG540559HJG7H4RCWW0TF";
  const stAddr = `${wsId}/st-1`;
  const wsJson = JSON.stringify({
    id: wsId,
    name: "R5 Workspace",
    role: "owner",
    members: [{ id: "u-alice", email: "alice@example.com", role: "owner" }],
    stations: [{ id: "st-1", name: "Station 1", online: true }],
  });
  const chat7 = JSON.stringify({
    workspace: wsId,
    id: "c-partial",
    session: "c-partial",
    thread: 7,
    title: "Partial Read Chat",
    tags: ["ops"],
    mine: true,
    unread: true,
    mineOf: [{ email: "alice@example.com" }],
    said: { n: 10, other: 10, author: "agent-1", authorKind: "agent" },
    last: { seq: 10, ts: "10.0", text: "msg-10", author: "agent-1", authorKind: "agent" },
    lastActiveAt: now - 1000,
    agents: [{ key: "s-1", runtime: "agy", model: "gemini-4-neon" }],
    creator: { id: "u-alice", email: "alice@example.com" },
  });
  const chat9 = JSON.stringify({
    workspace: wsId,
    id: "c-fault",
    session: "c-fault",
    thread: 9,
    title: "SELECT Fault Chat",
    tags: ["ops"],
    mine: true,
    unread: true,
    mineOf: [{ email: "alice@example.com" }],
    said: { n: 10, other: 10, author: "agent-9", authorKind: "agent" },
    last: { seq: 10, ts: "10.0", text: "msg-10", author: "agent-9", authorKind: "agent" },
    lastActiveAt: now - 2000,
    agents: [{ key: "s-9", runtime: "agy", model: "gemini-4-neon" }],
    creator: { id: "u-alice", email: "alice@example.com" },
  });

  let armOneShotSelectFail = false;
  let injectedSelectFailures = 0;
  let snapInitial7 = null;
  let snapAfterPartial7 = null;
  let snapAfterLatePut8 = null;
  let snapAfterSelectFail9 = null;

  const child = spawn(driverBin, [], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const result = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.stderr.on("data", (d) => reject(new Error(`driver stderr: ${d.toString()}`)));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.sql_rpc) {
          const { op, args } = msg.sql_rpc;
          try {
            if (op === "seed_legacy_and_check_initial_7") {
              // Pin c-partial to TS-written `made = 5` (no `$.unread` in json) to test exact `made = 5` preservation!
              db.prepare("UPDATE chat SET made = 5 WHERE station = ? AND id = 'c-partial'").run(stAddr);
              const legacyJson = JSON.stringify({
                id: "c-legacy",
                session: "c-legacy",
                thread: 7,
                title: "Legacy JSON Unread Chat",
                tags: ["ops"],
                mine: true,
                unread: true,
                last: { seq: 10, ts: "10.0", text: "msg-10", author: "agent-1", authorKind: "agent" },
                lastActiveAt: now - 1500,
                agents: [{ key: "s-leg", runtime: "agy", model: "gemini-4-neon" }],
                creator: { id: "u-alice", email: "alice@example.com" },
              });
              db.prepare(
                "INSERT INTO chat (station, id, archived, ord, thread, session, last_active, unread, mine, running, tone, asks, desk, hidden, led, watched, waiting, json, made) VALUES (?, 'c-legacy', 0, 2.0, 7, 'c-legacy', ?, 1, 1, 0, 'done', 0, 0, 0, 0, 0, 0, ?, 5)"
              ).run(stAddr, now - 1500, legacyJson);
              snapInitial7 = {
                chat7: db.prepare(`SELECT unread, tone, made, json_type(json, '$.unread') AS jsonUnreadType FROM chat WHERE station = '${stAddr}' AND id = 'c-partial'`).get(),
                legacy7: db.prepare(`SELECT unread, tone, made, json_type(json, '$.unread') AS jsonUnreadType FROM chat WHERE station = '${stAddr}' AND id = 'c-legacy'`).get(),
              };
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "checkpoint_after_partial_7") {
              snapAfterPartial7 = {
                th7: db.prepare(`SELECT last, read, unread FROM thread WHERE station = '${stAddr}' AND id = 7`).get(),
                chat7: db.prepare(`SELECT unread, tone, made, json_type(json, '$.unread') AS jsonUnreadType FROM chat WHERE station = '${stAddr}' AND id = 'c-partial'`).get(),
                legacy7: db.prepare(`SELECT unread, tone, made, json_type(json, '$.unread') AS jsonUnreadType FROM chat WHERE station = '${stAddr}' AND id = 'c-legacy'`).get(),
                tag7: db.prepare(`SELECT unread FROM chat_tag WHERE station = '${stAddr}' AND id = 'c-partial' AND tag = 'ops'`).get(),
                legacyTag7: db.prepare(`SELECT unread FROM chat_tag WHERE station = '${stAddr}' AND id = 'c-legacy' AND tag = 'ops'`).get(),
                sm7: db.prepare(`SELECT v FROM shared_mark WHERE station = '${stAddr}' AND kind = 'read' AND k = '7'`).get(),
              };
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "checkpoint_after_sse_read") {
              afterReadEvent = db.prepare(
                "SELECT id, unread, tone, made FROM chat WHERE station = ? AND id IN ('c-partial', 'c-legacy') ORDER BY id"
              ).all(stAddr);
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "checkpoint_after_summary") {
              const rows = (stmt) => db.prepare(stmt).all(stAddr).map((row) => Object.values(row));
              afterSummary = {
                thread: rows("SELECT read, unread FROM thread WHERE station = ? AND id = 7"),
                members: rows("SELECT session FROM thread_member WHERE station = ? AND thread = 7"),
                mark: rows("SELECT v FROM shared_mark WHERE station = ? AND kind = 'read' AND k = '7'"),
                chat: rows("SELECT id, unread, tone FROM chat WHERE station = ? AND thread = 7 ORDER BY id"),
                tags: rows("SELECT id, unread FROM chat_tag WHERE station = ? AND tag = 'ops' AND id IN ('c-legacy', 'c-partial') ORDER BY id"),
              };
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "checkpoint_after_late_put_8") {
              snapAfterLatePut8 = {
                th8: db.prepare(`SELECT last, read, unread FROM thread WHERE station = '${stAddr}' AND id = 8`).get(),
                sm8: db.prepare(`SELECT v FROM shared_mark WHERE station = '${stAddr}' AND kind = 'read' AND k = '8'`).get(),
              };
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "arm_1shot_thread_select_fail") {
              armOneShotSelectFail = true;
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "checkpoint_after_select_fail_9") {
              snapAfterSelectFail9 = {
                th9: db.prepare(`SELECT last, read, unread FROM thread WHERE station = '${stAddr}' AND id = 9`).get(),
                chat9: db.prepare(`SELECT unread, tone FROM chat WHERE station = '${stAddr}' AND id = 'c-fault'`).get(),
                sm9: db.prepare(`SELECT v FROM shared_mark WHERE station = '${stAddr}' AND kind = 'read' AND k = '9'`).get(),
              };
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "sql.open") {
              child.stdin.write(JSON.stringify({ ok: { id: 1 } }) + "\n");
            } else if (op === "sql.close") {
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "sql.exec") {
              db.exec(args.sql);
              child.stdin.write(JSON.stringify({ ok: null }) + "\n");
            } else if (op === "sql.run") {
              const r = db.prepare(args.sql).run(...(args.params ?? []));
              child.stdin.write(JSON.stringify({ ok: { changes: Number(r.changes ?? 0) } }) + "\n");
            } else if (op === "sql.all") {
              if (armOneShotSelectFail && typeof args.sql === "string" && args.sql.includes("FROM thread WHERE station = ? AND id = ?")) {
                armOneShotSelectFail = false;
                injectedSelectFailures += 1;
                child.stdin.write(JSON.stringify({ err: "SQLITE_BUSY: injected 1-shot SELECT failure" }) + "\n");
              } else {
                const stmt = db.prepare(args.sql);
                stmt.setReturnArrays(true);
                const rows = stmt.all(...(args.params ?? []));
                child.stdin.write(JSON.stringify({ ok: rows }) + "\n");
              }
            } else {
              child.stdin.write(JSON.stringify({ err: `unknown sql op: ${op}` }) + "\n");
            }
          } catch (err) {
            child.stdin.write(JSON.stringify({ err: String(err?.message ?? err) }) + "\n");
          }
        } else {
          child.stdin.end();
          resolve(msg);
        }
      }
    });
    child.stdin.write(
      JSON.stringify({
        op: "e2e_r5_read_reconcile",
        args: {
          readEventFirst: readEventFirst ? "yes" : "no",
          summary7: summaryFirst
            ? JSON.stringify({ id: 7, last: 10, read: 10, unread: 0, sortAt: 10, createdAt: 1, surface: "chat", sessions: [{ session: "c-partial" }] })
            : "",
          wsJson,
          chat7,
          chat9,
          overviewJson: JSON.stringify({ id: "st-1", name: "st-1", online: true }),
          marksJson: JSON.stringify({ reads: { "7": 2, "8": 2, "9": 2 }, pins: {}, kept: [], hidden: [], muted: [], dismissed: [], selves: [] }),
          threadsJson: JSON.stringify([
            { id: 7, last: 10, read: 2, unread: 1, sortAt: 10, createdAt: 1, surface: "chat" },
            { id: 8, last: 10, read: 2, unread: 8, sortAt: 9, createdAt: 1, surface: "chat" },
            { id: 9, last: 10, read: 2, unread: 8, sortAt: 8, createdAt: 1, surface: "chat" },
          ]),
          meJson: JSON.stringify({ sub: "u-alice", email: "alice@example.com", name: "Alice", workspaces: [{ id: wsId, name: "WS", role: "owner", created_at: 1000, stations: 1, members: 1 }] }),
          subUnreadCmd: JSON.stringify({ id: 10, subscribe: { topic: "chats", scope: wsId, unread: true } }),
          subTagCmd: JSON.stringify({ id: 11, subscribe: { topic: "chats", scope: wsId, unread: true, tag: "ops" } }),
          read7_5: JSON.stringify({ id: 20, call: "chat.read", params: { station: stAddr, thread: 7, seq: 5 } }),
          read7_10: JSON.stringify({ id: 21, call: "chat.read", params: { station: stAddr, thread: 7, seq: 10 } }),
          read8_5: JSON.stringify({ id: 30, call: "chat.read", params: { station: stAddr, thread: 8, seq: 5 } }),
          read8_8: JSON.stringify({ id: 31, call: "chat.read", params: { station: stAddr, thread: 8, seq: 8 } }),
          put8Reply: JSON.stringify({ n: 5 }),
          put9Reply: JSON.stringify({ n: 10 }),
          read9_10_1: JSON.stringify({ id: 40, call: "chat.read", params: { station: stAddr, thread: 9, seq: 10 } }),
          read9_10_2: JSON.stringify({ id: 41, call: "chat.read", params: { station: stAddr, thread: 9, seq: 10 } }),
        },
      }) + "\n"
    );
  });

  assert.ok(result.ok, `e2e_r5_read_reconcile failed: ${result.err}`);
  const out = result.ok;

  // 1. R5 P1-1 + R6 P2-1 + R6 P2-3 on real SQLite (`chat_unread` + `chat_tag_unread` indexes + `chat_tag_set` & `chat_made_set` triggers):
  assert.equal(snapInitial7.chat7.made, 5, "TS-formatted row c-partial starts with made === 5");
  assert.equal(snapInitial7.chat7.jsonUnreadType, null, "TS-formatted row c-partial starts with no $.unread in json");
  assert.equal(snapInitial7.legacy7.made, 5, "legacy row c-legacy starts with made === 5");
  assert.equal(snapInitial7.legacy7.jsonUnreadType, "true", "legacy row c-legacy starts with $.unread === true in json");
  assert.ok(out.subUnread0.includes('"c-partial"') && out.subUnread0.includes('"c-legacy"'), "initial chats(unread:true) contains c-partial and c-legacy");
  assert.ok(out.subTag0.includes('"c-partial"') && out.subTag0.includes('"c-legacy"'), "initial chats(unread:true, tag:'ops') contains c-partial and c-legacy");
  assert.equal(snapAfterPartial7.th7.read, 5, "partial read(5) updates thread.read to 5");
  assert.equal(snapAfterPartial7.th7.unread, 1, "R6 P2-1: partial read(5) on last=10, unread=1 preserves thread.unread === 1 (never inflated to 5!)");
  assert.equal(snapAfterPartial7.chat7.unread, 1, "partial read(5) keeps boolean chat.unread === 1");
  assert.equal(snapAfterPartial7.chat7.tone, "done", "partial read(5) keeps tone === 'done'");
  assert.equal(snapAfterPartial7.chat7.made, 5, "partial read(5) keeps c-partial made === 5");
  assert.equal(snapAfterPartial7.tag7.unread, 1, "partial read(5) keeps chat_tag.unread === 1");
  assert.equal(snapAfterPartial7.legacyTag7.unread, 1, "partial read(5) keeps legacy chat_tag.unread === 1");
  assert.equal(snapAfterPartial7.sm7?.v, "5", "partial read(5) writes shared_mark = '5'");
  assert.ok(out.subUnreadAfter5.includes('"c-partial"'), "chats(unread:true) STILL hits c-partial after partial read(5)");
  assert.ok(out.subTagAfter5.includes('"c-partial"'), "chats(unread:true, tag:'ops') STILL hits c-partial after partial read(5)");

  const th7Final = db.prepare(`SELECT read, unread FROM thread WHERE station = '${stAddr}' AND id = 7`).get();
  const chat7Final = db.prepare(`SELECT unread, tone, made, json_type(json, '$.unread') AS jsonUnreadType FROM chat WHERE station = '${stAddr}' AND id = 'c-partial'`).get();
  const legacy7Final = db.prepare(`SELECT unread, tone, made, json_type(json, '$.unread') AS jsonUnreadType FROM chat WHERE station = '${stAddr}' AND id = 'c-legacy'`).get();
  const tag7Final = db.prepare(`SELECT unread FROM chat_tag WHERE station = '${stAddr}' AND id = 'c-partial' AND tag = 'ops'`).get();
  const legacyTag7Final = db.prepare(`SELECT unread FROM chat_tag WHERE station = '${stAddr}' AND id = 'c-legacy' AND tag = 'ops'`).get();
  if (readEventFirst) {
    assert.deepEqual(afterReadEvent.map((row) => ({ ...row })), [
      { id: "c-legacy", unread: 0, tone: null, made: -5 },
      { id: "c-partial", unread: 0, tone: null, made: 5 },
    ]);
  }
  if (summaryFirst) {
    assert.deepEqual(afterSummary.thread, [[10, 0]], "GET settles the thread before the full PUT");
    assert.deepEqual(afterSummary.members, [["c-partial"]], "GET stores thread membership with the summary");
    assert.deepEqual(afterSummary.mark, [["10"]], "GET advances the confirmed read mark");
    assert.deepEqual(afterSummary.chat, [["c-legacy", 0, null], ["c-partial", 0, null]], "GET clears unread chat rows before the full PUT");
    assert.deepEqual(afterSummary.tags, [["c-legacy", 0], ["c-partial", 0]], "GET clears unread chat_tag rows before the full PUT");
  }
  assert.equal(th7Final.read, 10);
  assert.equal(th7Final.unread, 0);
  assert.equal(chat7Final.unread, 0, "full read(10) clears chat.unread to 0");
  assert.equal(chat7Final.tone, null, "full read(10) clears tone='done' to NULL");
  assert.equal(chat7Final.jsonUnreadType, null, "c-partial json still has no $.unread");
  assert.equal(chat7Final.made, summaryFirst ? -5 : 5, "authoritative reconciliation keeps the normal row in the derived format");
  assert.equal(tag7Final.unread, 0, "chat_tag_set trigger clears chat_tag.unread to 0 on full read(10)");
  assert.equal(legacy7Final.unread, 0, "full read(10) clears legacy row unread to 0");
  assert.equal(legacy7Final.tone, null, "full read(10) clears legacy row tone='done' to NULL");
  assert.equal(legacy7Final.jsonUnreadType, null, "R6 P2-3: full read(10) strips $.unread from legacy row json");
  assert.equal(legacy7Final.made, -5, "R6 P2-3: legacy row flips made 5 -> -5 (never null)");
  assert.equal(legacyTag7Final.unread, 0, "chat_tag_set trigger clears legacy chat_tag.unread to 0");
  assert.ok(!out.subUnreadAfter10.includes('"c-partial"') && !out.subUnreadAfter10.includes('"c-legacy"'), "chats(unread:true) removes both rows after full read(10)");
  assert.ok(!out.subTagAfter10.includes('"c-partial"') && !out.subTagAfter10.includes('"c-legacy"'), "chats(unread:true, tag:'ops') removes both rows after full read(10)");

  // 2. R5 P1-2 + R6 P1-1 on real SQLite: newer summary (`thread.read = 8`) ahead of late `PUT(5)` NEVER regresses `thread`,
  //    AND NEVER promotes unconfirmed disk `thread.read = 8` into `shared_mark` / `confirmed_reads` (`5`), so subsequent `chat.read(8)` sends `PUT(8)`!
  assert.equal(snapAfterLatePut8.th8.read, 8, "late PUT(5) must NOT regress thread.read from 8");
  assert.equal(snapAfterLatePut8.th8.unread, 2, "late PUT(5) must NOT regress thread.unread from 2");
  assert.equal(snapAfterLatePut8.sm8?.v, "5", "R6 P1-1: unconfirmed disk thread.read=8 NOT promoted into shared_mark ('5')");
  assert.equal(out.conf8AfterLatePut, 5, "R6 P1-1: effective_read_position after late PUT(5) is 5 (NOT 8)");
  assert.equal(out.put8Count, 2, "R6 P1-1: subsequent explicit chat.read(8) was NOT short-circuited and dispatched PUT(8)");
  const sm8Final = db.prepare(`SELECT v FROM shared_mark WHERE station = '${stAddr}' AND kind = 'read' AND k = '8'`).get();
  assert.equal(sm8Final?.v, "8", "explicit chat.read(8) persisted shared_mark = '8'");
  assert.equal(out.conf8AfterExplicit8, 8, "explicit chat.read(8) advanced effective_read_position to 8");

  // 3. R5 P2-1 on real SQLite: 1-shot SELECT failure rolls back Burst tx cleanly without clearing unread or advancing confirmed_reads!
  assert.equal(injectedSelectFailures, 1, "exactly 1 SELECT fault injected");
  assert.equal(snapAfterSelectFail9.th9.read, 2, "thread 9 read stayed 2 on SELECT failure");
  assert.equal(snapAfterSelectFail9.th9.unread, 8, "thread 9 unread stayed 8 on SELECT failure");
  assert.equal(snapAfterSelectFail9.chat9.unread, 1, "c-fault chat.unread stayed 1 on SELECT failure");
  assert.equal(snapAfterSelectFail9.sm9?.v, "2", "shared_mark for thread 9 stayed at '2' (NOT '10') on SELECT failure");
  assert.equal(out.conf9AfterFail, 2, "confirmed/effective read stayed 2 on SELECT failure");
  assert.ok(out.frames.some((f) => f.includes('"id":40') && f.includes('"sql_error"')), "call 40 surfaced sql_error");

  const th9Final = db.prepare(`SELECT read, unread FROM thread WHERE station = '${stAddr}' AND id = 9`).get();
  const chat9Final = db.prepare(`SELECT unread, tone FROM chat WHERE station = '${stAddr}' AND id = 'c-fault'`).get();
  const sm9Final = db.prepare(`SELECT v FROM shared_mark WHERE station = '${stAddr}' AND kind = 'read' AND k = '9'`).get();
  assert.equal(th9Final.read, 10, "retry persisted thread 9 read = 10");
  assert.equal(th9Final.unread, 0);
  assert.equal(chat9Final.unread, 0, "retry cleared c-fault chat.unread = 0");
  assert.equal(sm9Final?.v, "10", "retry persisted shared_mark = '10'");
  assert.equal(out.conf9AfterRetry, 10);
  assert.ok(out.frames.some((f) => f.includes('"id":41') && f.includes('"read":10')), "retry call 41 succeeded with read:10");
  db.close();
});
