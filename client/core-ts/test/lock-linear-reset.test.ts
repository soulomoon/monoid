// A linear (not moved) workspace lock (src/views/lock.ts): its end once every station it names was reset carries their
// signed reset receipts to the cloud's conditional DELETE (`resets`, cloud/src/directory/locks.ts `clearLock`), a
// station from before receipts still ends it by genesis and head, and one answering with a receipt that does not hold
// ends nothing; a roster change the person asks for (`roster`, `added`, a station protected) asks them first
// (`askPerson`), a refusal signing nothing and asking the cloud nothing; a station taken out of the workspace leaves
// the lock's roster too, its room under the station cap freed. On the test clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { type Entry, type Head, entryHash, lockResetMessage, shortCode } from "../src/lock.ts";
import { hex, utf8 } from "../src/util.ts";
import { fold, held, read } from "../src/views/lock.ts";
import { ME, PHONE, genesis as wsGenesis, grant, rig } from "./lock-rig.ts";
import { stationLater, stationReplies } from "./station-fixture.ts";

/// A station whose key signs its receipts: its id is its Ed25519 public key, as a mesh station's is.
const SEED = new Uint8Array(32).fill(7);
const ST = hex(ed25519.getPublicKey(SEED));
const OTHER_SEED = new Uint8Array(32).fill(9);

const receipt = (ws: string, genesis: string, seed = SEED, station = ST, at = 1_700) => ({
  ws, station, genesis, at, sig: hex(ed25519.sign(utf8(lockResetMessage(ws, station, genesis, at)), seed)),
});

async function linearRig() {
  const g = grant();
  const r = await rig((signer) => ({
    ws: wsGenesis("ws", signer, true, [{ key: ST, name: "studio" }], g.keys, ME, []),
  }), undefined, ST, [], undefined, [], { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] });
  const inner = r.core.inner;
  const gen = r.cloud.chains.get("ws")![0]!;
  const head: Head = { seq: 0, hash: entryHash(gen), genesis: entryHash(gen) };
  const station = { chain: [gen] as Entry[], reset: undefined as unknown };
  inner.stations.requests.call = (addr, method, path) => {
    if (addr.station === ST && method === "GET" && path.startsWith("/lock")) {
      const h = station.chain.length === 0 ? null : { seq: station.chain.length - 1, hash: entryHash(station.chain.at(-1)!), genesis: entryHash(station.chain[0]!) };
      return Effect.succeed({ head: h, entries: [...station.chain], serves: ["told", "forks"], ...(h === null && station.reset !== undefined ? { reset: station.reset } : {}) });
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  const deletes: { genesis: string | null; body: unknown }[] = [];
  stationReplies(r.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      const text = req.body === null ? "" : new TextDecoder().decode(req.body);
      deletes.push({ genesis: new URL(req.url).searchParams.get("genesis"), body: text === "" ? null : JSON.parse(text) });
      r.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r.cloud.reply(req);
  });
  // (the device sees the station keep the lock first: only then is a station keeping none reset, `pinnedHeld`)
  await inner.runner.run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.genesis, head.genesis);
  return { r, inner, head, station, deletes };
}

test("a linear lock whose every station was reset ends with their verified receipts sent to the cloud's conditional DELETE", async () => {
  const { r, inner, head, station, deletes } = await linearRig();
  station.chain = [];
  station.reset = receipt("ws", head.genesis);
  await inner.runner.run(read(inner, "ws"));
  await r.host.time.pass(200);
  assert.equal(held(inner, "ws")?.head ?? null, null, "ended here");
  assert.deepEqual(deletes, [{ genesis: head.genesis, body: { resets: [station.reset] } }], "the receipts go with the DELETE, which the cloud checks");
});

test("a linear lock's station from before receipts (none given) still ends it by genesis and head alone", async () => {
  const { r, inner, head, station, deletes } = await linearRig();
  station.chain = [];
  await inner.runner.run(read(inner, "ws"));
  await r.host.time.pass(200);
  assert.equal(held(inner, "ws")?.head ?? null, null);
  assert.deepEqual(deletes, [{ genesis: head.genesis, body: null }], "nothing to send: no resets");
});

