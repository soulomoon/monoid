// A need whose asking message carries a card closed since (a login or a secret's request that ended) still says where
// it asks (chatMarks `need`): the agent's latest message, by the reader (stillfail-pion readops_chats `stranded_ask`) as
// by its reference. Before, it said none and the chat waited on a person with nothing anywhere to answer or let go.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import type { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

const binary = pionBinary();

test("a need whose card closed asks with the agent's latest message", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "stranded-need-"));
  writeFileSync(join(data, "config.json"), "{}");
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const now = wall.now();
  let ts = 0;
  const say = (t: number, kind: "person" | "agent", author: string, text: string, extra: Record<string, unknown> = {}) => {
    store.insertMessage({ ...newMessage(t, String(++ts), kind, author, text), at: now - 100_000 + ts * 10, ...extra } as ReturnType<typeof newMessage>);
    return Number(db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
  };
  const chat = (key: string) => {
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1000, ws: "w", createdBy: "p@x" } as Parameters<Store["insertSession"]>[0]);
    const id = store.openThread("ember", "CHAT", key, key, null).id;
    store.joinThread(id, key, "ember");
    db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,need) VALUES (?,?,'input',?,?,'completed','need_help','a key')")
      .run(`t-${key}`, key, now - 200_000, now);
    return id;
  };
  const vault = { type: "text", vault: { request: "r1", name: "KEY", mode: "env", hosts: [] } };
  // A secret's request that ended: its card closed, its agent's turn still needing.
  const closed = chat("closed");
  say(closed, "person", "p@x", "deploy it");
  const asked = say(closed, "agent", "closed", "may I use the key?", { card: vault });
  db.prepare("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, 'closed', ?)").run(closed, asked, now - 5000);
  // The same, its card still waiting: the card is the ask, no need beside it.
  const waiting = chat("waiting");
  say(waiting, "person", "p@x", "deploy it");
  say(waiting, "agent", "waiting", "may I use the key?", { card: vault });
  // Its card closed, and the person answered since: nothing asks.
  const answered = chat("answered");
  say(answered, "person", "p@x", "deploy it");
  const gone = say(answered, "agent", "answered", "may I use the key?", { card: vault });
  db.prepare("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, 'answered', ?)").run(answered, gone, now - 5000);
  say(answered, "person", "p@x", "never mind");
  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  const marks = (r: Readers) => r.read("chatMarks", { viewer: { email: "p@x", workspace: "w", home: true }, scope: null }, "en").then((t) => JSON.parse(t));
  try {
    const read = await marks(program);
    assert.deepEqual(read, await marks(worker));
    assert.equal(read.need[closed]?.seq, asked, "the closed card's message is where it asks");
    assert.equal(read.need[waiting], undefined);
    assert.ok(read.card[waiting] !== undefined, "the waiting card is the ask");
    assert.equal(read.need[answered], undefined);
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
