// A vault item's grant shared by its owner's own chats (`mine`, src/vault/secrets.ts `ask`, keeper.ts `source`/`reuse`):
// offered only for an item its owner shares so, in their personal vault, in a chat they alone started and wrote in;
// approved for all their chats only as offered, for the chat with a timeout, by the vault's owner; then used by another
// chat of theirs at once, with no card, until the item is no longer shared or the grant ends. The clock is the test's.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import { type BoxCert, type Grant, type Item, type Listing, type Request, type Sig, type Vault, TAG, encryptWith, grantContext, itemContext, keyContext, listingOk, newBoxPair, seal, signedBytes } from "../src/vault/crypto.ts";
import { PLAIN, PlainStore, plainOk } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { vaultTools } from "../src/vault/tool.ts";
import { MINE_ENDED_SCHEMA, VaultStore } from "../src/vault/store.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SHARED = "v_01HZZZZZZZZZZZZZZZZZZZZZZW";
const ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const PLAIN_ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZN";
const SHARED_ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZW";
const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
/// Unix seconds when each test begins.
const T0 = 1_000_000;
/// What a vault store tells of a write has been heard (VaultStore `onChange`, told in a microtask).
const told = () => new Promise<void>((resolve) => queueMicrotask(resolve));

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
type Person = { sub: string; signer: Key; base: Key };
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({ ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } });

/// alice owns a personal vault bob is a member of too; she owns a shared workspace vault as well; carol is in neither.
function world() {
  const [alice, bob, carol] = ["alice", "bob", "carol"].map((sub) => ({ sub, signer: ed(), base: ed() })) as [Person, Person, Person];
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "alice@x.com", role: "owner" }, { sub: "bob", email: "bob@x.com", role: "member" }, { sub: "carol", email: "carol@x.com", role: "member" }],
    devices: [alice, bob, carol].map((p) => ({ id: p.base.hex, sub: p.sub, kind: "app", label: p.sub, sign_key: p.signer.id })),
    passkeys: [], stations: [], gateways: [],
  };
  const e = { v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({ ...e, sig: { key: alice.signer.id, alg: "Ed25519" as const, sig: alice.signer.sign(lockBytes(entryHash(e as Entry))) } });
  const cert = (p: Person): BoxCert => signed({ v: 1 as const, ws: WS, device: p.base.hex, box: newBoxPair().pub, at: 1000 }, TAG.box, p.signer);
  const vaultOf = (id: string, o: Partial<Vault>): Vault => signed(
    { v: 1 as const, ws: WS, id, seq: 0, owner: "alice", name: "Personal", members: ["alice", "bob"], epoch: 0, keys: [alice, bob].map((p) => { const c = cert(p); return { cert: c, wrapped: seal(c.box, fill(4), keyContext(WS, id, 0)) }; }), at: 1000, ...o },
    TAG.vault, alice.signer,
  );
  const plain = { kind: "token", name: "GitHub", fields: { value: TOKEN }, domains: [], notes: "" };
  const listing: Listing = { name: "GitHub", kind: "token", modes: ["proxy", "env"], hosts: ["api.github.com", "*.example.com"], env: "GH_TOKEN", mine: true };
  const itemOf = (vault: string, id: string, l: Listing | undefined, version = 0): Item => signed(
    { v: 1 as const, ws: WS, vault, id, version, epoch: 0, ct: encryptWith(fill(4), Buffer.from(JSON.stringify(plain)), itemContext(WS, vault, id, version, 0), fill(5, 12)), ...(l ? { listing: l } : {}), at: 1000 + version },
    TAG.item, alice.signer,
  );
  return { alice, bob, carol, state, vault: vaultOf(VAULT, {}), shared: vaultOf(SHARED, { scope: "workspace", name: "Team" }), listing, itemOf, plain };
}
type World = ReturnType<typeof world>;

/// Who started each chat and who wrote in it; archived or not; the session that opened it (`station`: another station's,
/// at whose asking it was made here); the other sessions whose agents wrote in it (letters, posts).
type Chat = { starter: string; people: string[]; archived?: boolean; opener?: { station?: string; parent: string }; agents?: string[] | null; moved?: boolean; children?: { station?: string; child: string; heard?: boolean }[] };

