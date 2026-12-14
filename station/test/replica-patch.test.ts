// Heads sent as patches (replica/patch.ts, RFD "backup traffic proportional to change"): the SFP1 format both engines
// read (replica-patch-golden.json, read by the Pion station's tests too), the keeper applying one under its lock, and a
// levelling that sends a pass's head as a few hundred bytes, stops at a place that is not where it thought, and puts
// whole to a keeper from before patches.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bytesOf, withBytes } from "../src/mesh/bus.ts";
import { oneBytes } from "../src/mesh/files.ts";
import { type Head, VERSION } from "../src/replica/format.ts";
import { HeadMoved } from "../src/replica/head-moved.ts";
import { HEAD_PATCH_MOST, applyPatch, makePatch } from "../src/replica/patch.ts";
import { PeerPlace, serve } from "../src/replica/peers.ts";
import { FolderPlace, type Known, type Own, level } from "../src/replica/places.ts";
import { HOME, dataDir } from "./replica-fakes.ts";

const sid = (ch: string) => ch.repeat(64);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const golden = JSON.parse(readFileSync(join(import.meta.dirname, "replica-patch-golden.json"), "utf8"));

test("SFP1 golden vectors: valid patches give their bytes, malformed ones are refused", () => {
  for (const v of golden.valid) {
    const target = Buffer.from(v.target, "hex");
    assert.ok(applyPatch(Buffer.from(v.base, "hex"), Buffer.from(v.patch, "hex"), target.length).equals(target), v.note);
  }
  for (const v of golden.invalid) {
    assert.throws(() => applyPatch(Buffer.from(v.base, "hex"), Buffer.from(v.patch, "hex"), v.size), /head patch does not apply/, v.note);
  }
  assert.throws(() => applyPatch(Buffer.alloc(0), Buffer.from("SFP1"), HEAD_PATCH_MOST + 1), /head patch does not apply/);
});

test("makePatch round-trips random edits and stays small for small changes", () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let round = 0; round < 40; round++) {
    const base = randomBytes(rnd(20_000));
    let target = Buffer.from(base);
    for (let e = rnd(6); e > 0; e--) {
      const at = rnd(target.length + 1);
      const cut = rnd(Math.min(200, target.length - at + 1));
      target = Buffer.concat([target.subarray(0, at), randomBytes(rnd(100)), target.subarray(at + cut)]);
    }
    const patch = makePatch(base, target);
    assert.ok(applyPatch(base, patch, target.length).equals(target));
    if (base.length > 10_000) assert.ok(patch.length < base.length / 4, `patch ${patch.length} of ${base.length}`);
  }
});

const gen = "1-00000001";
const origin = sid("a");
const keeper = sid("b");

function headOf(n: number, extra: Partial<Head> = {}): Head {
  const files: Record<string, number> = {};
  for (let i = 0; i < 800 + n; i++) files[sha(Buffer.from(`file ${i}`))] = 1000 + i;
  return {
    v: VERSION, origin, workspace: HOME, gen, name: "laptop", dataDir: "/tmp/a", made: 1000 + n, to: n,
    batches: [`${String(1).padStart(10, "0")}-${String(n).padStart(10, "0")}-aaaaaaaa.ndjson.zst`],
    files, chats: 1, messages: n, bytes: 100, runs: [{ run: "11111111", from: 1 }], ...extra,
  };
}

/// A keeper (`serve` over a FolderPlace) asked in process, every request's head kind and body size noted.
function keeperOf(root: string, opts: { patches?: boolean; noDigest?: boolean } = {}) {
  const place = new FolderPlace(root);
  const handler = serve({ place, inWorkspace: () => true, hello: () => [] });
  const sent: { kind: string; bytes: number }[] = [];
  const ask = async (_s: string, req: any) => {
    if (opts.patches === false && req.kind === "head-patch") throw new Error("not a kind of copy");
    const b = bytesOf(req);
    let body: Buffer | null = null;
    if (b !== null) {
      const parts: Buffer[] = [];
      for await (const c of b) parts.push(c);
      body = Buffer.concat(parts);
    }
    sent.push({ kind: req.method === "replica.put" ? req.kind : req.method, bytes: body?.length ?? 0 });
    const copy = JSON.parse(JSON.stringify(req));
    const res = await handler(origin, body === null ? copy : withBytes(copy, oneBytes(body)), HOME);
    const answer = JSON.parse(JSON.stringify(res));
    if (opts.noDigest === true) delete answer.digest;
    if (opts.patches === false) {
      delete answer.digest;
      delete answer.heads;
    }
    const rb = bytesOf(res);
    if (rb === null) return answer;
    const parts: Buffer[] = [];
    for await (const c of rb) parts.push(c);
    return withBytes(answer, oneBytes(Buffer.concat(parts)));
  };
  return { place, ask, sent };
}

