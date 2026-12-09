// The real-size corpus of the safe-mode pages (`lock`, `vaults`, `vaultItems`, `vaultUses`), of a chat whose agents' cards ask for
// the vault's items (how each is answered on this device: the main corpus's `chat` pages' `SECURE_FIELDS`, compared
// here alone) and of what changes them (`approved`, `used`, `item`), the main corpus's (`real-size-corpus.mjs`)
// companion: its rig gives the views a lock nobody signed and a vault keyed to nobody's device, which no core takes
// from a station. This one runs the TypeScript core as it
// is (`client/core-ts`'s `Core` on its test host, `test/lock-rig.ts` `rig`): a workspace whose station is named by its
// hex32 key, a lock its genesis signed by this device's own signer (`src/lock.ts`), a vault keyed to this device's box
// and its items, each signed as `src/vault/crypto.ts` signs them; the cloud and the station answering as they would.
// Every request it made and its answer, the host's storage as the core left it and each page's value are written as
// the corpus `test/real-size-secure-replay.mjs` replays on the Pion core (`budget.*`, the same requests answered the
// same). Deterministic: the test host's clock and seeded random, fixed keys.
//
//   cd client/core-ts && node --import ./test/setup-env.mjs ../../pion/client-core/scripts/real-size-secure.mjs [--write | --check]
//
// Without either it replays what it made on the Pion core (`PION_PARITY_BIN`, else built) and says each value that
// differs. `--write` writes `test/real-size/secure.json.br`; `--check` fails where what it makes differs from it.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { holdLanguage } from "../../../client/core-ts/src/i18n.ts";
import { applyKeyed } from "../../../client/core-ts/src/collections.ts";
import { entryHash, next, signedBytes } from "../../../client/core-ts/src/lock.ts";
import { TAG, boxPublic, encryptWith, itemContext, keyContext, sealWith, sign } from "../../../client/core-ts/src/vault/crypto.ts";
import { ME, genesis, rig } from "../../../client/core-ts/test/lock-rig.ts";
import { entry } from "../../../client/core-ts/test/station-fixture.ts";
import { buildPion } from "../test/parity-b6d2-budgets-support.mjs";
import { differences, packed, unpacked } from "../test/real-size-replay.mjs";
import { SECURE_CAUSES, SECURE_FIELDS, SECURE_NAMES, SECURE_VERSION, SECURE_FILE, replayedSecure } from "../test/real-size-secure-replay.mjs";

// (the core's own `effect`, its dependency)
const { Effect } = await import(createRequire(new URL("../../../client/core-ts/package.json", import.meta.url)).resolve("effect"));

const ORIGIN = "https://stillfail.test";
const STATION_API = "/admin/api";
const hex32 = (b) => b.toString(16).padStart(2, "0").repeat(32);
const fill = (b) => new Uint8Array(32).fill(b);
const utf8 = (t) => new TextEncoder().encode(t);
/// The workspace's station, by its endpoint's key.
const STATION = { key: hex32(0x51), name: "Maple" };
const ADDRESS = `ws/${STATION.key}`;
/// A member's phone on the lock, and the device of theirs the owner approves (`approved`).
const PHONE = { id: hex32(0x61), sub: "s2", kind: "app", label: "android still.fail · Lina 的 Pixel 9" };
const TABLET = { id: hex32(0x62), sub: "s2", kind: "app", label: "ios still.fail · Lina 的 iPad" };
/// This device's box key (`views/vault.ts` `BOX_KEY`, `BOX_PUB`), kept as the app keeps one it made.
const BOX = fill(0x77);
const BOX_PUB = boxPublic(BOX);
/// The workspace's vault, its key wrapped to this device's box, and its items.
const VAULT = `v_01J${"A".repeat(23)}`;
const VAULT_KEY = fill(0x79);
const NAMES = ["GitHub token", "npm publish token", "Sentry auth token", "AWS staging", "Cloudflare API"];
const itemId = (i) => `i_01J${"A".repeat(21)}${String(i).padStart(2, "0")}`;
/// The account signed in as `test/helpers.ts` `signIn` keeps it.
const ACCOUNT = { sub: "s1", email: "a@x.com", name: "" };
const ASKED = [
  ["lock", { topic: "lock", workspace: "ws" }],
  ["vaults", { topic: "vaults", workspace: "ws" }],
  ["vaultItems", { topic: "vaultItems", workspace: "ws", vault: VAULT }],
  // (an item's uses, the one `used` uses)
  ["vaultUses", { topic: "vaultUses", workspace: "ws", vault: VAULT, item: itemId(0) }],
  ["chat", { topic: "chat", station: ADDRESS, thread: 7 }],
];
/// What an item of the vault lasts for at most once used (its listing's `lasts`): the second an hour, the rest the chat.
const lastsOf = (i) => (i === 1 ? "hour" : "chat");
/// Chat 7's posts as its station answers them (station/src/vault/secrets.ts writes an agent's request's card): a
/// person's, an agent's asking to use the vault's second item (`vr-use`, a request the station keeps), and one asking to
/// keep a login (`vr-save`).
function chatPosts() {
  const card = (request, more = {}) => ({ type: "options", options: [], vault: { request, name: NAMES[1], mode: "proxy", reason: "发布预览包", hosts: ["api.example.com"], command: "npm publish --tag preview", ...more } });
  const asks = (n, c) => ({ ...entry(n, "要用发布 token"), authorKind: "agent", author: "k1", card: c });
  return { last: 3, entries: [entry(1, "把预览包发了"), asks(2, card("vr-use")), asks(3, card("vr-save", { save: { kind: "login", username: "release-bot" } }))] };
}
/// The requests the station keeps (`GET /vault/requests`): the agent's to use the second item, waiting.
const requestsKept = (at) => [{ id: "vr-use", ws: "ws", vault: VAULT, item: itemId(1), session: "k1", chat: "7", mode: "proxy", reason: "发布预览包", hosts: ["api.example.com"], box: BOX_PUB, at, status: "pending" }];