/// A station's vault with chats of its own: each chat its own thread in the still.fail app, what is said in it kept.
function station(w: World, o: { lock?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const chats = new Map<string, Chat>();
  const said: { session: string; text: string; card: any; notice: any }[] = [];
  const notified: [string, string][] = [];
  const threadOf = (k: string) => ({ connect: "c", thread: { id: [...chats.keys()].indexOf(k) + 1, channel: `CH-${k}`, threadTs: "1.0", surface: STILLFAIL_SURFACE } });
  const sessionOfThread = (id: number) => [...chats.keys()][id - 1]!;
  let ts = 0;
  let nowMs = T0 * 1000;
  const store = {
    getSession: (k: string) => (chats.has(k) ? { key: k, ws: null, workspace: "/tmp", archivedAt: chats.get(k)!.archived ? 1 : null } : null),
    starter: (k: string) => chats.get(k)?.starter ?? null,
    participants: (k: string) => new Map(chats.has(k) ? [[k, chats.get(k)!.people]] : []),
    openerOf: (k: string) => {
      const o = chats.get(k)?.opener;
      return o === undefined ? null : { parentStation: o.station ?? "", parent: o.parent };
    },
    agentAuthors: (k: string, most: number) => { const a = chats.get(k)?.agents; return a === null ? null : (a ?? []).slice(0, most); },
    movedHere: (k: string) => chats.get(k)?.moved === true,
    ledChildren: (k: string, most: number) => (chats.get(k)?.children ?? []).slice(0, most).map((c) => ({ childStation: c.station ?? "", child: c.child, heard: c.heard ?? true })),
    latestThread: (k: string) => (chats.has(k) ? threadOf(k) : null),
    sessionThreadById: (k: string) => threadOf(k),
    withdrawCard: () => true,
    restateCard: () => true,
    insertMessage: (m: { thread: number; text: string; card: unknown; notice?: unknown }) => (said.push({ session: sessionOfThread(m.thread), text: m.text, card: m.card, notice: m.notice ?? null }), [said.length]),
    pendingCardHeader: () => null,
    subscribe: () => () => {},
  };
  const chat = () => ({ post: async () => String(++ts) });
  const hub = { store, chat, shared: () => {}, notify: (k: string, text: string) => notified.push([k, text]), deps: { store, chat } };
  const dir = mkdtempSync(join(tmpdir(), "vault-mine-"));
  vaults.putVault(w.vault);
  vaults.putVault(w.shared);
  vaults.putItem(w.itemOf(VAULT, ITEM, w.listing));
  vaults.putItem(w.itemOf(SHARED, SHARED_ITEM, { ...w.listing, name: "Team GitHub" }));
  const make = () => new Secrets({
    db, vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => (o.lock === false ? null : w.state), now: () => nowMs,
    peer: (g) => ({ id: "st-other", name: g }),
  });
  const secrets = make();
  const seen: Request[] = [];
  secrets.listen((r) => seen.push(r));
  const alice = { sub: "alice", email: "alice@x.com" };
  return {
    db, vaults, plain, chats, said, notified, seen, secrets, make, dir,
    now: () => Math.floor(nowMs / 1000),
    advance: (s: number) => { nowMs += s * 1000; },
    open: (k: string, c: Chat) => chats.set(k, c),
    /// The request `id` as kept.
    kept: (id: string) => JSON.parse((db.prepare("SELECT body FROM vault_requests WHERE ws = ? AND id = ?").get(WS, id) as { body: string }).body) as Request,
    /// The request a chat's latest ask left waiting.
    pendingOf: (session: string, s: Secrets = secrets) => s.pending(WS, w.state, alice).filter((r) => r.session === session).at(-1)!,
    cardsIn: (session: string) => said.filter((m) => m.session === session && m.card !== null),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function grantOf(w: World, r: Request, by: Person, o: Partial<Grant> & Record<string, unknown> = {}): Grant {
  const mode = r.mode === "browse" ? "proxy" : r.mode;
  const at = (o.at as number | undefined) ?? T0;
  const g = { v: 1 as const, ws: WS, request: r.id, vault: r.vault, item: r.item, mode, hosts: r.hosts ?? [], scope: "chat" as const, exp: at + 3600, timeout: { kind: "idle" as const, seconds: 3600 }, secret: seal(r.box, Buffer.from(JSON.stringify(w.plain)), grantContext(WS, r.id)), at, mine: true as const, ...o };
  return signed(g, TAG.grant, by.signer);
}

/// Alice's first chat asks and she approves it for all her chats: the source.
async function approved(w: World, s: ReturnType<typeof station>, session = "s1", o: Partial<Grant> & Record<string, unknown> = {}, hosts?: string[]) {
  if (!s.chats.has(session)) s.open(session, { starter: "alice@x.com", people: ["alice@x.com"] });
  assert.match(await s.secrets.ask(session, { item: "GitHub", reason: "rerun CI", ...(hosts ? { hosts } : {}) }), /^Asked for 「GitHub」/);
  const r = s.pendingOf(session);
  assert.equal(r.mine, true);
  assert.equal(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, o)), null);
  return r;
}

test("listings and plain items: mine is true or absent", () => {
  const w = world();
  assert.equal(listingOk(w.listing), null);
  assert.equal(listingOk({ ...w.listing, mine: undefined }), null);
  assert.match(listingOk({ ...w.listing, mine: false as never })!, /mine is true or absent/);
  assert.match(listingOk({ ...w.listing, mine: "yes" as never })!, /mine is true or absent/);
  const item = { ws: WS, id: PLAIN_ITEM, owner: "alice@x.com", version: 0, kind: "token" as const, name: "GitHub", fields: { value: TOKEN }, notes: "", at: 1000 };
  assert.equal(plainOk(null, { ...item, listing: w.listing }, "alice@x.com"), null);
  assert.match(plainOk(null, { ...item, listing: { ...w.listing, mine: 1 as never } }, "alice@x.com")!, /mine is true or absent/);
});

test("offered only when every condition holds: the item shared so, a personal vault, its owner's chat alone, here, not the plain library", async () => {
  const w = world();
  const s = station(w);
  try {
    const ask = async (session: string, chat: Chat, a: { item?: string; station?: string } = {}) => {
      s.open(session, chat);
      assert.match(await s.secrets.ask(session, { item: a.item ?? "GitHub", reason: "rerun CI", ...(a.station ? { station: a.station } : {}) }), /^Asked for/);
      return { request: s.pendingOf(session), card: s.cardsIn(session).at(-1)!.card };
    };
    const own = { starter: "alice@x.com", people: ["alice@x.com"] };
    const offered = await ask("ok", own);
    assert.equal(offered.request.mine, true);
    assert.equal(offered.request.mineAsk, undefined, "shared already: `mine` alone");
    assert.equal(offered.card.vault.mine, true, "the card's payload offers it");
    assert.equal(offered.card.vault.mineAsk, undefined);
    assert.equal(s.kept(offered.request.id).mine, true);

    // Each condition broken once.
    const notOffered = (r: { request: Request; card: any }, why: string) => {
      assert.equal(r.request.mine, undefined, why);
      assert.equal(r.request.mineAsk, undefined, why);
      assert.equal(r.card.vault.mine, undefined, why);
      assert.equal(r.card.vault.mineAsk, undefined, why);
    };
    // The item not shared with its owner's chats yet: offered all the same as `mineAsk` (approving so shares it first),
    // never as `mine`, which a core from before reads alone.
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    const off = await ask("off", own);
    assert.deepEqual([off.request.mine, off.request.mineAsk, off.card.vault.mine, off.card.vault.mineAsk, s.kept(off.request.id).mineAsk], [undefined, true, undefined, true, true]);
    notOffered(await ask("off-two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] }), "not shared yet, and someone else wrote in it");
    notOffered(await ask("off-bobs", { starter: "bob@x.com", people: ["bob@x.com"] }), "not shared yet, started by a member who is not the vault's owner");
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    notOffered(await ask("team", own, { item: "Team GitHub" }), "a shared workspace vault");
    notOffered(await ask("bobs", { starter: "bob@x.com", people: ["bob@x.com"] }), "started by a member who is not the vault's owner");
    notOffered(await ask("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] }), "someone else wrote in it");
    notOffered(await ask("there", own, { station: "studio" }), "its commands run on another station");
    assert.equal((await ask("again", own)).request.mine, true, "the item shared again");
  } finally { s.close(); }

  // The plain library: never offered, whatever its listing says.
  const p = station(w, { lock: false });
  try {
    p.plain.put({ ws: WS, id: PLAIN_ITEM, owner: "alice@x.com", version: 0, kind: "token", name: "Plain", fields: { value: TOKEN }, notes: "", listing: { ...w.listing, name: "Plain" }, at: 1000 });
    p.open("plain", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await p.secrets.ask("plain", { item: "Plain", reason: "x" }), /^Asked for/);
    const [r] = p.secrets.pending(WS, null, { sub: "alice", email: "alice@x.com" });
    assert.equal(r!.vault, PLAIN);
    assert.equal(r!.mine, undefined);
    assert.equal(p.cardsIn("plain").at(-1)!.card.vault.mine, undefined);
  } finally { p.close(); }
});

test("approved for all their chats only as offered, for the chat with a timeout, by the vault's owner", async () => {
  const w = world();
  const s = station(w);
  try {
    s.open("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] });
    await s.secrets.ask("two", { item: "GitHub", reason: "x" });
    const unoffered = s.pendingOf("two");
    assert.equal(unoffered.mine, undefined);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, unoffered, w.alice))!, /not offered for all your chats/);

    s.open("s1", { starter: "alice@x.com", people: ["alice@x.com"] });
    await s.secrets.ask("s1", { item: "GitHub", reason: "x" });
    const r = s.pendingOf("s1");
    assert.equal(r.mine, true);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, { scope: "hour" }))!, /for the chat, with a timeout/);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, { timeout: undefined, exp: T0 + 3600 }))!, /timeout/);
    assert.match(s.secrets.grant(w.state, "bob", grantOf(w, r, w.bob))!, /only the vault's owner/);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, { mine: "yes" as never }))!, /mine is true or absent/);
    // Turned off meanwhile: refused.
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice))!, /not shared with its owner's chats/);
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    // Without mine, an offered request is approved as before, for this chat alone.
    const { mine: _, ...plainGrant } = grantOf(w, r, w.alice);
    assert.equal(s.secrets.grant(w.state, "alice", signed({ ...plainGrant, sig: undefined } as never, TAG.grant, w.alice.signer) as never), null);
    const held = s.secrets.keeper.usable("s1", r.id);
    assert.ok(typeof held !== "string" && held.grant.mine === undefined);
    // So nothing for another chat to use: it asks.
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { s.close(); }
});

