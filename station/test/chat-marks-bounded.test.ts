// What the sidebar's marks of a viewer's chats (chatMarks) and the archive whole (chats archived) run as a station
// grows: every chat taken through a card waiting, one closed, a system card, options, a need, an archive review and a
// verdict, the viewer's dismissals, keeps, pins and reads beside, at a size and at three times it. The reader
// (stillfail-pion readops_views chatmarks.pion) runs the same statements whatever the size (each read by the chats'
// ids, never once a chat), reads them by their indexes, answers as its reference does, and reads a page of the archive
// by the archived alone (no table read whole).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import type { Readers } from "../src/read/pool.ts";
import { newMessage } from "../src/store/rows.ts";
import { readersOf } from "./reference.ts";
import { SCALE_WS, T0, makeScaleStore } from "./scale-fixture.ts";

const binary = pionBinary();
const viewer = { email: "pat@example.com", home: true, workspace: SCALE_WS, slack: [], workspaces: [SCALE_WS], roles: { [SCALE_WS]: "owner" } };
const dirs: string[] = [];
const kept = { now: wall.now, after: wall.after, every: wall.every };
after(() => {
  Object.assign(wall, kept);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/// A station of `chats` chats, half archived, each through one of the branches the marks read.
function station(chats: number): string {
  const dir = mkdtempSync(join(tmpdir(), "chat-marks-bounded-"));
  dirs.push(dir);
  mkdirSync(join(dir, "archive"), { recursive: true });
  const { store } = makeScaleStore(join(dir, "stillfail.db"), { chats, archived: 0.5, entries: 6, turns: 3 });
  const db = store.db;
  const tid = (k: string) => Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ?").get(k) as { thread: number }).thread);
  const maxN = (t: number) => Number((db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t) as { n: number }).n);
  let ts = 0;
  const say = (t: number, kind: "person" | "agent", author: string, text: string, extra: Record<string, unknown> = {}) => {
    store.insertMessage({ ...newMessage(t, `1900000000.${String(++ts).padStart(6, "0")}`, kind, author, text), at: T0 - 50_000 + ts, ...extra } as ReturnType<typeof newMessage>);
    return maxN(t);
  };
  const turn = (k: string, declared: string, about: [number, number, string] | null = null) =>
    db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,need,about_thread,about_n,about_ts) VALUES (?,?,'input',?,?,'completed',?,'a decision',?,?,?)")
      .run(`marks-${k}-${++ts}`, k, T0 - 60_000, T0 - 1000 + ts, declared, about?.[0] ?? null, about?.[1] ?? null, about?.[2] ?? null);
  const card = (assignee: string) => ({ type: "options", options: [{ label: "Yes" }, { label: "No" }], assignee });
  const vault = { type: "text", vault: { request: "r1", name: "KEY", mode: "env", hosts: [] } };
  for (let i = 0; i < chats; i++) {
    const k = `k-${i}`;
    const t = tid(k);
    switch (i % 8) {
      case 0: { const n = say(t, "agent", k, "pick one", { card: card("pat@example.com") }); if (i % 16 === 0) store.dismiss("pat@example.com", t, n); break; }
      case 1: say(t, "agent", k, "for pat", { card: card("pat@example.com") }); say(t, "agent", k, "for lin", { card: card("lin@example.com") }); break;
      case 2: say(t, "agent", k, "card", { card: card("pat@example.com") }); say(t, "person", "pat@example.com", "done"); turn(k, "need_help"); say(t, "agent", k, "may I go on?"); break;
      case 3: say(t, "agent", k, "may I use the key?", { card: vault }); break;
      case 4: { const n = say(t, "agent", k, "card", { card: card("lin@example.com") }); db.prepare("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, ?, ?)").run(t, n, k, T0 - 5000); turn(k, "need_decision"); break; }
      case 5: say(t, "agent", k, "a or b", { options: ["a", "b"] }); break;
      case 6: { say(t, "person", "lin@example.com", "please decide"); const n = say(t, "agent", k, "which way?"); turn(k, "need_decision", [t, n, `1900000000.${String(ts).padStart(6, "0")}`]); break; }
      default: turn(k, "block"); break;
    }
    const last = maxN(t);
    if (i % 3 === 0) store.suggestArchive(k, t, last);
    if (i % 3 === 1) store.setArchiveVerdict(k, t, last, { archive: true, reason: "idle" });
    if (i % 6 === 2) store.setArchiveVerdict(k, t, last - 1, { archive: false, reason: "stale" });
    if (i % 4 === 0) store.keepChat("pat@example.com", t);
    if (i % 5 === 0) store.setPin("pat@example.com", k, true);
    if (i % 2 === 0) store.setRead("pat@example.com", t, 2);
    if (i % 10 === 0 && i + 1 < chats) store.joinThread(t, `k-${i + 1}`, "cl");
    if (i % 11 === 5) store.dismiss("pat@example.com", t, 1);
  }
  store.close();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ automaticDecisions: { completion: { enabled: true } } }));
  return dir;
}