function itemOf(signer, i, name, at) {
  const plain = { kind: "token", name, fields: { value: `tok-${i}` }, domains: [], notes: "" };
  const ct = encryptWith(VAULT_KEY, utf8(JSON.stringify(plain)), itemContext("ws", VAULT, itemId(i), 1, 0), new Uint8Array(12).fill(i));
  return sign({ v: 1, ws: "ws", vault: VAULT, id: itemId(i), version: 1, epoch: 0, ct, listing: { name, kind: "token", modes: ["proxy"], hosts: ["api.example.com"], lasts: lastsOf(i) }, at }, TAG.item, signer);
}

/// The station's vault as it keeps it at `at` (seconds): the vault, its items, this device's box certificate, the uses.
function vaultKept(signer, at) {
  const cert = sign({ v: 1, ws: "ws", device: ME, box: BOX_PUB, at: at - 30 * 86400 }, TAG.box, signer);
  const vault = sign({ v: 1, ws: "ws", id: VAULT, seq: 1, owner: "s1", name: "个人", members: ["s1"], epoch: 0, keys: [{ cert, wrapped: sealWith(BOX_PUB, VAULT_KEY, keyContext("ws", VAULT, 0), fill(0x80)) }], at: at - 20 * 86400 }, TAG.vault, signer);
  return { vault, cert, items: NAMES.map((name, i) => itemOf(signer, i, name, at - (i + 1) * 86400)), uses: [] };
}

/// What an answer said, as said before its transport compressed it (`content-encoding: zstd`).
const bodyOf = (res) => new TextDecoder().decode(res.headers.some(([k, v]) => k.toLowerCase() === "content-encoding" && v === "zstd") ? zstdDecompressSync(res.body) : res.body);
const parsed = (text) => (text === "" ? null : JSON.parse(text));