test("offered as mineAsk: approved for all their chats only once the item is shared (the app writes it first), then reused; approved for this chat alone, nothing shared", async () => {
  const w = world();
  const s = station(w);
  try {
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    s.open("s1", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s1", { item: "GitHub", reason: "rerun CI" }), /^Asked for/);
    const r = s.pendingOf("s1");
    assert.deepEqual([r.mine, r.mineAsk], [undefined, true]);
    // The app has not shared the item yet: a grant for all their chats is refused, and the request still waits.
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice))!, /not shared with its owner's chats/);
    assert.match(s.secrets.grant(w.state, "bob", grantOf(w, r, w.bob))!, /not shared with its owner's chats|only the vault's owner/);
    assert.equal(s.pendingOf("s1").id, r.id, "still waiting");
    // The app shares it (its next version, listing.mine), then signs: taken, for all her chats.
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    assert.match(s.secrets.grant(w.state, "bob", grantOf(w, r, w.bob))!, /only the vault's owner/);
    assert.equal(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice)), null);
    const held = s.secrets.keeper.usable("s1", r.id);
    assert.ok(typeof held !== "string" && held.grant.mine === true, String(held));
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s2", { item: "GitHub", reason: "deploy" }), /^Granted at once, with no card/);
  } finally { s.close(); }

  // Approved as a core from before does (no `mine`): for this chat alone; the next chat asks, offered as mineAsk again.
  const t = station(w);
  try {
    t.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    t.open("s1", { starter: "alice@x.com", people: ["alice@x.com"] });
    await t.secrets.ask("s1", { item: "GitHub", reason: "x" });
    const r = t.pendingOf("s1");
    const { mine: _, ...plainGrant } = grantOf(w, r, w.alice);
    assert.equal(t.secrets.grant(w.state, "alice", signed({ ...plainGrant, sig: undefined } as never, TAG.grant, w.alice.signer) as never), null);
    const held = t.secrets.keeper.usable("s1", r.id);
    assert.ok(typeof held !== "string" && held.grant.mine === undefined);
    t.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await t.secrets.ask("s2", { item: "GitHub", reason: "x" }), /^Asked for/);
    assert.equal(t.pendingOf("s2").mineAsk, true);
  } finally { t.close(); }
});