function ownOf(head: Head): Own {
  return {
    head,
    batch: async () => Buffer.from("batch bytes"),
    sources: async () => new Map(),
  };
}

async function levelTwice(root: string, patches: boolean) {
  const k = keeperOf(root, { patches });
  let cap = false;
  const place = () => new PeerPlace(keeper, k.ask, { patch: cap, onPatch: (v) => { cap = v; } });
  const first = await level(place(), HOME, ownOf(headOf(1)));
  assert.equal(first.behind, false);
  const known = (first as { known: Known }).known;
  const second = await level(place(), HOME, ownOf(headOf(2)), known);
  assert.equal(second.behind, false);
  const onDisk = readFileSync(join(root, HOME, origin, gen, "head.json"));
  assert.ok(onDisk.equals(Buffer.from(JSON.stringify(headOf(2)))), "the keeper holds the exact bytes a whole put would have written");
  return { sent: k.sent, known: (second as { known: Known }).known };
}

test("a pass's head goes as a patch of the one the keeper holds, a few hundred bytes", async () => {
  const { sent, known } = await levelTwice(dataDir("patch-level"), true);
  const heads = sent.filter((s) => s.kind === "head" || s.kind === "head-patch");
  assert.equal(heads[0]!.kind, "head", "the first head goes whole: no base yet");
  assert.equal(heads[1]!.kind, "head-patch");
  assert.ok(heads[1]!.bytes < 1024, `patch ${heads[1]!.bytes} B`);
  assert.ok(heads[0]!.bytes > 20_000, `whole ${heads[0]!.bytes} B`);
  assert.ok(known.head?.bytes?.equals(Buffer.from(JSON.stringify(headOf(2)))));
  assert.equal(known.head?.digest, sha(Buffer.from(JSON.stringify(headOf(2)))));
});

test("a keeper from before patches gets whole heads", async () => {
  const { sent } = await levelTwice(dataDir("patch-old-keeper"), false);
  assert.deepEqual(sent.filter((s) => s.kind.startsWith("head")).map((s) => s.kind), ["head", "head"]);
});

test("a keeper holding another head than the base stops the levelling before anything moves on or goes", async () => {
  const root = dataDir("patch-moved");
  const k = keeperOf(root);
  let cap = false;
  const place = () => new PeerPlace(keeper, k.ask, { patch: cap, onPatch: (v) => { cap = v; } });
  const first = await level(place(), HOME, ownOf(headOf(10)));
  const known = (first as { known: Known }).known;
  // (another keeper hands this one a head of another run, further on)
  const other = headOf(11, { runs: [{ run: "22222222", from: 1 }] });
  await k.place.put(HOME, origin, gen, "batch", other.batches[0]!, Buffer.from("x"));
  writeFileSync(join(root, HOME, origin, gen, "head.json"), JSON.stringify(other)); // (another run's head, as a hand-over from another keeper left it)
  const drops = k.sent.length;
  await assert.rejects(level(place(), HOME, ownOf(headOf(12)), known), HeadMoved);
  assert.equal(known.to, 10, "nothing moved on");
  assert.equal(known.head, undefined, "the base is gone with it");
  assert.deepEqual(k.sent.slice(drops).map((s) => s.kind), ["batch", "head-patch"], "no whole put, no drop after the refusal");
  // the next levelling starts from what the keeper holds: another run there means this station is behind
  const again = await level(place(), HOME, ownOf(headOf(12)));
  assert.equal(again.behind, true);
});

test("the keeper refuses a patch whose base or result is not the one it names", async () => {
  const place = new FolderPlace(dataDir("patch-keeper"));
  const a = Buffer.from(JSON.stringify(headOf(1)));
  await place.put(HOME, origin, gen, "batch", headOf(2).batches[0]!, Buffer.from("x"));
  await place.put(HOME, origin, gen, "batch", headOf(1).batches[0]!, Buffer.from("x"));
  assert.equal(await place.putWholeHead(HOME, origin, gen, a), sha(a));
  const b = Buffer.from(JSON.stringify(headOf(2)));
  const patch = makePatch(a, b);
  await assert.rejects(place.putHeadPatch(HOME, origin, gen, sha(b), sha(b), b.length, patch), /head base mismatch/);
  await assert.rejects(place.putHeadPatch(HOME, origin, gen, sha(a), sha(a), b.length, patch), /head patch does not apply/);
  assert.equal(await place.putHeadPatch(HOME, origin, gen, sha(a), sha(b), b.length, patch), sha(b));
  // a head behind the one held is kept out: the digest says what is held
  assert.equal(await place.putWholeHead(HOME, origin, gen, a), sha(b));
});