/// The TypeScript core on its host, the pages asked as the app asks them (and asked again: `first`).
async function secureRig() {
  const said = [];
  const box = { signer: null, kept: null, start: 0, chain: null };
  const r = await rig(
    (me) => {
      box.signer = me;
      box.chain = [genesis("ws", me, true, [{ key: STATION.key, name: STATION.name }], {}, ME, [PHONE])];
      return { ws: box.chain[0] };
    },
    (host) => {
      box.start = host.nowMs();
      host.secure.set("vault-box", { value: BOX, user: true });
      host.storage.set("vault-box-pub", utf8(BOX_PUB));
      const fetch = host.fetch.bind(host);
      // (the station keeps the vault: answered here before the fixture's table)
      const answered = (req) => {
        const at = req.url.replace(ORIGIN + STATION_API, "");
        if (req.method === "GET" && box.signer !== null) {
          box.kept ??= vaultKept(box.signer, Math.floor(box.start / 1000));
          const k = box.kept;
          const v = at === "/vault/vaults" ? { vaults: [k.vault] } : at === "/vault/items" ? { items: k.items } : at === "/vault/boxes" ? { boxes: [k.cert] }
            : at === `/vault/uses?vault=${VAULT}` ? { uses: k.uses } : at === "/vault/requests" ? { requests: requestsKept(Math.floor(box.start / 1000)) }
            : at === "/threads/7/entries?limit=50" || at === "/threads/7/entries" ? chatPosts() : undefined;
          if (v !== undefined) return Effect.succeed({ status: 200, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify(v)) });
          // (the station keeps the workspace's lock as it took it: what follows `after`, station/src/api/routes/lock.ts)
          const after = /^\/lock\?after=(-?\d+)$/.exec(at);
          if (after && box.chain !== null) {
            const c = box.chain;
            const head = { seq: c.length - 1, hash: entryHash(c.at(-1)), genesis: entryHash(c[0]) };
            const said = { head, entries: c.filter((e) => e.seq > Number(after[1])), serves: ["told", "heads"] };
            return Effect.succeed({ status: 200, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify(said)) });
          }
        }
        // (its batch of reads, `POST /batch` (station/src/api/routes/batch.ts): each read answered as alone, and kept as
        // said alone, as the Pion core asks each)
        if (req.method === "POST" && at === "/batch" && box.signer !== null) {
          const gets = JSON.parse(new TextDecoder().decode(req.body)).gets;
          return Effect.map(Effect.forEach(gets, (g) => {
            const one = { ...req, method: "GET", url: ORIGIN + STATION_API + g, body: null, headers: req.headers.filter(([k]) => !["accept", "accept-encoding", "content-type"].includes(k.toLowerCase())) };
            return Effect.tap(answered(one), (res) => Effect.sync(() => said.push({ method: "GET", url: one.url, status: res.status, answer: bodyOf(res) })));
          }), (answers) => ({ status: 200, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ answers: answers.map((a) => ({ status: a.status, body: parsed(bodyOf(a)) })) })) }));
        }
        return fetch(req);
      };
      host.fetch = (req) => Effect.tap(answered(req), (res) => Effect.sync(() => said.push({ method: req.method, url: req.url, status: res.status, answer: bodyOf(res) })));
    },
    STATION.key,
    [STATION.key],
  );
  const ui = r.core.connect();
  const subscribe = (id, topic) => r.core.receive(ui, { kind: "subscribe", id, subscribe: topic, keyed: true });
  ASKED.forEach(([, topic], i) => subscribe(i + 1, topic));
  await r.host.time.pass(1000);
  r.host.takeEmitted();
  // (asked again as they are held: what goes out then is what the app is sent)
  const at = r.host.nowMs();
  ASKED.forEach(([, topic], i) => subscribe(2000 + i + 1, topic));
  await r.host.time.pass(500);
  const first = {};
  for (const [, m] of r.host.takeEmitted()) {
    const i = m.id - 2001;
    if (i >= 0 && i < ASKED.length && first[ASKED[i][0]] === undefined && ("value" in m || "error" in m)) first[ASKED[i][0]] = m;
  }
  ASKED.forEach((_, i) => r.core.receive(ui, { kind: "unsubscribe", id: 2000 + i + 1, unsubscribe: true }));
  return { r, ui, said, box, at, first };
}