test("another chat of the owner's uses it at once: no card, its request reused, audited, told, a line in the chat, secret_run's grant", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const before = s.said.length;
    const answer = await s.secrets.ask("s2", { item: "github", reason: "deploy", command: "gh release list" });
    assert.match(answer, /^Granted at once, with no card: its owner approved 「GitHub」 for all the chats they start on this station\. Granted: 「GitHub」, grant r_/);
    const id = /grant (r_[0-9A-Z]+)/.exec(answer)![1]!;
    assert.deepEqual(s.cardsIn("s2"), [], "no card");
    const lines = s.said.slice(before);
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0]!.session, lines[0]!.notice], ["s2", { key: "station.notice.vaultReused", args: { name: "GitHub" } }]);
    const kept = s.kept(id);
    assert.deepEqual([kept.status, kept.reused, kept.mine, kept.box, kept.session], ["granted", source.id, true, "", "s2"]);
    assert.deepEqual(s.secrets.pending(WS, w.state, { sub: "alice", email: "alice@x.com" }).filter((r) => r.session === "s2"), []);
    const audit = s.secrets.audit(WS, VAULT).filter((a) => a.request === id).reverse();
    assert.deepEqual(audit.map((a) => [a.kind, a.detail]), [["request", "proxy · gh release list · api.github.com *.example.com"], ["granted", `reused ${source.id}`]]);
    assert.deepEqual(s.seen.filter((r) => r.id === id).map((r) => [r.status, r.reused]), [["granted", source.id]]);
    // What secret_run takes: this chat's own grant, the value as approved, by the same device.
    const held = s.secrets.keeper.usable("s2", id);
    assert.ok(typeof held !== "string", String(held));
    assert.equal(held.secret.fields.value, TOKEN);
    assert.deepEqual([held.grant.mine, held.grant.scope, held.grant.mode, held.grant.timeout, held.grant.sig], [true, "chat", "proxy", { kind: "idle", seconds: 3600 }, undefined]);
    assert.deepEqual(held.signer, (s.secrets.keeper.usable("s1", source.id) as typeof held).signer);
    assert.match(s.secrets.keeper.usable("s1", id) as string, /another session's/);
  } finally { s.close(); }
});

test("no reuse for another member's chat, a chat someone else wrote in, another mode, or hosts the approval did not name", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s, "s1", {}, ["api.github.com"]);
    const asks = async (session: string, chat: Chat, a: { mode?: string; hosts?: string[] } = {}) => {
      s.open(session, chat);
      return s.secrets.ask(session, { item: "GitHub", reason: "x", ...a });
    };
    assert.match(await asks("bobs", { starter: "bob@x.com", people: ["bob@x.com"] }), /^Asked for/);
    assert.match(await asks("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] }), /^Asked for/);
    assert.match(await asks("env", { starter: "alice@x.com", people: ["alice@x.com"] }, { mode: "env" }), /^Asked for/);
    assert.match(await asks("hosts", { starter: "alice@x.com", people: ["alice@x.com"] }, {}), /^Asked for/, "all the item's hosts, beyond the one approved");
    for (const k of ["bobs", "two", "env", "hosts"]) assert.equal(s.cardsIn(k).length, 1, k);
    // Hosts within the approval's: reused.
    assert.match(await asks("within", { starter: "alice@x.com", people: ["alice@x.com"] }, { hosts: ["api.github.com"] }), /^Granted at once/);
  } finally { s.close(); }
});

test("the station keeps its shared grant when the chats that used it are archived, and its chats' own end with them", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.chats.get("s1")!.archived = true;
    s.secrets.keeper.end("s1");
    assert.match(s.secrets.keeper.usable("s1", source.id) as string, /no such grant/, "the approving chat's own grant ends with it");
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    assert.equal(s.kept(second).reused, source.id, "taken from the station's shared grant");
    s.chats.get("s2")!.archived = true;
    s.secrets.keeper.end("s2");
    // Unarchived: nothing of its own comes back.
    s.chats.get("s1")!.archived = false;
    s.chats.get("s2")!.archived = false;
    assert.match(s.secrets.keeper.usable("s1", source.id) as string, /no such grant/);
    assert.match(s.secrets.keeper.usable("s2", second) as string, /no such grant/);
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    const third = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }))![1]!;
    assert.equal(s.kept(third).reused, source.id);
    assert.equal(typeof s.secrets.keeper.usable("s3", third), "object");
    // The pool holds one grant an item however many chats took theirs from it.
    const carried = JSON.parse(JSON.stringify(s.secrets.carried())) as { keeper: { pool: unknown[] } };
    assert.equal(carried.keeper.pool.length, 1);
  } finally { s.close(); }
});

test("approved for 7 days: idle, each use keeps it another timeout; never past 30 days from its approval; fixed ends at its end", async () => {
  const w = world();
  const week = 7 * 86400;
  const s = station(w);
  try {
    const source = await approved(w, s, "s1", { exp: T0 + week, timeout: { kind: "idle", seconds: week } });
    s.chats.get("s1")!.archived = true;
    s.secrets.keeper.end("s1");
    // Six days on, unused: still there.
    s.advance(6 * 86400);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    assert.equal(s.kept(second).reused, source.id);
    // A use renews the shared grant too: two more days on, past the first week, a new chat still takes it.
    s.secrets.keeper.renew("s2", second);
    s.advance(2 * 86400);
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    const third = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }))![1]!;
    s.secrets.keeper.renew("s3", third);
    // Used every few days, it still ends 30 days after its approval.
    for (let n = 0; s.now() + 5 * 86400 < T0 + 30 * 86400; n++) {
      s.advance(5 * 86400);
      const k = `d${n}`;
      s.open(k, { starter: "alice@x.com", people: ["alice@x.com"] });
      const id = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask(k, { item: "GitHub", reason: "x" }))![1]!;
      s.secrets.keeper.renew(k, id);
      const held = s.secrets.keeper.usable(k, id);
      assert.ok(typeof held !== "string" && (held.until ?? held.grant.exp) <= T0 + 30 * 86400, "never past 30 days");
    }
    s.advance(T0 + 30 * 86400 - s.now());
    s.open("late", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("late", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { s.close(); }

  const f = station(w);
  try {
    await approved(w, f, "s1", { exp: T0 + week, timeout: { kind: "fixed", seconds: week } });
    f.advance(week - 1);
    f.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await f.secrets.ask("s2", { item: "GitHub", reason: "x" }), /^Granted at once/);
    f.advance(1);
    f.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await f.secrets.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { f.close(); }
});