test("a linear lock's station answering with a true receipt of its own for an earlier lock gives none of this one: the lock ends by genesis and head alone", async () => {
  const { r, inner, head, station, deletes } = await linearRig();
  station.chain = [];
  station.reset = receipt("ws", "ab".repeat(32));
  await inner.runner.run(read(inner, "ws"));
  await r.host.time.pass(200);
  assert.equal(held(inner, "ws")?.head ?? null, null, "ended, not stuck");
  assert.deepEqual(deletes, [{ genesis: head.genesis, body: null }], "the earlier lock's receipt is not sent");
});

test("a linear lock's station answering with a forged receipt (a signature that does not hold, of this lock or another, another station's or workspace's) ends nothing", async () => {
  for (const bad of [
    (g: string) => ({ ...receipt("ws", g), sig: "00".repeat(64) }),
    (_g: string) => ({ ...receipt("ws", "ab".repeat(32)), sig: "00".repeat(64) }),
    (g: string) => ({ ...receipt("ws", g, OTHER_SEED), genesis: "ab".repeat(32) }),
    (g: string) => receipt("ws", g, OTHER_SEED, hex(ed25519.getPublicKey(OTHER_SEED))),
    (_g: string) => receipt("ws", "ab".repeat(32), OTHER_SEED, hex(ed25519.getPublicKey(OTHER_SEED))),
    (g: string) => receipt("other", g),
    (_g: string) => "not a receipt",
  ]) {
    const { r, inner, head, station, deletes } = await linearRig();
    station.chain = [];
    station.reset = bad(head.genesis);
    await inner.runner.run(read(inner, "ws"));
    await r.host.time.pass(200);
    assert.equal(held(inner, "ws")?.head?.hash, head.hash, "the lock held as it was");
    assert.deepEqual(deletes, [], "no DELETE on a receipt that does not hold");
    assert.equal(r.cloud.chains.has("ws"), true);
  }
});

/// A workspace whose lock this device signs, its one station's posts held (as lock-prompts.test.ts's roster test).
const ST2 = hex(ed25519.getPublicKey(OTHER_SEED));

async function rosterRig() {
  const g = grant();
  const said: string[] = [];
  const phone = { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" };
  const r = await rig((me) => ({ ws: wsGenesis("ws", me, true, [{ key: ST, name: "studio" }], g.keys, ME, [phone]) }), (host) => {
    stationLater(host, (req) => (req.method === "POST" && req.url.endsWith("/admin/api/lock") ? new Promise(() => {}) : undefined));
  }, [ST, ST2]);
  stationReplies(r.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if ((req.method === "DELETE" || req.method === "PATCH") && /\/v1\/workspaces\/[^/]+\/(members|stations)\/[^/]+$/.test(req.url)) {
      said.push(`cloud ${req.method} ${new URL(req.url).pathname}`);
      return { ok: true };
    }
    if (req.method === "POST" && /\/v1\/workspaces\/[^/]+\/lock$/.test(req.url)) said.push("lock");
    return r.cloud.reply(req);
  });
  await r.watch({ topic: "lock", workspace: "ws" });
  return { r, said };
}

test("a roster change a person asks for asks them first, in the words of what it does; a refusal signs nothing and asks the cloud nothing", async () => {
  const { r, said } = await rosterRig();
  const reasons = () => r.host.secureAsked.filter((a) => a.key === "").map((a) => a.reason);
  // Refused: nothing signed, nothing asked of the cloud.
  r.host.secureRefused = true;
  const length = r.cloud.chains.get("ws")!.length;
  for (const [name, params] of [
    ["workspace.setRole", { account: "s1", workspace: "ws", member: "s2", role: "admin" }],
    ["workspace.removeMember", { account: "s1", workspace: "ws", member: "s2" }],
    ["workspace.removeStation", { account: "s1", workspace: "ws", station: ST }],
  ] as const) {
    await assert.rejects(r.ask(name, params), (e: unknown) => (e as { code?: string }).code !== undefined, name);
  }
  assert.deepEqual(said, [], "fail-closed: no lock POST, no roster write");
  assert.equal(r.cloud.chains.get("ws")!.length, length, "nothing signed into the lock");
  // A station protected (保护) by a press: asked too.
  await assert.rejects(r.ask("lock.addStation", { workspace: "ws", station: ST2, code: shortCode(ST2) }), (e: unknown) => (e as { code?: string }).code !== undefined);
  assert.deepEqual(said, [], "fail-closed: no lock POST, no roster write");
  assert.equal(r.cloud.chains.get("ws")!.length, length, "nothing signed into the lock");
  assert.deepEqual(reasons(), ["把 b@x.com 改为管理员", "移除成员 b@x.com", "移除 station studio", "保护 station studio 2"]);
  // Said yes: signed, the cloud's roster after it.
  r.host.secureRefused = false;
  r.host.secureAsked.length = 0;
  await r.ask("workspace.setRole", { account: "s1", workspace: "ws", member: "s2", role: "admin" });
  assert.deepEqual(said, ["lock", "cloud PATCH /v1/workspaces/ws/members/s2"]);
  assert.equal(reasons().length, 1, "asked once");
  // The same role again: nothing to sign, nobody asked.
  said.length = 0;
  r.host.secureAsked.length = 0;
  await r.ask("workspace.setRole", { account: "s1", workspace: "ws", member: "s2", role: "admin" });
  assert.deepEqual(reasons(), [], "a no-op asks nobody");
});

