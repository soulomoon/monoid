// Where a chat's files may be beside a plain data directory, each kept by the other station all the same, read where it
// really is: both stations' data directories named through links (a person's data directory on another disk); a chat
// whose room is outside the data directory; a chat whose uploads directory is a link to another disk. Beside
// fault-replica-retire.test.ts, on its harness.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setupRetireHarness, skip, fresh, given, readJson, pair, chat, attach, http, sha, rows } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// The newest head of `origin`'s copy kept under `data` naming every file of `hashes`, each of them there.
const keptWith = (data: string, origin: string, hashes: string[]) => {
  const kept = join(data, "replicas", "w1", origin);
  if (!existsSync(kept)) return null;
  for (const gen of readdirSync(kept)) {
    const h = readJson(join(kept, gen, "head.json"));
    if (h !== null && hashes.every((x) => x in (h.files ?? {}) && existsSync(join(kept, "files", x)))) return h;
  }
  return null;
};

test("a station's chat and its file kept by the other where both stations' data directories are named through links", { skip, timeout: 120_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-named-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0 };
  const { a, b, stations, store } = await pair(["alpha", "beta"], [config, config], [{}, {}], [true, true]);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const one = await chat(alpha.door, store(a.data), "cc", "a chat on a station named through a link", both);
  const bytes = Buffer.from("a file of a station named through a link\n");
  const hash = await attach(alpha.door, one.thread, "named.txt", bytes, "its file");
  const head = await given("alpha's copy kept on beta, with the chat and its file", () => {
    const h = keptWith(b.data, a.id, [hash]);
    return h !== null && h.chats === 1 ? h : null;
  }, both, 60_000);
  assert.equal(head.origin, a.id);
  assert.deepEqual(readFileSync(join(b.data, "replicas", "w1", a.id, "files", hash)), bytes);
  await Promise.all([alpha.stop(), beta.stop()]);
});

test("a chat's files kept by the other station where its room is outside the data directory, and where its uploads are a link to another disk", { skip, timeout: 120_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-rooms-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0 };
  const { a, b, stations, store } = await pair(["alpha", "beta"], [config, config]);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const storeA = store(a.data);
  // (a chat whose room is a directory of the person's, outside the data directory)
  const outside = await chat(alpha.door, storeA, "cc", "a chat whose room is elsewhere", both);
  const room = join(fresh("room"), "project");
  mkdirSync(room, { recursive: true });
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(room, outside.key);
  } finally {
    db.close();
  }
  // (a chat whose uploads directory is a link to another disk)
  const mounted = await chat(alpha.door, storeA, "cc", "a chat whose uploads are on another disk", both);
  const ws = storeA.getSession(mounted.key)!.workspace;
  const disk = join(fresh("disk"), "uploads");
  mkdirSync(disk, { recursive: true });
  if (existsSync(join(ws, "uploads"))) renameSync(join(ws, "uploads"), join(ws, "uploads-before"));
  symlinkSync(disk, join(ws, "uploads"));
  const one = Buffer.from("a file of a chat whose room is elsewhere\n");
  const two = Buffer.from("a file in uploads on another disk\n");
  const oneHash = await attach(alpha.door, outside.thread, "elsewhere.txt", one, "its file");
  const twoHash = await attach(alpha.door, mounted.thread, "mounted.txt", two, "its file");
  assert.equal(readdirSync(disk).length, 1, "the file is on the other disk");
  // (the file named again by where it really is, on the other disk: kept as the chat names it, its own name shown)
  const real = join(disk, readdirSync(disk)[0]);
  const again = await http(alpha.door, `/admin-api/threads/${mounted.thread}/messages`, { body: { text: "it again", attachments: [{ path: real, name: "mounted.txt" }] } });
  assert.ok(again.status < 300, again.text);
  const said = rows<{ attachments: string }>(a.data, "SELECT attachments FROM entries WHERE thread = ? AND kind = 'message' AND text = 'it again'", mounted.thread);
  const named = said.flatMap((r) => JSON.parse(r.attachments));
  assert.deepEqual(named.map((x: any) => [x.name, x.path]), [["mounted.txt", join(ws, "uploads", readdirSync(disk)[0])]]);
  assert.equal(sha(readFileSync(real)), twoHash);
  const head = await given("alpha's copy kept on beta with both files", () => keptWith(b.data, a.id, [oneHash, twoHash]), both, 60_000);
  const kept = join(b.data, "replicas", "w1", a.id, "files");
  assert.equal(head.origin, a.id);
  assert.deepEqual(readFileSync(join(kept, oneHash)), one);
  assert.deepEqual(readFileSync(join(kept, twoHash)), two);
  await Promise.all([alpha.stop(), beta.stop()]);
});