test("the item no longer shared: reused grants end, none is reused, the approved one goes on for its own chat", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    const third = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }))![1]!;
    // Turned off: the reused grants end at once, as the item changes (no use, no recheck asked for).
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    await told();
    assert.deepEqual(s.secrets.keeper.recheck(WS), [], "already ended");
    assert.match(s.secrets.keeper.usable("s2", second) as string, /no such grant/);
    assert.match(s.secrets.keeper.usable("s3", third) as string, /no such grant/);
    const kept = s.secrets.keeper.usable("s1", source.id);
    assert.ok(typeof kept !== "string" && kept.grant.mine === undefined, "the approved one goes on for its own chat alone");
    s.open("s4", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s4", { item: "GitHub", reason: "x" }), /^Asked for/);
    assert.equal(s.pendingOf("s4").mine, undefined);
    // Shared again: the approval given before is not a source again, here or after a handover; a fresh one is asked.
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    s.open("s5", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s5", { item: "GitHub", reason: "x" }), /^Asked for/);
    assert.equal(s.pendingOf("s5").mine, true, "offered again, for a fresh approval");
    const carried = JSON.parse(JSON.stringify(s.secrets.carried())) as { keeper: { held: { request: Request; grant: Grant }[] } };
    assert.equal(carried.keeper.held.find((h) => h.request.id === source.id)!.grant.mine, undefined, "carried as an ordinary grant");
    const next = s.make();
    next.carry(carried as never);
    s.open("s6", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await next.ask("s6", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { s.close(); }
});

test("a vault that became a shared one ends the reused grants at once", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    s.vaults.putVault({ ...w.vault, seq: 1, scope: "workspace" });
    await told();
    assert.deepEqual(s.secrets.keeper.recheck(WS), [], "already ended");
    assert.match(s.secrets.keeper.usable("s2", second) as string, /no such grant/);
    const kept = s.secrets.keeper.usable("s1", source.id);
    assert.ok(typeof kept !== "string" && kept.grant.mine === undefined);
  } finally { s.close(); }
});

test("the item's lasts, modes or hosts tightened: reused grants end and the approval is no source", async () => {
  for (const [why, tightened] of [
    ["lasts once", { lasts: "once" }], ["lasts an hour", { lasts: "hour" }], ["no longer by proxy", { modes: ["env"] }], ["fewer hosts", { hosts: ["api.github.com"] }],
  ] as [string, Partial<Listing>][]) {
    const w = world();
    const s = station(w);
    try {
      const source = await approved(w, s);
      s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
      const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
      s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, ...tightened }, 1));
      await told();
      assert.match(s.secrets.keeper.usable("s2", second) as string, /no such grant/, why);
      s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
      const mode = tightened.modes?.[0];
      assert.match(await s.secrets.ask("s3", { item: "GitHub", reason: "x", ...(mode ? { mode } : {}) }), /^Asked for/, why);
      assert.equal(typeof s.secrets.keeper.usable("s1", source.id), "object", `${why}: the approved one is its own chat's still`);
    } finally { s.close(); }
  }
});

test("another person writes in a chat after it reused: its next use is refused and its grant ended", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    assert.equal(typeof s.secrets.keeper.usable("s2", second), "object");
    s.chats.get("s2")!.people.push("bob@x.com");
    assert.match(s.secrets.keeper.usable("s2", second) as string, /ended or changed: ask again/);
    assert.match(s.secrets.keeper.usable("s2", second) as string, /no such grant/, "ended, not kept for later");
    // So too a letter from a chat bob wrote in.
    s.open("group", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] });
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    const third = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }))![1]!;
    s.chats.get("s3")!.agents = ["group"];
    assert.match(s.secrets.keeper.usable("s3", third) as string, /ended or changed/);
  } finally { s.close(); }
});

test("only the owner's own chats and those their agents open or write to from them reuse: not a sub-chat or letter from a chat another person wrote in, nor another station's", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    const ask = async (session: string, chat: Partial<Chat>) => {
      s.open(session, { starter: "alice@x.com", people: [], ...chat });
      return s.secrets.ask(session, { item: "GitHub", reason: "x" });
    };
    s.open("group", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] });
    assert.match(await ask("sub", { opener: { parent: "group" } }), /^Asked for/, "a sub-chat a chat of two people opened");
    assert.equal(s.pendingOf("sub").mine, undefined, "not even offered");
    assert.match(await ask("lettered", { people: ["alice@x.com"], agents: ["group"] }), /^Asked for/, "a letter from a chat of two people");
    assert.match(await ask("peer", { opener: { station: "st-other", parent: "theirs" } }), /^Asked for/, "opened at another station's asking");
    assert.match(await ask("far", { people: ["alice@x.com"], agents: ["st-other/theirs"] }), /^Asked for/, "a letter from another station's chat");
    assert.match(await ask("deep", { opener: { parent: "sub" } }), /^Asked for/, "opened by a chat that is not hers alone");
    // Opened by, or written to from, her own chat alone: reused.
    assert.match(await ask("mine-sub", { opener: { parent: "s1" } }), /^Granted at once/, "a sub-chat her own chat opened");
    assert.match(await ask("mine-letter", { people: ["alice@x.com"], agents: ["s1", "mine-sub"] }), /^Granted at once/, "letters from her own chats");
    // While the agents' writers are still being copied on an older store (store/agent-writers.ts): no answer, a card.
    assert.match(await ask("copying", { people: ["alice@x.com"], agents: null }), /^Asked for/, "not known yet");
    s.chats.get("s1")!.agents = ["mine-sub"];
    assert.match(await ask("mine-sub2", { opener: { parent: "s1" } }), /^Granted at once/, "its opener heard from its sub-chat");
  } finally { s.close(); }
});