test("a station taken out of the workspace leaves the lock's roster too: its key is gone from the lock, its room under the cap freed", async () => {
  const { r, said } = await rosterRig();
  assert.ok(fold(r.cloud.chains.get("ws")!).stations.has(ST));
  await r.ask("workspace.removeStation", { account: "s1", workspace: "ws", station: ST });
  assert.equal(said[0], "lock", "committed in the lock first");
  assert.ok(said.includes(`cloud DELETE /v1/workspaces/ws/stations/${ST}`), said.join());
  await r.host.time.pass(1_000);
  const last = r.cloud.chains.get("ws")!.at(-1)!;
  assert.deepEqual([last.kind, last.body], ["station.remove", { key: ST }]);
  assert.equal(fold(r.cloud.chains.get("ws")!).stations.size, 0, "the cloud's chain holds no station: room under its station cap");
  assert.equal(fold(held(r.core.inner, "ws")!.entries).stations.size, 0, "nor the lock held here");
});

test("background reads of the lock never ask the person", async () => {
  const { r } = await rosterRig();
  const before = r.host.secureAsked.length;
  await r.core.inner.runner.run(read(r.core.inner, "ws"));
  await r.host.time.pass(30_000);
  assert.equal(r.host.secureAsked.length, before);
});

test("open() retrying the cleanup of its own refused genesis: a station holding a true receipt of an earlier lock does not keep it at 409", async () => {
  // (the seq-0 cleanup of a genesis B every station refused, its DELETE lost: kept to finish, `allowOther`; the station
  // was reset of an earlier lock A and keeps A's receipt until it pins another)
  const g = grant();
  const r = await rig((signer) => ({
    ws: wsGenesis("ws", signer, true, [{ key: ST, name: "studio" }], g.keys, ME, []),
  }), undefined, ST, [], undefined, [], { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] });
  const inner = r.core.inner;
  const b = r.cloud.chains.get("ws")![0]!;
  const bHash = entryHash(b);
  inner.data.put("lockServes", "ws", { resetGenesis: { genesis: bHash, head: bHash, allowOther: true } });
  let stationChain: Entry[] = [];
  inner.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === ST && path.startsWith("/lock")) {
      if (method === "GET") {
        const h = stationChain.length === 0 ? null : { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
        return Effect.succeed({ head: h, entries: [...stationChain], serves: ["told", "forks"], ...(h === null ? { reset: receipt("ws", "cd".repeat(32)) } : {}) });
      }
      if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        stationChain = [...(body as { entries: Entry[] }).entries];
        const h = { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
        return Effect.succeed({ taken: stationChain.length, head: h });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  const deletes: { genesis: string | null; body: unknown }[] = [];
  stationReplies(r.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      const text = req.body === null ? "" : new TextDecoder().decode(req.body);
      deletes.push({ genesis: new URL(req.url).searchParams.get("genesis"), body: text === "" ? null : JSON.parse(text) });
      r.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r.cloud.reply(req);
  });
  const opened = (await r.ask("lock.open", { workspace: "ws" })) as { head: Head };
  assert.deepEqual(deletes, [{ genesis: bHash, body: null }], "B cleaned up, A's receipt not sent");
  assert.notEqual(opened.head.genesis, bHash);
  assert.equal(entryHash(r.cloud.chains.get("ws")![0]!), opened.head.genesis, "the new genesis on the cloud");
});
