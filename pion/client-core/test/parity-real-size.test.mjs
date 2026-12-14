// Replay the real-size workspace and safe-mode corpora against the Pion core.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Pion, buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { SECURE_CAUSES, SECURE_FIELDS, SECURE_FIELDS_OF, SECURE_NAMES, Replay, checkRevisionInput, compared, heldAfter, loadRealSize, replayed, seedOf } from "./real-size-replay.mjs";
import { loadSecure, replayedSecure } from "./real-size-secure-replay.mjs";

let dir;
let pion;
let parityBin;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-real-size-"));
  pion = buildPion(dir);
  parityBin = process.env.PION_PARITY_BIN || path.join(dir, "parity_cli");
});

after(() => {
  pion?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("the real-size workspace's every page, change and kept page is what the TypeScript core sends of the same input", async () => {
  // (scripts/real-size-corpus.mjs makes it of the TypeScript core's real-size rig: 96 ways the app asks, 50 causes)
  const corpus = loadRealSize();
  assert.equal(Object.values(corpus.runs).reduce((n, run) => n + run.asked.length, 0), 96);
  assert.equal(corpus.causes.length, 50);
  const revisions = corpus.causes.filter((c) => c.cause === "attachmentRevision");
  assert.deepEqual(revisions.map((c) => c.run), ["first-page"]);
  checkRevisionInput(seedOf("first-page", dir), revisions[0].told);
  assert.ok(corpus.causes.some((c) => c.cause === "off" && c.after.profileModels?.messages > 0));
  // (the fields of pages held to the secure corpus, and nothing else of them)
  assert.deepEqual(corpus.secureFields, SECURE_FIELDS_OF);
  const faults = await replayed(pion, corpus, undefined, null, { makePion: () => new Pion(parityBin) });
  assert.deepEqual(faults.map(({ at, diff }) => `${at}: ${diff.slice(0, 3).map(([path, [want, got]]) => `${path} ${JSON.stringify(want)} → ${JSON.stringify(got)}`).join("; ")}`), []);
});

test("a fresh search reads no messages until the turns after its first frame", async () => {
  const run = loadRealSize().runs["first-page"];
  // The run itself already asks for this page. Open just its seed so there is no earlier answer to reuse.
  const client = new Pion(parityBin);
  const replay = new Replay(client, seedOf("first-page", dir), nodeSql);
  try {
    await replay.step(run.steps.find(({ op }) => op === "budget.open"));
    const { id, subscribe } = run.asked.find(({ name }) => name === "search");
    client.log = [];
    const reads = () => client.log.filter(({ sql }) => /\b(?:FROM|JOIN)\s+said\b/i.test(sql));
    const first = await replay.wire({ id, subscribe, keyed: true });
    assert.deepEqual(reads(), []);
    assert.deepEqual(first.value.messages, []);
    assert.equal(first.value.wait.reading, true);
    const frames = (await replay.drained()).filter((frame) => frame.id === id);
    const settled = await heldAfter(client, first.value, frames);
    assert.ok(reads().length > 1);
    assert.ok(settled.messages.length > 0);
  } finally {
    replay.close();
    client.close();
  }
});

test("a page's fields held to the secure corpus are taken out of what the replay compares, and nothing else of it", () => {
  const corpus = { apart: {}, secureFields: { chat: ["messages[].card.vaultAsk.answer", "messages[].card.vaultAsk.lasts"] } };
  const value = { title: "t", messages: [{ id: 1, card: { vaultAsk: { answer: "noKey", lasts: "chat", name: "k" } } }, { id: 2, card: null }, { id: 3 }] };
  assert.deepEqual(compared(corpus, "chat", value), { title: "t", messages: [{ id: 1, card: { vaultAsk: { name: "k" } } }, { id: 2, card: null }, { id: 3 }] });
  assert.deepEqual(compared(corpus, "chat compact", value), value);
  assert.equal(value.messages[0].card.vaultAsk.answer, "noKey");
});

test("the real-size safe-mode pages, a lock and a vault signed as a device signs them, are what the TypeScript core sends of the same input", async () => {
  // (scripts/real-size-secure.mjs makes it of the TypeScript core on its test host: the pages the main corpus holds
  // apart, and the causes that change them; every request the Pion core makes one the TypeScript core made)
  const corpus = loadSecure();
  assert.deepEqual(loadRealSize().secure, SECURE_NAMES);
  // (and a chat whose agents' cards ask for its vault's items: the fields of the main corpus's `chat` pages it holds,
  // `SECURE_FIELDS`, compared there alone)
  assert.deepEqual(corpus.runs.secure.asked.map(({ name }) => name), [...SECURE_NAMES, "chat"]);
  assert.deepEqual(Object.keys(corpus.covers), SECURE_FIELDS);
  assert.ok(Object.values(corpus.covers).every((name) => name === "chat"));
  assert.deepEqual(corpus.causes.map(({ cause }) => cause), SECURE_CAUSES);
  const faults = await replayedSecure(pion, corpus);
  assert.deepEqual(faults.map(({ at, diff }) => `${at}: ${diff.slice(0, 3).map(([path, [want, got]]) => `${path} ${JSON.stringify(want)} → ${JSON.stringify(got)}`).join("; ")}`), []);
});