test("a handover carries a reused grant as it carries every grant", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const carried = JSON.parse(JSON.stringify(s.secrets.carried()));
    const next = s.make();
    assert.match(next.keeper.usable("s2", second) as string, /no such grant/);
    next.carry(carried);
    const held = next.keeper.usable("s2", second);
    assert.ok(typeof held !== "string" && held.secret.fields.value === TOKEN && held.grant.mine === true, String(held));
    // And is a source there too.
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await next.ask("s3", { item: "GitHub", reason: "x" }), /^Granted at once/);
  } finally { s.close(); }
});

test("idle: the reused grant lasts its timeout from now; fixed: no later than the approval it reuses", async () => {
  const w = world();
  const idle = station(w);
  try {
    await approved(w, idle);
    idle.advance(1800);
    idle.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const id = /grant (r_[0-9A-Z]+)/.exec(await idle.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const held = idle.secrets.keeper.usable("s2", id);
    assert.ok(typeof held !== "string");
    assert.equal(held.grant.exp, T0 + 1800 + 3600);
    idle.advance(1800);
    assert.equal(typeof idle.secrets.keeper.usable("s2", id), "object", "past the first chat's approval: its own timeout");
    idle.advance(1800);
    assert.match(idle.secrets.keeper.usable("s2", id) as string, /ran out/);
  } finally { idle.close(); }

  const fixed = station(w);
  try {
    await approved(w, fixed, "s1", { timeout: { kind: "fixed", seconds: 3600 } });
    fixed.advance(1800);
    fixed.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const id = /grant (r_[0-9A-Z]+)/.exec(await fixed.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const held = fixed.secrets.keeper.usable("s2", id);
    assert.ok(typeof held !== "string");
    assert.equal(held.grant.exp, T0 + 3600);
    fixed.advance(1800);
    assert.match(fixed.secrets.keeper.usable("s2", id) as string, /ran out/);
    // Run out everywhere: the next chat asks.
    fixed.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await fixed.secrets.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { fixed.close(); }
});

/// The item's body as kept, with its listing's `mine` as `mine` says: written as plain SQL, as a move or the other station
/// process writes it (no vault store's change told).
function writeMine(db: DatabaseSync, mine: boolean) {
  const row = db.prepare("SELECT body FROM vault_items WHERE ws = ? AND vault = ? AND id = ?").get(WS, VAULT, ITEM) as { body: string };
  const body = JSON.parse(row.body);
  if (mine) body.listing.mine = true;
  else delete body.listing.mine;
  db.prepare("UPDATE vault_items SET body = ? WHERE ws = ? AND vault = ? AND id = ?").run(JSON.stringify(body), WS, VAULT, ITEM);
}

test("the revocations' table: the Pion station's words, made once whichever station comes first", () => {
  const w = world();
  const s = station(w);
  try {
    const pion = readFileSync(new URL("../../pion/station-host/host_vault/src/schema.pion", import.meta.url), "utf8");
    const made = /fn mine_ended_schema\(\) -> String \{\n([\s\S]*?)\n\}/.exec(pion)![1]!;
    const words = [...made.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).join("");
    assert.equal(words, MINE_ENDED_SCHEMA, "the same DDL on both stations");
    s.db.exec(MINE_ENDED_SCHEMA);
    assert.equal(Number((s.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'vault_mine_%'").get() as { n: number }).n), 8);
  } finally { s.close(); }
});

test("sharing off and on again with no use between, however written: the approval is no source again, its reused grants end", async () => {
  for (const how of ["one tick", "plain SQL"] as const) {
    const w = world();
    const s = station(w);
    try {
      const source = await approved(w, s);
      s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
      const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
      if (how === "one tick") {
        // (both told in one microtask: the vault store's change says only how it stands now)
        s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
        s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
      } else {
        writeMine(s.db, false);
        writeMine(s.db, true);
      }
      assert.match(s.secrets.keeper.usable("s2", second) as string, /ended or changed|no such grant/, how);
      s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
      assert.match(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/, how);
      assert.equal(s.pendingOf("s3").mine, true, `${how}: offered again, for a fresh approval`);
      const kept = s.secrets.keeper.usable("s1", source.id);
      assert.ok(typeof kept !== "string" && kept.grant.mine === undefined, `${how}: the approval its own chat's alone`);
    } finally { s.close(); }
  }
});

test("sharing off and on between a handover's export and its import: the next process shares nothing", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const carried = JSON.parse(JSON.stringify(s.secrets.carried()));
    writeMine(s.db, false);
    writeMine(s.db, true);
    const next = s.make();
    next.carry(carried);
    assert.match(next.keeper.usable("s2", second) as string, /ended or changed|no such grant/);
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await next.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { s.close(); }
});

test("an approval keeps the revocations there were: more than 10 and more than 1000 rows before it, one of its item after", async () => {
  for (const before of [12, 1005]) {
    const w = world();
    const s = station(w);
    try {
      const add = s.db.prepare("INSERT INTO vault_mine_ended (ws, vault, item) VALUES (?, ?, ?)");
      for (let i = 0; i < before; i++) add.run(WS, VAULT, `i_other_${i}`);
      const source = await approved(w, s);
      assert.equal((s.secrets.keeper.usable("s1", source.id) as { mineRev: number }).mineRev, before);
      s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
      const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
      assert.equal((s.secrets.keeper.usable("s2", second) as { mineRev: number }).mineRev, before, "a reused grant keeps its source's");
      add.run(WS, VAULT, "i_other_later");
      assert.equal(typeof s.secrets.keeper.usable("s2", second), "object", `${before}: another item's row ends nothing`);
      add.run(WS, VAULT, ITEM);
      assert.match(s.secrets.keeper.usable("s2", second) as string, /ended or changed/, `${before}: its item's row ends it`);
    } finally { s.close(); }
  }
});

test("revocations that cannot be read, or an approval from before them: shared with no other chat", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const carried = JSON.parse(JSON.stringify(s.secrets.carried()));
    s.db.exec("ALTER TABLE vault_mine_ended RENAME TO vault_mine_ended_gone");
    assert.match(s.secrets.keeper.usable("s2", second) as string, /ended or changed/, "not read: ended");
    s.db.exec("ALTER TABLE vault_mine_ended_gone RENAME TO vault_mine_ended");
    // An approval carried with no `mineRev` (from before it): a process from before kept no shared grant of its own.
    for (const h of carried.keeper.held) delete h.mineRev;
    delete carried.keeper.pool;
    const next = s.make();
    next.carry(carried);
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await next.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { s.close(); }
});

test("a chat moved here from another station, or one leading a chat elsewhere or another person wrote in: not the owner's own", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    const ask = async (session: string, chat: Partial<Chat>) => {
      s.open(session, { starter: "alice@x.com", people: ["alice@x.com"], ...chat });
      return s.secrets.ask(session, { item: "GitHub", reason: "x" });
    };
    assert.match(await ask("moved", { moved: true }), /^Asked for/, "moved here");
    assert.match(await ask("leads-far", { children: [{ station: "st-other", child: "theirs" }] }), /^Asked for/, "leads a chat on another station");
    s.open("kid", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"], opener: { parent: "leads-shared" } });
    assert.match(await ask("leads-shared", { children: [{ child: "kid" }] }), /^Asked for/, "leads a chat bob wrote in");
    // One told of once and handed to a person since (led 0, `state` written): still heard from; one opened for a person
    // and never told of: no matter who writes in it.
    s.open("kid-told", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"], opener: { parent: "was-told" } });
    assert.match(await ask("was-told", { children: [{ child: "kid-told", heard: true }] }), /^Asked for/, "told of a chat bob wrote in");
    s.open("kid-not", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] });
    assert.match(await ask("opened-for", { children: [{ child: "kid-not", heard: false }] }), /^Granted at once/, "never told of it");
    s.open("kid2", { starter: "alice@x.com", people: [], opener: { parent: "leads-own" } });
    assert.match(await ask("leads-own", { children: [{ child: "kid2" }] }), /^Granted at once/, "leads her own sub-chat");
    // Moved or bob writing in the led chat after reuse: ended.
    s.open("s9", { starter: "alice@x.com", people: ["alice@x.com"] });
    const ninth = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s9", { item: "GitHub", reason: "x" }))![1]!;
    s.chats.get("s9")!.moved = true;
    assert.match(s.secrets.keeper.usable("s9", ninth) as string, /ended or changed/);
    const own = /grant (r_[0-9A-Z]+)/.exec(await ask("leads-own2", { children: [{ child: "kid2" }] }))![1]!;
    s.chats.get("kid2")!.people.push("bob@x.com");
    assert.match(s.secrets.keeper.usable("leads-own2", own) as string, /ended or changed/);
  } finally { s.close(); }
});

test("hosts tightened then loosened, sharing kept on: the station's shared grant ended for good, the next chat gets a card", async () => {
  // Ended as it is rechecked (the store told of the write) or as it is looked at (a chat asks before that).
  for (const byRecheck of [true, false]) {
    const w = world();
    const s = station(w);
    try {
      await approved(w, s);
      s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, hosts: ["api.github.com"] }, 1));
      if (byRecheck) await told();
      else {
        s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
        assert.match(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }), /^Asked for/, "tightened: a card");
      }
      assert.equal((JSON.parse(JSON.stringify(s.secrets.carried())) as { keeper: { pool: unknown[] } }).keeper.pool.length, 0, "let go");
      s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
      await told();
      s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
      assert.match(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/, `loosened again (${byRecheck ? "rechecked" : "looked at"}): still a card`);
    } finally { s.close(); }
  }
});