test("a head put onto a base goes only onto that head: another run's head is kept, the levelling stops", async () => {
  for (const rolledBack of [false, true]) {
    const root = dataDir(`patch-whole-base-${rolledBack}`);
    const k = keeperOf(root);
    const other = headOf(11, { runs: [{ run: "22222222", from: 1 }] });
    await k.place.put(HOME, origin, gen, "batch", other.batches[0]!, Buffer.from("x"));
    writeFileSync(join(root, HOME, origin, gen, "head.json"), JSON.stringify(other)); // (another run's head, as a hand-over from another keeper left it)
    await k.place.put(HOME, origin, gen, "batch", headOf(12).batches[0]!, Buffer.from("x"));
    // (a keeper rolled back to before patches since it said it took them: it knows neither conditional kind)
    const ask = rolledBack
      ? async (s: string, req: any) => (req.kind === "head-on" || req.kind === "head-patch" ? Promise.reject(new Error("not a kind of copy")) : k.ask(s, req))
      : k.ask;
    const next = Buffer.from(JSON.stringify(headOf(12)));
    for (const base of [{ digest: sha(randomBytes(64)) }, { digest: sha(Buffer.from("x")), bytes: Buffer.from(JSON.stringify(headOf(10))) }]) {
      const place = new PeerPlace(keeper, ask, { patch: true });
      await assert.rejects(place.putHead(HOME, origin, gen, next, base), HeadMoved);
      assert.ok(readFileSync(join(root, HOME, origin, gen, "head.json")).equals(Buffer.from(JSON.stringify(other))), "the other run's head stays");
    }
    assert.ok(!k.sent.some((s) => s.kind === "head"), "never an unconditional whole head");
  }
});

test("a place said to have rolled back since its base was confirmed: the levelling starts again from what it holds", async () => {
  const root = dataDir("patch-hello-rollback");
  const k = keeperOf(root);
  let cap = false;
  const first = await level(new PeerPlace(keeper, k.ask, { patch: true, onPatch: (v) => { cap = v; } }), HOME, ownOf(headOf(10)));
  const known = (first as { known: Known }).known;
  assert.ok(known.head !== undefined && cap);
  const other = headOf(11, { runs: [{ run: "22222222", from: 1 }] });
  await k.place.put(HOME, origin, gen, "batch", other.batches[0]!, Buffer.from("x"));
  writeFileSync(join(root, HOME, origin, gen, "head.json"), JSON.stringify(other)); // (another run's head, as a hand-over from another keeper left it)
  // (a hello answered by it since says it takes no patches)
  await assert.rejects(level(new PeerPlace(keeper, k.ask, { patch: false }), HOME, ownOf(headOf(12)), known), HeadMoved);
  assert.ok(readFileSync(join(root, HOME, origin, gen, "head.json")).equals(Buffer.from(JSON.stringify(other))), "the other run's head stays");
  const again = await level(new PeerPlace(keeper, k.ask, { patch: false }), HOME, ownOf(headOf(12)));
  assert.equal(again.behind, true, "from held: another run there");
});

test("a keeper never takes a head on from another run's, whatever its sender knows", async () => {
  const root = dataDir("patch-other-run");
  const k = keeperOf(root);
  const a10 = headOf(10);
  await k.place.put(HOME, origin, gen, "batch", a10.batches[0]!, Buffer.from("x"));
  writeFileSync(join(root, HOME, origin, gen, "head.json"), JSON.stringify(a10)); // (this station's own head, held already)
  // (the same head held already: kept, nothing put, so no base is known)
  const first = await level(new PeerPlace(keeper, k.ask, { patch: true }), HOME, ownOf(a10));
  const known = (first as { known: Known }).known;
  assert.equal(known.head, undefined);
  const b11 = headOf(11, { runs: [{ run: "22222222", from: 1 }] });
  await k.place.put(HOME, origin, gen, "batch", b11.batches[0]!, Buffer.from("x"));
  writeFileSync(join(root, HOME, origin, gen, "head.json"), JSON.stringify(b11)); // (another run's head, as a hand-over from another keeper left it)
  await assert.rejects(level(new PeerPlace(keeper, k.ask, { patch: true }), HOME, ownOf(headOf(12)), known), HeadMoved);
  assert.ok(readFileSync(join(root, HOME, origin, gen, "head.json")).equals(Buffer.from(JSON.stringify(b11))), "the other run's head stays");
  const again = await level(new PeerPlace(keeper, k.ask, { patch: true }), HOME, ownOf(headOf(12)));
  assert.equal(again.behind, true);
});

test("a place that took patches answering no digest stops the levelling: nothing moves on or goes", async () => {
  const root = dataDir("patch-no-digest");
  const k = keeperOf(root, { noDigest: true });
  let cap = true;
  const place = () => new PeerPlace(keeper, k.ask, { patch: cap, onPatch: (v) => { cap = v; } });
  await assert.rejects(level(place(), HOME, ownOf(headOf(1))), HeadMoved);
  assert.ok(!k.sent.some((s) => s.kind === "replica.drop"));
});