type Taken = { entries: { fp: string; text: string; calls: number; steps: number; fullscan: number }[] };

async function measured(r: Readers, op: string, args: Record<string, unknown>) {
  await r.meterAll({ take: true });
  const answer = JSON.parse(await r.read(op, args, "en"));
  const taken = (await r.meterAll({ take: true })) as Taken[];
  const calls = new Map<string, number>();
  let fullscan = 0;
  for (const t of taken) for (const e of t.entries) {
    calls.set(e.text, (calls.get(e.text) ?? 0) + e.calls);
    fullscan += e.fullscan;
  }
  return { answer, calls, fullscan };
}

const ASKS: [string, Record<string, unknown>][] = [
  ["chatMarks", { viewer }],
  ["chatMarks", { viewer, own: true }],
  ["chats", { viewer, archived: true, page: "" }],
];

test("chatMarks and a page of the archive run the same statements at three times the station, and answer as their reference", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  wall.now = () => T0;
  wall.after = () => () => {};
  wall.every = () => () => {};
  const runs: { calls: Map<string, number>; fullscan: number; chats: number }[][] = [];
  for (const chats of [24, 72]) {
    const data = station(chats);
    const program = readersOf(data, binary);
    const reference = readersOf(data, null);
    try {
      // (what the reads need built, built first)
      for (const [op, args] of ASKS) await program.read(op, args, "en").catch(() => "");
      const sized = [];
      for (const [op, args] of ASKS) {
        const m = await measured(program, op, args);
        assert.deepEqual(m.answer, JSON.parse(await reference.read(op, args, "en")), `${op} ${JSON.stringify(args)} at ${chats}`);
        sized.push({ calls: m.calls, fullscan: m.fullscan, chats });
      }
      // (every branch taken: cards, needs, suggestions and verdicts shown)
      const marks = JSON.parse(await program.read("chatMarks", { viewer }, "en"));
      for (const part of ["card", "need", "verdicts"]) assert.ok(Object.keys(marks[part]).length > 0, `${part} empty at ${chats}`);
      assert.ok(marks.suggested.length > 0 && marks.kept.length > 0 && marks.dismissed.length > 0, `marks at ${chats}`);
      runs.push(sized);
    } finally {
      program.close();
      reference.close();
    }
  }
  for (let i = 0; i < ASKS.length; i++) {
    const [small, big] = [runs[0]![i]!, runs[1]![i]!];
    const label = `${ASKS[i]![0]} ${JSON.stringify(ASKS[i]![1])}`;
    // (a statement run once a chat more at three times: an N+1; one run once where the smaller station's data took no
    // such branch, as a page with two pins where the smaller had one, is none)
    const grew = [...big.calls].filter(([text, n]) => n > Math.max(1, small.calls.get(text) ?? 0)).map(([text, n]) => `${small.calls.get(text) ?? 0} → ${n}: ${text}`);
    assert.deepEqual(grew, [], `${label}: statements run more at three times`);
    // (the archive a page at a time reads by the indexes of those archived; chatMarks' list of sessions is a scan the
    // scale gate's FULLSCAN names)
    if (ASKS[i]![0] === "chats") assert.equal(big.fullscan, 0, `${label}: a table read whole`);
  }
});

/// A statement of chatmarks.pion's, by its name there.
function statement(name: string): string {
  const source = readFileSync(new URL("../../pion/station/packages/readops_views/src/chatmarks.pion", import.meta.url), "utf8");
  const m = source.match(new RegExp(`pub let ${name} : String = ("(?:[^"\\\\]|\\\\.)*")`));
  assert.ok(m, `no ${name} in chatmarks.pion`);
  return JSON.parse(m[1]!) as string;
}

test("the marks' statements read by the chats' ids, through indexes", () => {
  const data = station(8);
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    for (const [name, args] of [
      ["MARKS_THREADS_SQL", ["[1,2,3]"]],
      ["DISMISSED_KEPT_SQL", ["pat@example.com", "[1,2,3]"]],
      ["CARDS_AT_ONCE_SQL", ["[1,2,3]"]],
      ["REVIEWED_SQL", ["[1,2,3]"]],
    ] as const) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${statement(name)}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("\n");
      // (only the ids given, json_each's, are read through; every table by an index)
      for (const line of plan.split("\n")) assert.doesNotMatch(line, /^(?!.*\bVIRTUAL TABLE INDEX\b)SCAN (?!j\b)/, `${name}:\n${plan}`);
      assert.match(plan, /SEARCH/, `${name}:\n${plan}`);
    }
  } finally {
    db.close();
  }
});