/// The station's shared grant `p` as the Pion station carries it (host_vault handover.pion `held_entry_json`, its
/// `pool_json`): its fields alone, no signature, the request's reason and chat empty and its `at` 0.
function pionPooled(p: any, mineEnd: number) {
  return {
    request: { ws: p.request.ws, id: p.request.id, vault: p.request.vault, item: p.request.item, session: p.request.session, chat: "", mode: p.request.mode, hosts: p.request.hosts ?? [], reason: "", at: 0, box: "", status: "granted", mine: true },
    grant: { v: 1, ws: p.grant.ws, request: p.grant.request, vault: p.grant.vault, item: p.grant.item, mode: p.grant.mode, hosts: p.grant.hosts, scope: p.grant.scope, exp: p.grant.exp, secret: "", at: p.grant.at, timeout: { kind: p.grant.timeout.kind, seconds: p.grant.timeout.seconds }, mine: true },
    secret: { kind: "token", name: p.request.item, fields: { value: p.secret.fields.value } },
    uses: 0,
    until: p.until ?? p.grant.exp,
    mineRev: p.mineRev,
    mineEnd,
    signer: { sub: p.signer.sub, device: p.signer.device, signKey: p.signer.signKey },
  };
}

test("a shared grant carried from the Pion station (keeper.pool as it writes it): a new chat reuses it until its approval's end (mineEnd)", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    const node = JSON.parse(JSON.stringify(s.secrets.carried())).keeper.pool[0];
    for (const [mineEnd, after, want] of [[T0 + 30 * 86400, 0, /^Granted at once/], [T0 + 100, 100, /^Asked for/]] as [number, number, RegExp][]) {
      const next = s.make();
      next.carry({ keeper: { boxes: [], held: [], pool: [pionPooled(node, mineEnd)] }, unsaved: [] } as never);
      s.advance(after);
      const chat = `p${mineEnd}`;
      s.open(chat, { starter: "alice@x.com", people: ["alice@x.com"] });
      const said = await next.ask(chat, { item: "GitHub", reason: "x" });
      assert.match(said, want, `mineEnd ${mineEnd}: ${said}`);
      if (after === 0) assert.equal(s.kept(/grant (r_[0-9A-Z]+)/.exec(said)![1]!).reused, source.id, "taken from the carried one");
      else assert.equal((JSON.parse(JSON.stringify(next.carried())) as { keeper: { pool: unknown[] } }).keeper.pool.length, 0, "let go at its approval's end, though its own end is later");
    }
  } finally { s.close(); }
});