/// What the Pion core is told, in order, up to the app asking the pages: the cloud's and the station's answers as
/// they were said (the latest of each request), this device's keys as its host keeps them.
function stepsOf(s) {
  const { r, said, box } = s;
  const out = [];
  const latest = new Map();
  for (const x of said) latest.set(`${x.method} ${x.url}`, x);
  const answer = (method, at) => parsed(latest.get(`${method} ${ORIGIN}${at}`).answer);
  // (the device's keys as its host keeps them: its box key and its signer; what else the core kept of its run, its
  // connection's numbers, the Pion core keeps of its own)
  const KEYS = ["vault-box-pub"];
  const SECURE_KEYS = ["vault-box", "lock-signer"];
  const storage = Object.fromEntries([...r.host.storage].filter(([k]) => KEYS.includes(k)).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
  const secure = Object.fromEntries([...r.host.secure].filter(([k]) => SECURE_KEYS.includes(k)).map(([k, v]) => [k, { value: Buffer.from(v.value).toString("base64"), user: v.user }]));
  out.push({ op: "budget.open", args: {
    workspace: "ws", station: ADDRESS, email: ACCOUNT.email, sub: ACCOUNT.sub, openAccount: true, live: true, startMs: box.start, randomSeed: 13,
    online: [ADDRESS], me: { ...answer("GET", "/v1/me"), user: ACCOUNT },
  } });
  out.push({ op: "budget.device", args: { base: ME, signerSeed: secure["lock-signer"].value } });
  out.push({ op: "budget.vaultHost", args: { storage, secure } });
  out.push({ op: "budget.cloudLock", args: { said: cloudSaid(said) } });
  // (its station reached as the workspace's view comes: what it says read of it, not of the cloud alone)
  const replies = [...latest.values()].filter((x) => x.url.startsWith(ORIGIN + STATION_API) && x.method === "GET")
    .map((x) => ({ path: x.url.replace(ORIGIN + STATION_API, ""), status: x.status, body: parsed(x.answer) }));
  out.push({ op: "budget.stationReplies", args: { station: ADDRESS, workspace: "ws", replies } });
  // (its chats as the station tells them, `chat-shared` each and a thread's entries as `{ id, entries }`
  // (station/src/api/events.ts): what its lists and pages answered the TypeScript core, told as its stream tells them)
  // (and the thread's entries whole as it answers them, `GET /threads/7/entries`: what the Pion core reads of a thread
  // it is told of, `sync_scheduler_chats.pion`; the TypeScript core read the same entries a page at a time)
  out.push({ op: "budget.stationReply", args: { station: ADDRESS, path: "/threads/7/entries", body: chatPosts() } });
  for (const row of answer("GET", STATION_API + "/chats?shared=1")) out.push({ op: "budget.stationEvent", args: { station: ADDRESS, event: "chat-shared", body: row } });
  out.push({ op: "budget.stationEvent", args: { station: ADDRESS, event: "thread", body: { id: 7, entries: chatPosts().entries } } });
  // (the fixture cloud's short workspace ids, as the main corpus's: `budget.cloudWorkspace` `shortFixtureIds`)
  out.push({ op: "budget.cloudWorkspace", args: { value: answer("GET", "/v1/workspaces/ws"), shortFixtureIds: true } });
  ASKED.forEach(([, topic], i) => out.push({ op: "core.wire", args: { msg: { id: i + 1, subscribe: topic, keyed: true } } }));
  return out;
}

/// The cloud's answers to the lock's requests, as said (the latest of each).
const cloudSaid = (said) => said.filter((x) => x.url.startsWith(ORIGIN + "/v1/")).map((x) => ({ method: x.method, path: x.url.replace(ORIGIN, ""), status: x.status, body: parsed(x.answer) }));

/// A station's event as its stream tells it (`station/sync.ts` `onEvent`, what the link does with `event: <name>` and
/// its `data:`), as `budget.stationEvent` tells the Pion core.
const told = (s, name, data) => s.r.core.inner.stations.onEvent(ADDRESS, name, JSON.stringify(data));

/// What each cause does on the TypeScript core's rig, and what tells the Pion core the same, raw: a station's event,
/// the station's or the cloud's answers as they are now.
const CAUSE = {
  // A member's new device approved in the workspace's lock (the owner's device signs it): the cloud keeps it, the
  // station tells `lock`.
  approved: (s) => {
    const chain = s.box.chain;
    const head = { seq: chain.length - 1, hash: entryHash(chain.at(-1)), genesis: entryHash(chain[0]) };
    const e = next("ws", head, s.r.host.nowMs() / 1000, "device", TABLET);
    const signed = { ...e, sig: { key: s.box.signer.id, alg: "Ed25519", sig: s.box.signer.signBytes(signedBytes(entryHash(e))) } };
    chain.push(signed);
    s.r.cloud.chains.get("ws").push(signed);
    // (as a station tells its lock moved on: the workspace and its head, station/src/mesh/lock-events.ts)
    const said = { workspace: "ws", head: { seq: signed.seq, hash: entryHash(signed), genesis: head.genesis } };
    told(s, "lock", said);
    return (since) => [
      // (the station's and the cloud's answers as they are now, what follows the head held among them)
      { op: "budget.cloudLock", args: { said: cloudSaid(s.said) } },
      ...s.said.slice(since).filter((x) => x.url.startsWith(ORIGIN + STATION_API + "/lock?after="))
        .map((x) => ({ op: "budget.stationReply", args: { station: ADDRESS, path: x.url.replace(ORIGIN + STATION_API, ""), body: parsed(x.answer) } })),
      { op: "budget.stationEvent", args: { station: ADDRESS, event: "lock", body: said } },
    ];
  },
  // An item of the vault used by an agent, granted (its request told decided, its uses read again).
  used: (s) => {
    const use = { item: itemId(0), at: Math.floor(s.r.host.nowMs() / 1000), session: "ember:k-maple-0", chatTitle: "修复 Android 上聊天列表滚动掉帧", mode: "proxy", command: "gh pr create --fill", hosts: ["api.example.com"], denied: false };
    s.box.kept.uses = [use, ...s.box.kept.uses];
    const request = { id: "vr-1", ws: "ws", vault: VAULT, item: itemId(0), status: "granted", at: use.at };
    told(s, "vault-request", request);
    return () => [
      { op: "budget.stationReply", args: { station: ADDRESS, path: `/vault/uses?vault=${VAULT}`, body: { uses: s.box.kept.uses } } },
      { op: "budget.stationEvent", args: { station: ADDRESS, event: "vault-request", body: request } },
    ];
  },
  // An item added to the vault on another device of the person's (the station tells `vault-item`).
  item: (s) => {
    const added = itemOf(s.box.signer, NAMES.length, "Linear API key", Math.floor(s.r.host.nowMs() / 1000));
    s.box.kept.items = [...s.box.kept.items, added];
    told(s, "vault-item", added);
    return () => [
      { op: "budget.stationReply", args: { station: ADDRESS, path: "/vault/items", body: { items: s.box.kept.items } } },
      { op: "budget.stationEvent", args: { station: ADDRESS, event: "vault-item", body: added } },
    ];
  },
};

async function corpusOf() {
  // (`covers`: the main corpus's fields of its `chat` pages this corpus holds, `SECURE_FIELDS`, compared here alone)
  const corpus = { version: SECURE_VERSION, names: SECURE_NAMES, apart: {}, covers: Object.fromEntries(SECURE_FIELDS.map((p) => [p, "chat"])), runs: {}, causes: [], said: {} };
  const s = await secureRig();
  try {
    corpus.runs.secure = { steps: stepsOf(s), asked: ASKED.map(([name, subscribe], i) => ({ name, id: i + 1, subscribe })), at: s.at, first: s.first };
  } finally {
    s.r.core.inner.runner?.shutdown?.();
  }
  for (const cause of SECURE_CAUSES) {
    const c = await secureRig();
    try {
      const values = Object.fromEntries(ASKED.map(([name]) => [name, c.first[name]?.value]));
      const before = c.r.host.nowMs();
      const since = c.said.length;
      c.r.host.takeEmitted();
      const toldOf = CAUSE[cause](c);
      await c.r.host.time.pass(1000, 100);
      const asked = c.r.host.nowMs();
      const after = {};
      for (const [, m] of c.r.host.takeEmitted()) {
        const i = m.id - 1;
        if (i < 0 || i >= ASKED.length) continue;
        const name = ASKED[i][0];
        values[name] = "value" in m ? m.value : "delta" in m ? applyKeyed(values[name], m.delta) : values[name];
        after[name] = { value: values[name] };
      }
      corpus.causes.push({ cause, run: "secure", before, asked, told: toldOf(since), after, kept: [] });
    } finally {
      c.r.core.inner.runner?.shutdown?.();
    }
  }
  return corpus;
}

holdLanguage();
const mode = process.argv[2] ?? "";
const corpus = JSON.parse(JSON.stringify(await corpusOf()));
const zipped = packed(Buffer.from(JSON.stringify(corpus)));
if (mode === "--write") {
  writeFileSync(SECURE_FILE, zipped);
  console.log(`wrote the real-size secure corpus: ${(zipped.length / 1024).toFixed(1)} KB`);
} else if (mode === "--check") {
  const had = JSON.parse(unpacked(readFileSync(SECURE_FILE)));
  const diff = [...differences(had, corpus)];
  if (diff.length > 0) {
    console.error(`the real-size secure corpus differs from what is checked in (rerun with --write):\n${diff.slice(0, 40).map(([at, [a, b]]) => `  ${at}: ${a} → ${b}`).join("\n")}`);
    process.exit(1);
  }
  console.log("the real-size secure corpus is what the rig makes");
} else {
  const dir = mkdtempSync(path.join(os.tmpdir(), "real-size-secure-"));
  const pion = buildPion(dir);
  try {
    const faults = await replayedSecure(pion, corpus, process.env.REAL_SIZE_OUT ?? null);
    for (const f of faults) console.log(JSON.stringify({ at: f.at, diff: f.diff.slice(0, 12) }));
    console.log(`secure: ${faults.length} differ`);
  } finally {
    pion.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(0);