test("secret_list says mine only where this chat's request would be offered it: the owner's own chat, not another person's, another workspace's item or a sign-in", async () => {
  const w = world();
  const s = station(w);
  try {
    const SITE = "i_01HZZZZZZZZZZZZZZZZZZZZZZS";
    s.vaults.putItem(w.itemOf(VAULT, SITE, { ...w.listing, name: "Site", modes: ["browser"] }));
    const list = vaultTools(s.secrets, () => s.dir).find((t) => t.name === "secret_list")!;
    const mineOf = async (session: string, chat: Chat) => {
      s.open(session, chat);
      const { secrets } = JSON.parse(await list.run(session, {}) as string) as { secrets: { name: string; mine?: true }[] };
      return Object.fromEntries(secrets.map((i) => [i.name, i.mine ?? false]));
    };
    const own = await mineOf("own", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.deepEqual(own, { GitHub: true, Site: false, "Team GitHub": false }, "a sign-in or a workspace vault's item: never");
    assert.equal((await mineOf("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] })).GitHub, false, "bob wrote in it");
    assert.equal((await mineOf("moved", { starter: "alice@x.com", people: ["alice@x.com"], moved: true })).GitHub, false, "moved here");
    // Another workspace's personal item granted to this chat, its listing shared with its owner's chats there.
    s.open("cross", { starter: "alice@x.com", people: ["alice@x.com"] });
    const entry = { sourceWs: "01HZZZZZZZZZZZZZZZZZZZZZZY", sourceWsName: "Other", vault: "v_other", vaultName: "Personal", item: "i_other", listing: { ...w.listing, name: "Far" }, owner: "alice@x.com" };
    s.db.prepare("INSERT INTO vault_cross_listings (ws, session, item, body, at) VALUES (?, ?, ?, ?, ?)").run(WS, "cross", "i_other", JSON.stringify(entry), 1);
    const cross = await mineOf("cross", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.equal(cross.Far, false, "another workspace's item");
    assert.equal(cross.GitHub, true);
  } finally { s.close(); }
});

test("secret_list says mine for an item not yet shared in the editor when the card would offer mineAsk", async () => {
  const w = world();
  const s = station(w);
  try {
    const UNSHARED = "i_01HZZZZZZZZZZZZZZZZZZZZZZU";
    const { mine: _drop, ...unsharedListing } = w.listing;
    s.vaults.putItem(w.itemOf(VAULT, UNSHARED, { ...unsharedListing, name: "Unshared" }));
    const list = vaultTools(s.secrets, () => s.dir).find((t) => t.name === "secret_list")!;
    const mineOf = async (session: string, chat: Chat) => {
      s.open(session, chat);
      const { secrets } = JSON.parse(await list.run(session, {}) as string) as { secrets: { name: string; mine?: true }[] };
      return Object.fromEntries(secrets.map((i) => [i.name, i.mine ?? false]));
    };
    assert.equal((await mineOf("own", { starter: "alice@x.com", people: ["alice@x.com"] })).Unshared, true, "owner's own chat: offered via mineAsk");
    const asked = await s.secrets.ask("own", { item: "Unshared", reason: "x" });
    const req = s.kept(/request (r_[0-9A-Z]+)/.exec(asked)![1]!);
    assert.equal(req.mine, undefined);
    assert.equal(req.mineAsk, true, "card carries mineAsk");
    assert.equal((await mineOf("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] })).Unshared, false, "bob wrote in it");
  } finally { s.close(); }
});

test("an item whose lasts does not reach chat (once or hour) gets no mine in secret_list and neither mine nor mineAsk on the request", async () => {
  const w = world();
  const s = station(w);
  try {
    const { mine: _drop, ...unsharedListing } = w.listing;
    s.vaults.putItem(w.itemOf(VAULT, "i_01HZZZZZZZZZZZZZZZZZZZ1O", { ...unsharedListing, name: "OnceUnshared", lasts: "once" }));
    s.vaults.putItem(w.itemOf(VAULT, "i_01HZZZZZZZZZZZZZZZZZZZ2O", { ...w.listing, name: "OnceShared", lasts: "once" }));
    s.vaults.putItem(w.itemOf(VAULT, "i_01HZZZZZZZZZZZZZZZZZZZ3H", { ...unsharedListing, name: "HourUnshared", lasts: "hour" }));
    s.open("own", { starter: "alice@x.com", people: ["alice@x.com"] });
    const list = vaultTools(s.secrets, () => s.dir).find((t) => t.name === "secret_list")!;
    const { secrets } = JSON.parse(await list.run("own", {}) as string) as { secrets: { name: string; mine?: true }[] };
    const listed = Object.fromEntries(secrets.map((i) => [i.name, i.mine ?? false]));
    assert.equal(listed.GitHub, true, "chat-capable item still offered");
    for (const name of ["OnceUnshared", "OnceShared", "HourUnshared"]) {
      assert.equal(listed[name], false, `${name}: secret_list omits mine`);
      const asked = await s.secrets.ask("own", { item: name, reason: "x" });
      const req = s.kept(/request (r_[0-9A-Z]+)/.exec(asked)![1]!);
      assert.equal(req.mine, undefined, `${name}: request omits mine`);
      assert.equal(req.mineAsk, undefined, `${name}: request omits mineAsk`);
    }
  } finally { s.close(); }
});
