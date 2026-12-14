// The workspace's connect directory and an owner's takeover (connects/directory.ts, connects/workspace.ts): which station
// holds a connect is decided by one total order over claims (`epoch`, then `claimHash`), never by a station going
// quiet. Three stations here, H (the connect's, `cl`, added there), S and T, over a transport of the test's that can
// stop a station or cut one off. The claim vectors are the Pion host's too (host_upkeep tests/contract connect_directory).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PeerBus, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { WorkspaceConnects, fingerprint } from "../src/connects/workspace.ts";
import { ConnectDirectory, type ConnectClaim, claimHashOf, claimIn, claimOfEntry, compareClaims, nextClaimEpoch, sealed, shownClaim } from "../src/connects/directory.ts";
import { connectEdits } from "../src/api/routes/connects.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { hubConfig } from "../src/sessions/config.ts";
import type { ChatSurface } from "../src/sessions/chat.ts";
import { Rig, message, testClock } from "./hub-fakes.ts";
import type { Clock } from "effect";

type Json = any;

const H = "aaaa1111";
const S = "bbbb2222";
const T = "cccc3333";
/// R: someone's own machine lent for tasks alone, of the workspace all the same.
const R = "dddd4444";
const roster = [
  { id: H, name: "laptop" },
  { id: S, name: "desktop" },
  { id: T, name: "server" },
  { id: R, name: "lent", mode: "tasks" },
];
const SLACK = { botName: "Claude bot", botToken: "xoxb-cl", appToken: "xapp-cl" };

const across = (v: Json): Json => {
  const bytes = bytesOf(v);
  const copy = JSON.parse(JSON.stringify(v));
  return bytes === null ? copy : withBytes(copy, bytes);
};

type Station = {
  id: string; rig: Rig; bus: PeerBus; connects: WorkspaceConnects; up: boolean; restart(): void;
  /// What the station hears from the others, asked of it: whether it answers (`up`), and stations it cannot reach.
  cut: Set<string>; asked: string[];
  /// Every ask it made (`<to> <method>`), reached or not.
  sent: string[];
  /// Asks of one method held until let go (a stalled station).
  hold?: { method: string; until: Promise<void> };
};

/// Three stations of workspace "ws"; H has the Slack connect `cl` with a bot token. `clock`: the stations' (their
/// retries on it); `known`: the stations each knows of the roster as it starts (all), `rosterChanged` telling them more.
function workspace(o: { clock?: Clock.Clock; known?: Set<string> } = {}): { h: Station; s: Station; t: Station; all: Station[]; close(): Promise<void>; rosterChanged(): void } {
  const stations = new Map<string, Station>();
  const listeners = new Set<() => void>();
  const known = (p: Json) => o.known === undefined || o.known.has(p.id);
  const make = (id: string): Station => {
    const rig = new Rig({ place: { workspace: "ws", station: id } });
    const st = { id, rig, up: true, cut: new Set<string>(), asked: [], sent: [] } as unknown as Station;
    const wire = () => {
      const bus = new PeerBus({ sleep: async () => {} });
      bus.attach(async (to, ws, request) => {
        const there = stations.get(to);
        st.sent.push(`${to} ${request?.method}`);
        if (there === undefined || !there.up || !st.up || st.cut.has(to) || there.cut.has(id)) throw new Error("station unreachable");
        there.asked.push(`${id} ${request?.method}`);
        if (there.hold !== undefined && there.hold.method === request?.method) await there.hold.until;
        return across(await there.bus.handle(ws ?? "ws", id, across(request)));
      });
      st.bus = bus;
      st.connects = new WorkspaceConnects({
        data: rig.dir,
        hub: () => rig.hub,
        store: rig.store,
        config: { raw: () => rig.raw, updateSoon: async (f) => f(rig.raw) },
        bus,
        here: () => id,
        home: () => "ws",
        stations: (ws) => (ws === "ws" ? roster : ws === "ws2" ? roster.filter((p) => p.id !== R) : []).filter((p) => p.id === id || known(p)),
        rosters: (f) => (listeners.add(f), () => listeners.delete(f)),
        ...(o.clock !== undefined ? { clock: o.clock } : {}),
        names: () => null,
        // (a station that answers is waited for whole; one cut off or down fails at once, as in the harness it does)
        fenceMs: 60_000,
        probeMs: 50,
      });
    };
    st.restart = () => {
      st.up = true;
      wire();
    };
    Object.defineProperty(rig, "config", {
      get: () => {
        const read = hubConfig(rig.raw, rig.dir);
        read.connects.push(...st.connects.remote.connects());
        return read;
      },
      configurable: true,
    });
    rig.hub = rig.newHub({ chats: (c) => (rig.raw.connects.some((e: Json) => e.id === c) ? (c.startsWith("cl") ? rig.chat : undefined) : undefined) ?? st.connects.remote.surface(c) as ChatSurface | undefined });
    wire();
    stations.set(id, st);
    return st;
  };
  const h = make(H);
  const s = make(S);
  const t = make(T);
  live.length = 0;
  live.push(h, s, t);
  h.rig.raw.connects = [{ id: "cl", slack: { ...SLACK }, bind: { runtime: "claude", model: "opus" } }];
  s.rig.raw.connects = [];
  t.rig.raw.connects = [];
  const close = async () => {
    await quiet();
    for (const st of [h, s, t]) await st.connects.filesWritten();
    await h.rig.close(), await s.rig.close(), await t.rig.close();
  };
  return { h, s, t, all: [h, s, t], close, rosterChanged: () => { for (const f of listeners) f(); } };
}

const holds = (st: Station, id: string) => st.rig.raw.connects.some((c: Json) => c?.id === id);
const claimOf = (st: Station) => st.connects.directory.get("ws", { id: "cl", origin: H });
const credentials = { botToken: SLACK.botToken, appToken: SLACK.appToken };
/// Each station's directory brought in line and heard by the others, as they are as they start.
const fenced = async (...ss: Station[]) => {
  // (`?.`: the same cases run on a station from before, which has none: what they prove is what it lacked)
  for (const st of ss) await st.connects.fence?.();
};
/// Off-thread asks the stations made of each other (claims told, directories exchanged) settled.
/// (rounds of the event loop and of the stations' own writes: a merge waits for its directory on disk)
const live: Station[] = [];
const quiet = async () => {
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
    await Promise.all(live.map((st) => st.connects.filesWritten().catch(() => {})));
    await Promise.all(live.map((st) => st.connects.exchangesDone()));
  }
};

// ── the order ────────────────────────────────────────────────────────────────────────────────────────────────────

test("a claim's hash is of what makes it the claim, never a time; the larger epoch wins, then the larger hash, the same on every station whatever the order", () => {
  const base = { workspace: "w1", known: { id: "cl", origin: "A" }, holder: "A", epoch: 1, fingerprint: null, removed: false };
  // (the Pion host's contract test has these very vectors)
  const vectors: [Json, string][] = [
    [base, "17bf4424a4e971a1faf9c06d28d0317b4fa3f1d606144f2ed5fb6306a95847bd"],
    [{ ...base, holder: "B", epoch: 2, fingerprint: "f0e1" }, "368230b8b6dbd70dced2cd482c87fa412f94bf471dc7a4fb6d46ee1c4d1ab66e"],
    [{ ...base, holder: "C", epoch: 2, fingerprint: "f0e1" }, "7fded05ae69a0c0cd103f1ec428a5f601c34989e1f7d6267c365fd35ab62933a"],
    [{ ...base, holder: "A", epoch: 3, removed: true }, "1270a005deaa9095557d7f2a14de75981a331f7c781f2ce38d00fb88b7fe66d0"],
  ];
  for (const [c, hash] of vectors) assert.equal(claimHashOf(c), hash);
  const claims = vectors.map(([c]) => sealed({ ...c, kind: "slack", name: "cl", botImage: null, team: null, mode: "multi-session", allowlist: [] }));
  const [a1, b2, c2, removed3] = claims as [ConnectClaim, ConnectClaim, ConnectClaim, ConnectClaim];
  assert.ok(compareClaims(b2, a1) > 0, "a later term wins");
  assert.ok(compareClaims(c2, b2) > 0 && compareClaims(b2, c2) < 0, "in one term, the larger hash");
  assert.equal(compareClaims(c2, { ...c2 }), 0, "the same claim");
  assert.ok(compareClaims(removed3, c2) > 0, "a removal in a later term wins too");
  // (every order of arrival keeps the same one)
  const orders = [[a1, b2, c2, removed3], [removed3, c2, b2, a1], [c2, a1, removed3, b2], [b2, removed3, a1, c2]];
  const kept = orders.map((order) => {
    const d = new ConnectDirectory(mkdtempSync(join(tmpdir(), "dir-")));
    for (const c of order) d.merge([c]);
    return d.get("w1", { id: "cl", origin: "A" })?.claimHash;
  });
  assert.deepEqual(new Set(kept), new Set([removed3.claimHash]));
  // (a claim whose hash is not its own is none)
  assert.equal(claimIn({ ...b2, holder: "C" }), null);
  assert.deepEqual(claimIn(JSON.parse(JSON.stringify(b2))), b2);
});

test("every authoritative act is one term past all it saw (directory and entry): an edit is never lost to an older claim of the same term", () => {
  assert.equal(nextClaimEpoch(null, undefined), 1);
  assert.equal(nextClaimEpoch(4, 2), 5);
  assert.equal(nextClaimEpoch(2, 7), 8);
  assert.equal(nextClaimEpoch(-1, "x"), 1);
});

// ── the directory kept level ─────────────────────────────────────────────────────────────────────────────────────

test("the directory: H's connect claimed as the station starts, told to the others, and in the overview's every station without a secret; an edit and a delete each a new term", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  for (const st of [h, s, t]) {
    const c = claimOf(st);
    assert.equal(c?.holder, H, `${st.id} knows H holds it`);
    assert.equal(c?.epoch, 1);
    assert.equal(c?.fingerprint, fingerprint("slack", SLACK));
  }
  const shown = t.connects.directoryView("ws");
  assert.deepEqual(shown.map((c: Json) => [c.id, c.origin, c.local, c.holder, c.name]), [["cl", H, `cl@${H}`, H, "Claude bot"]]);
  await t.connects.directory.written();
  const text = JSON.stringify(shown) + readFileSync(join(t.rig.dir, "connects-directory.json"), "utf8");
  assert.ok(!text.includes(SLACK.botToken) && !text.includes(SLACK.appToken), "no secret in the directory nor the overview");
  // An edit of what it shows: one term on, written back as its entry's.
  h.rig.raw.connects[0].stations = [S];
  await h.connects.refreshDirectory();
  await quiet();
  assert.equal(claimOf(h)?.epoch, 2);
  assert.equal(h.rig.raw.connects[0].epoch, 2);
  assert.deepEqual(claimOf(s)?.allowlist, [S], "the others hear the edit");
  // A delete: removed, one term on; gone from the overview everywhere.
  h.rig.raw.connects = [];
  await h.connects.refreshDirectory();
  await quiet();
  assert.deepEqual([claimOf(s)?.removed, claimOf(s)?.epoch], [true, 3]);
  assert.deepEqual(s.connects.directoryView("ws"), []);
  // Added again on H under the same id: past the removal's term, never yielded to it.
  h.rig.raw.connects = [{ id: "cl", slack: { ...SLACK }, bind: { runtime: "claude" } }];
  await h.connects.refreshDirectory();
  await quiet();
  assert.ok(holds(h, "cl"), "the new one stays");
  assert.deepEqual([claimOf(h)?.removed, claimOf(h)?.epoch, h.rig.raw.connects[0].epoch], [false, 4, 4]);
  assert.deepEqual([claimOf(t)?.removed, claimOf(t)?.epoch], [false, 4]);
  await close();
});

// ── a takeover ───────────────────────────────────────────────────────────────────────────────────────────────────

test("a takeover: refused for one the directory lacks, one held here, another bot's credentials unless confirmed, and while its holder says it holds it; once its holder is down, it runs on the taker under its own id, one term on, its threads on stations that answer routed in one round", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  // A chat of `cl`'s thread runs on T (its session there): the thread T knows it takes part in.
  const first = message({ text: "<@UBOT> on T" });
  h.rig.raw.connects[0].station = T;
  await h.connects.refreshDirectory();
  await h.connects.receive("cl", { type: "message", message: first });
  await quiet();
  assert.equal(h.rig.store.connectThreadStation("cl", first.channel, first.threadTs), T, "its chat runs on T");

  await assert.rejects(s.connects.takeover("ws", { id: "nope", origin: H, kind: "slack", credentials }, null), /unknown connect/);
  await assert.rejects(h.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null), (e: Json) => e.status === 409);
  await assert.rejects(s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials: { botToken: "xoxb-other", appToken: "xapp-x" } }, null), (e: Json) => e.status === 400 && /confirmRotate/.test(e.message));
  // (its holder up: it holds it, said over the mesh itself: moved online instead)
  await assert.rejects(s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null), (e: Json) => e.status === 409 && /still holds/.test(e.message));
  assert.ok(h.asked.includes(`${S} connect.holds`), "its holder asked over the mesh");

  h.up = false;
  const done = await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, { id: "lin@example.com", name: "Lin" });
  assert.deepEqual([done.id, done.epoch], [`cl@${H}`, 3], "one term past the edit that named T");
  assert.equal(done.routed, 1, "T's thread routed to T in one round");
  assert.equal(s.rig.store.connectThreadStation(`cl@${H}`, first.channel, first.threadTs), T);
  const entry = s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`);
  assert.deepEqual([entry.kind, entry.slack.botToken, entry.epoch, entry.stations, entry.bind.runtime], ["slack", SLACK.botToken, 3, [T], "claude"]);
  await quiet();
  assert.deepEqual([claimOf(t)?.holder, claimOf(t)?.epoch], [S, 3], "T told S holds it");
  assert.equal(t.connects.remote.surface(`cl@${H}`)?.station ?? S, S);
  // Another bot's credentials, confirmed: taken with them.
  s.up = false;
  const rotated = await t.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials: { botToken: "xoxb-new", appToken: "xapp-new" }, confirmRotate: true }, null);
  assert.equal(rotated.epoch, 4);
  await close();
});

test("two stations taking a connect over at once, each cut off from the other: once they hear each other both keep the same winner, the other lets it go", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  h.up = false;
  s.cut.add(T);
  t.cut.add(S);
  await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  await t.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  assert.ok(holds(s, `cl@${H}`) && holds(t, `cl@${H}`), "cut off: each holds it");
  assert.equal(claimOf(s)?.epoch, claimOf(t)?.epoch, "in the same term");
  s.cut.clear();
  t.cut.clear();
  await s.connects.fence();
  await quiet();
  const winner = compareClaims(claimOf(s)!, claimOf(t)!) === 0 ? claimOf(s)!.holder : "";
  assert.ok(winner === S || winner === T, "both keep the same claim");
  assert.deepEqual([holds(s, `cl@${H}`), holds(t, `cl@${H}`)], [winner === S, winner === T], "the loser let it go");
  await close();
});

// ── the fence ────────────────────────────────────────────────────────────────────────────────────────────────────

test("the fence: a station starting again after its connect was taken over lets it go before it connects; with no station answering it starts as config.json says", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  // Alone, no one answering: held as it is, never stuck.
  s.up = false;
  t.up = false;
  h.restart();
  await h.connects.fence();
  assert.ok(holds(h, "cl"), "fail-open: kept");
  // Taken over by S while H was down.
  s.up = true;
  t.up = true;
  h.up = false;
  await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  h.restart();
  assert.ok(holds(h, "cl"), "before the fence, config.json still has it");
  await h.connects.fence();
  assert.ok(!holds(h, "cl"), "let go before it connects");
  assert.equal(h.connects.remote.surface("cl")?.station, S, "its chats here go on through S");
  await close();
});

test("cut off while another took its connect over: as soon as the one that took it hears from it again, it is told and lets it go", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  h.cut.add(S).add(T);
  s.cut.add(H);
  t.cut.add(H);
  await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  await quiet();
  assert.ok(holds(h, "cl"), "cut off, it has not heard");
  h.cut.clear();
  s.cut.clear();
  t.cut.clear();
  // (H asks S anything: S hears it, and tells H what it missed, the claim it could not tell then)
  await h.bus.ask(S, { method: "connect.list", workspace: "ws", fingerprint: "" });
  await quiet();
  assert.ok(!holds(h, "cl"), "let go once heard");
  await close();
});

test("stations that fenced before they could reach each other (no address yet, transport busy) come level by themselves: a failed exchange is asked again with a backoff, never at each request", async () => {
  const t0 = testClock();
  const { h, s, t, close } = workspace({ clock: t0.clock });
  h.cut.add(S).add(T);
  s.cut.add(H);
  t.cut.add(H);
  await fenced(h, s, t);
  await quiet();
  assert.equal(claimOf(s), undefined, "cut off as they fenced: S has not had H's claim");
  // (reachable now, and nothing asked of anyone: what the clock asks again alone brings them level)
  h.cut.clear();
  s.cut.clear();
  t.cut.clear();
  const asked = s.asked.length;
  await t0.adjust(1_000);
  await quiet();
  assert.equal(claimOf(s)?.holder, H, "S has H's claim");
  assert.equal(claimOf(t)?.holder, H, "T has H's claim");
  assert.ok(s.asked.length > asked, "asked again by the clock");
  // (told whole: the clock asks nothing more)
  const after = h.asked.length + s.asked.length + t.asked.length;
  await t0.adjust(10 * 60_000);
  await quiet();
  assert.equal(h.asked.length + s.asked.length + t.asked.length, after, "nothing asked once level");
  await close();
});

test("one that keeps failing is asked again less and less often (1 s, 2 s, 4 s, …), never at each request: no two stations asking each other on and on", async () => {
  const t0 = testClock();
  const { h, s, t, close } = workspace({ clock: t0.clock });
  h.cut.add(S).add(T);
  s.cut.add(H);
  t.cut.add(H);
  await fenced(h, s, t);
  await quiet();
  const at: number[] = [];
  let seen = h.sent.filter((x) => x === `${S} connect.directory`).length;
  for (let ms = 1_000; ms <= 63_000; ms += 1_000) {
    await t0.adjust(1_000);
    await quiet();
    const n = h.sent.filter((x) => x === `${S} connect.directory`).length;
    if (n > seen) at.push(ms), (seen = n);
  }
  assert.deepEqual(at, [1_000, 3_000, 7_000, 15_000, 31_000, 63_000], "twice as long each time");
  await close();
});

test("a station come into the roster after this one fenced is told its directory at once, not only once heard from", async () => {
  const known = new Set<string>();
  const { h, s, t, close, rosterChanged } = workspace({ known });
  await fenced(h, s, t);
  await quiet();
  assert.equal(claimOf(s), undefined, "none in S's roster as it fenced");
  for (const id of [H, S, T]) known.add(id);
  rosterChanged();
  await quiet();
  assert.equal(claimOf(s)?.holder, H, "S has H's claim");
  assert.equal(claimOf(t)?.holder, H, "T has H's claim");
  await close();
});

// ── moves ────────────────────────────────────────────────────────────────────────────────────────────────────────

test("H moves its connect to S, S's answer lost; S moves it on to T; H started again does not run it again (S says it holds none of it now)", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  // (S's answer to the take lost on its way back)
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    const a = await handle(ws, from, request);
    // (and H cut off from then on: it hears nothing of it)
    if (request?.method === "connect.take") (h.cut.add(S).add(T), (() => { throw new Error("station unreachable"); })());
    return a;
  };
  await assert.rejects(h.connects.move("cl", S, "ws"));
  s.bus.handle = handle;
  assert.ok(holds(s, `cl@${H}`), "S took it");
  assert.ok(holds(h, "cl") && h.connects.isMoving("cl"), "kept stopped, its move under way");
  // S moves it on to T while H is down.
  h.up = false;
  await s.connects.move(`cl@${H}`, T, "ws");
  assert.ok(holds(t, `cl@${H}`) && !holds(s, `cl@${H}`));
  h.restart();
  h.cut.clear();
  await h.connects.fence?.();
  await h.connects.settleMoving();
  assert.ok(!holds(h, "cl"), "not run on H again: T holds it");
  assert.equal(h.connects.isMoving("cl"), false, "its move no longer kept");
  await close();
});

test("a connect.holds asked while the station takes that connect waits for the take: never 'not held' before its entry is written", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  let wrote!: () => void;
  let entered!: () => void;
  const written = new Promise<void>((r) => (wrote = r));
  const taking = new Promise<void>((r) => (entered = r));
  const updateSoon = s.connects["d"].config.updateSoon;
  // (S's config.json written only once let go: the take under way meanwhile)
  s.connects["d"].config.updateSoon = async (f: (raw: Json) => void) => {
    entered();
    await written;
    return updateSoon(f);
  };
  const moving = h.connects.move("cl", S, "ws");
  await taking;
  const asked = s.bus.handle("ws", H, { method: "connect.holds", workspace: "ws", connect: { id: "cl", origin: H } });
  let answered = false;
  void asked.then(() => (answered = true));
  await quiet();
  assert.equal(answered, false, "waits for the take");
  wrote();
  assert.equal((await asked).holds, true);
  await moving;
  await close();
});

test("a move takes the entry as it is once stopped (an edit as it stopped goes with it, one deleted meanwhile does not go); a connect moving is neither edited nor deleted (409)", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  h.rig.raw.connects.push({ id: "fl", kind: "feishu", feishu: { appId: "cli_fl", appSecret: "sec" }, bind: { runtime: "claude" } });
  const edits = connectEdits({ config: { raw: () => h.rig.raw, updateSoon: async (f: Json) => f(h.rig.raw) } as Json, data: h.rig.dir, hub: () => undefined, overview: () => ({}), entry: () => undefined, busy: (id) => h.connects.busy(id) });
  // (the Feishu connect stopped: an edit lands as it stops, before it is read)
  h.connects["d"].feishuThreads = {
    snapshot: () => null,
    import: async () => {},
    drop: async () => {},
    pause: async () => {
      h.rig.raw.connects.find((c: Json) => c.id === "fl").name = "renamed as it stopped";
    },
    resume: async () => {},
  };
  await h.connects.move("fl", S, "ws");
  assert.equal(s.rig.raw.connects.find((c: Json) => c.id === `fl@${H}`)?.name, "renamed as it stopped");
  // (deleted as it stops: not moved, kept nowhere new)
  h.rig.raw.connects.push({ id: "f2", kind: "feishu", feishu: { appId: "cli_f2", appSecret: "sec" }, bind: { runtime: "claude" } });
  h.connects["d"].feishuThreads.pause = async () => {
    h.rig.raw.connects = h.rig.raw.connects.filter((c: Json) => c.id !== "f2");
  };
  await assert.rejects(h.connects.move("f2", S, "ws"), (e: Json) => e.status === 409);
  assert.ok(!holds(s, `f2@${H}`));
  // (moving: no edit, no delete)
  const asking = h.connects["asking"] as Set<string>;
  asking.add("cl");
  const r = { viewer: { workspace: "ws", role: "owner", email: "lin@example.com", name: "Lin" }, lang: "en" } as Json;
  await assert.rejects(edits.putConnect(r, "cl", { slack: { botToken: "x" } } as Json), (e: Json) => e.status === 409);
  asking.delete("cl");
  await close();
});

test("a drain moves every connect of the workspace here to the station named, saying which went and which did not", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  h.rig.raw.connects.push({ id: "gpt", bind: { runtime: "codex" }, slack: { botToken: "xoxb-g", appToken: "xapp-g" } });
  await assert.rejects(h.connects.drain("ws", H), (e: Json) => e.status === 400);
  await assert.rejects(h.connects.drain("ws", "nobody"), (e: Json) => e.status === 400);
  const done = await h.connects.drain("ws", T);
  assert.deepEqual(done, { moved: ["cl", "gpt"], failed: [] });
  assert.ok(holds(t, `cl@${H}`) && holds(t, `gpt@${H}`) && h.rig.raw.connects.length === 0);
  await quiet();
  assert.deepEqual([claimOf(s)?.holder, claimOf(s)?.epoch], [T, 2], "the directory says where it went, one term on");
  // (none left: nothing moved, nothing failed; one T cannot take is said)
  assert.deepEqual(await h.connects.drain("ws", T), { moved: [], failed: [] });
  await close();
});

// ── what a station may claim, read and take (review R1) ─────────────────────────────────────────────────────────

/// A claim of `cl@H` as a station might forge it.
const forged = (holder: string, epoch: number, removed = false): ConnectClaim =>
  sealed({ known: { id: "cl", origin: H }, workspace: "ws", kind: "slack", fingerprint: fingerprint("slack", SLACK), name: "cl", botImage: null, team: null, mode: "multi-session", allowlist: [], holder, epoch, removed });

test("a task-only station or a rig claims nothing and is told nothing; a full station pushes only claims it holds; a claim held by a task-only one is never merged", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  // (R, a task-only station of the workspace: refused both ways, its high term and its removal alike)
  await assert.rejects(h.bus.handle("ws", R, { method: "connect.claim", workspace: "ws", claims: [forged(R, 99), forged(R, 100, true)] }));
  await assert.rejects(h.bus.handle("ws", R, { method: "connect.directory", workspace: "ws", claims: [forged(R, 99)] }));
  // (S, a full one, pushing T's claim as if T made it: not its own, dropped)
  await h.bus.handle("ws", S, { method: "connect.claim", workspace: "ws", claims: [forged(T, 50), forged(T, 51, true)] });
  // (S relaying, in a directory, a claim R holds: R takes nothing)
  await h.bus.handle("ws", S, { method: "connect.directory", workspace: "ws", claims: [forged(R, 60)] });
  await quiet();
  assert.ok(holds(h, "cl"), "H runs it still");
  assert.deepEqual([claimOf(h)?.holder, claimOf(h)?.epoch, claimOf(h)?.removed], [H, 1, false], "nothing forged merged");
  // (nor is R told any claim, nor asked a directory)
  assert.deepEqual(roster.length, 4);
  assert.equal(h.asked.concat(s.asked, t.asked).filter((a) => a.startsWith(R)).length, 0);
  // (nor taken as where a drain goes)
  await assert.rejects(h.connects.drain("ws", R), (e: Json) => e.status === 400);
  await close();
});

test("connect.threadsOwned says only the threads of chats of the workspace asked, never those of another workspace of the same connect id", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  const session = t.rig.store.db.prepare(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES (?,'cl@${H}','thread','claude','cc','.',?,0,0,?)`);
  // (on T: a chat of `cl@H` in workspace ws2, and none in ws)
  session.run("k-ws2", "tok-ws2", "ws2");
  const other = t.rig.store.openThread("slack:T9", "C-secret", "1.1", null, null);
  t.rig.store.joinThread(other.id, "k-ws2", `cl@${H}`);
  const a = await t.bus.handle("ws", S, { method: "connect.threadsOwned", workspace: "ws", connect: { id: "cl", origin: H } });
  assert.deepEqual(a.threads, [], "ws2's chat not said to ws");
  const b = await t.bus.handle("ws2", S, { method: "connect.threadsOwned", workspace: "ws2", connect: { id: "cl", origin: H } });
  assert.deepEqual(b.threads, [], "ws2 asking of ws's connect: not ws2's connect, nothing");
  await close();
});

test("a takeover whose connect moved on while its holder was asked is refused (409), the station it went to keeping it", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  (s.connects as Json).d.probeMs = 5_000;
  let release!: () => void;
  h.hold = { method: "connect.holds", until: new Promise<void>((r) => (release = r)) };
  const taking = s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  await quiet();
  // (meanwhile H moves it to T, which is up, and T tells S)
  h.hold = undefined;
  await h.connects.move("cl", T, "ws");
  await quiet();
  assert.equal(claimOf(s)?.holder, T);
  release();
  await assert.rejects(taking, (e: Json) => e.status === 409 && /changed/.test(e.message));
  assert.ok(holds(t, `cl@${H}`) && !holds(s, `cl@${H}`), "T keeps it");
  await close();
});

test("a takeover whose config.json write fails leaves the directory as it was; asked again it goes, and a start after agrees with config.json", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  h.up = false;
  const cfg = (s.connects as Json).d.config;
  const write = cfg.updateSoon;
  cfg.updateSoon = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null), /disk full/);
  assert.deepEqual([claimOf(s)?.holder, claimOf(s)?.epoch], [H, 1], "the directory as it was");
  cfg.updateSoon = write;
  const done = await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  assert.equal(done.epoch, 2);
  await s.connects.filesWritten();
  s.restart();
  await s.connects.refreshDirectory();
  const entry = s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`);
  assert.deepEqual([claimOf(s)?.holder, claimOf(s)?.epoch, entry?.epoch], [S, 2, 2], "directory and config.json agree");
  await close();
});

test("the directory and a takeover's threads come a page at a time: a claim on a later page fences a station starting, a thread on a later page is routed", async () => {
  const { h, s, t, close } = workspace();
  for (const st of [h, s, t]) (st.connects as Json).d.pageSize = 2;
  for (const n of [1, 2, 3, 4]) h.rig.raw.connects.push({ id: `c${n}`, slack: { botToken: `xoxb-${n}`, appToken: `xapp-${n}` }, bind: { runtime: "claude" } });
  await fenced(h, s, t);
  await quiet();
  const first = await t.bus.handle("ws", S, { method: "connect.directory", workspace: "ws", claims: [] });
  assert.equal(first.claims.length, 2, "a page of two");
  assert.equal(typeof first.nextCursor, "string", "and where the next begins");
  assert.equal(t.connects.directory.of("ws").length, 5, "T has all five, page by page");
  // (five threads of `cl@H`'s chats on T, in ws)
  const session = t.rig.store.db.prepare(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES (?,'cl@${H}','thread','claude','cc','.',?,0,0,?)`);
  for (const n of [1, 2, 3, 4, 5]) {
    session.run(`k${n}`, `tok${n}`, "ws");
    const th = t.rig.store.openThread("slack:T1", `C${n}`, "1.0", null, null);
    t.rig.store.joinThread(th.id, `k${n}`, `cl@${H}`);
  }
  const page = await t.bus.handle("ws", S, { method: "connect.threadsOwned", workspace: "ws", connect: { id: "cl", origin: H } });
  assert.deepEqual([page.threads.length, typeof page.nextCursor], [2, "string"]);
  // (H down, S takes `cl` (first by its key) and `c4` (last) over; H starting again lets both go before it connects)
  h.up = false;
  const done = await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  assert.equal(done.routed, 5, "every thread routed, pages and all");
  await s.connects.takeover("ws", { id: "c4", origin: H, kind: "slack", credentials: { botToken: "xoxb-4", appToken: "xapp-4" } }, null);
  h.restart();
  await h.connects.fence();
  assert.ok(!holds(h, "cl") && !holds(h, "c4") && holds(h, "c1"), "both let go, the others kept: " + h.rig.raw.connects.map((c: Json) => c.id).join(","));
  await close();
});

// ── review R2 ────────────────────────────────────────────────────────────────────────────────────────────────────

test("a takeover written through the station's own config.json: one whose write fails changes nothing in memory, starts nothing, claims nothing; asked again it goes, and a start after agrees", { skip: process.getuid?.() === 0 ? "root writes into a read-only directory" : false }, async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  h.up = false;
  // (S's config.json a real file in a directory of its own, written as the station writes it)
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(s.rig.raw));
  const file = new ConfigFile(dir);
  let told = 0;
  file.listen(() => void told++);
  (s.connects as Json).d.config = file;
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null));
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal((file.raw().connects ?? []).some((c: Json) => c?.id === `cl@${H}`), false, "not in memory");
  assert.equal(told, 0, "no one told: no connection started");
  assert.deepEqual([claimOf(s)?.holder, claimOf(s)?.epoch], [H, 1], "nothing claimed");
  const done = await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  assert.equal(done.epoch, 2);
  assert.equal(told, 1, "told once, as it was on disk");
  const again = new ConfigFile(dir);
  assert.equal(again.raw().connects.find((c: Json) => c?.id === `cl@${H}`)?.epoch, 2, "on disk");
  await s.connects.filesWritten();
  s.restart();
  (s.connects as Json).d.config = again;
  await s.connects.refreshDirectory();
  assert.deepEqual([claimOf(s)?.holder, claimOf(s)?.epoch], [S, 2], "directory and config.json agree after a start");
  await close();
});

test("H's move to S answered lost, S's on to T done: S saying it holds it not settles nothing until H has S's whole directory; then H lets it go", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    const a = await handle(ws, from, request);
    if (request?.method === "connect.take") (h.cut.add(S).add(T), (() => { throw new Error("station unreachable"); })());
    return a;
  };
  await assert.rejects(h.connects.move("cl", S, "ws"));
  s.bus.handle = handle;
  h.up = false;
  await s.connects.move(`cl@${H}`, T, "ws");
  // (S answers `connect.holds` at once, its directory not in time: neither H's asking nor S's telling)
  let release!: () => void;
  const until = new Promise<void>((r) => (release = r));
  s.hold = { method: "connect.directory", until };
  h.hold = { method: "connect.directory", until };
  h.restart();
  h.cut.clear();
  await h.connects.settleMoving();
  assert.ok(holds(h, "cl") && h.connects.isMoving("cl"), "kept stopped, its move under way: not run beside T");
  release();
  s.hold = undefined;
  h.hold = undefined;
  await quiet();
  await h.connects.settleMoving();
  assert.ok(!holds(h, "cl") && !h.connects.isMoving("cl"), "T's claim had: let go");
  await close();
});

// ── review R3 ────────────────────────────────────────────────────────────────────────────────────────────────────

test("a let-go cut short is done at the next exchange with the very same claim: until then the move stays under way and the connect stopped, never resumed", async () => {
  const { h, s, t, close } = workspace();
  h.rig.raw.connects.push({ id: "fl", kind: "feishu", feishu: { appId: "cli_fl", appSecret: "sec" }, bind: { runtime: "claude" } });
  await fenced(h, s, t);
  await quiet();
  // (H moves `fl` to S, S's answer lost; S moves it on to T while H is down)
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    const a = await handle(ws, from, request);
    if (request?.method === "connect.take") (h.cut.add(S).add(T), (() => { throw new Error("station unreachable"); })());
    return a;
  };
  await assert.rejects(h.connects.move("fl", S, "ws"));
  s.bus.handle = handle;
  h.up = false;
  await s.connects.move(`fl@${H}`, T, "ws");
  h.restart();
  h.cut.clear();
  // (H's Feishu connect cannot be stopped the first time it is let go)
  const log: string[] = [];
  let fails = true;
  (h.connects as Json).d.feishuThreads = {
    snapshot: () => null,
    import: async () => {},
    drop: async () => {},
    pause: async (c: string) => {
      log.push(`pause ${c}`);
      if (fails) throw new Error("the socket would not close");
    },
    resume: async (c: string) => void log.push(`resume ${c}`),
  };
  await h.connects.settleMoving();
  await quiet();
  assert.ok(holds(h, "fl") && h.connects.isMoving("fl"), "kept, its move under way");
  assert.ok(!log.includes("resume fl"), "never resumed: " + log.join(","));
  assert.equal(claimOf(h) !== undefined, true);
  // (the same claim again, nothing new won: the let-go is done now)
  fails = false;
  await h.connects.settleMoving();
  await quiet();
  assert.ok(!holds(h, "fl") && !h.connects.isMoving("fl"), "let go: " + log.join(","));
  await close();
});

// ── review R4 ────────────────────────────────────────────────────────────────────────────────────────────────────

/// H moves `cl` to S, S's answer lost; S moves it on to T while H is down; H started again, cut off from no one.
async function lostThenMovedOn(h: Station, s: Station): Promise<void> {
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    const a = await handle(ws, from, request);
    if (request?.method === "connect.take") (h.cut.add(S).add(T), (() => { throw new Error("station unreachable"); })());
    return a;
  };
  await assert.rejects(h.connects.move("cl", S, "ws"));
  s.bus.handle = handle;
  h.up = false;
  await s.connects.move(`cl@${H}`, T, "ws");
}

test("a directory not written is not merged: the move stays under way; the same claim again, once it can be written, is on disk and settles it", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  await lostThenMovedOn(h, s);
  // (connects-directory.json cannot be replaced: a directory with something in it stands there)
  const file = join(h.rig.dir, "connects-directory.json");
  rmSync(file, { force: true });
  mkdirSync(join(file, "blocked"), { recursive: true });
  h.restart();
  h.cut.clear();
  await h.connects.settleMoving();
  await h.connects.settleMoving();
  await quiet();
  assert.ok(holds(h, "cl") && h.connects.isMoving("cl"), "kept stopped, its move under way");
  rmSync(file, { recursive: true, force: true });
  await quiet();
  await h.connects.settleMoving();
  await quiet();
  assert.ok(!holds(h, "cl") && !h.connects.isMoving("cl"), "let go");
  await h.connects.filesWritten();
  assert.equal(new ConnectDirectory(h.rig.dir).get("ws", { id: "cl", origin: H })?.holder, T, "T's claim on disk");
  await close();
});

test("a let-go whose config.json write fails leaves the entry in memory and the move under way, at every settling; once it can be written it is gone", { skip: process.getuid?.() === 0 ? "root writes into a read-only directory" : false }, async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  await lostThenMovedOn(h, s);
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(h.rig.raw));
  h.restart();
  const file = new ConfigFile(dir);
  (h.connects as Json).d.config = file;
  h.cut.clear();
  chmodSync(dir, 0o500);
  try {
    await h.connects.settleMoving();
    await h.connects.settleMoving();
    await quiet();
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.ok(file.raw().connects.some((c: Json) => c?.id === "cl") && h.connects.isMoving("cl"), "kept in memory, its move under way");
  assert.ok(new ConfigFile(dir).raw().connects.some((c: Json) => c?.id === "cl"), "on disk as it was");
  await quiet();
  await h.connects.settleMoving();
  await quiet();
  assert.ok(!file.raw().connects.some((c: Json) => c?.id === "cl") && !h.connects.isMoving("cl"), "let go");
  assert.ok(!new ConfigFile(dir).raw().connects.some((c: Json) => c?.id === "cl"), "gone from disk");
  await close();
});

// ── review R5 ────────────────────────────────────────────────────────────────────────────────────────────────────

test("a takeover whose config.json is written but whose directory is not still takes the connect over whole: its claim told, its threads routed, the directory written with the next change", async () => {
  const { h, s, t, close } = workspace();
  await fenced(h, s, t);
  await quiet();
  // (a chat of `cl` on T, its thread to be routed there)
  const session = t.rig.store.db.prepare(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES (?,'cl@${H}','thread','claude','cc','.',?,0,0,?)`);
  session.run("k1", "tok1", "ws");
  const th = t.rig.store.openThread("slack:T1", "C1", "1.0", null, null);
  t.rig.store.joinThread(th.id, "k1", `cl@${H}`);
  h.up = false;
  // (S's connects-directory.json cannot be replaced: a directory with something in it stands there)
  const file = join(s.rig.dir, "connects-directory.json");
  await s.connects.filesWritten();
  rmSync(file, { force: true });
  mkdirSync(join(file, "blocked"), { recursive: true });
  const done = await s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null);
  assert.deepEqual([done.id, done.epoch, done.routed], [`cl@${H}`, 2, 1], "taken over, its thread routed");
  assert.equal(s.rig.store.connectThreadStation(`cl@${H}`, "C1", "1.0"), T);
  await quiet();
  assert.deepEqual([claimOf(t)?.holder, claimOf(t)?.epoch], [S, 2], "its claim told");
  await assert.rejects(s.connects.takeover("ws", { id: "cl", origin: H, kind: "slack", credentials }, null), (e: Json) => e.status === 409, "asked again: it runs here");
  rmSync(file, { recursive: true, force: true });
  s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`).name = "renamed";
  await s.connects.refreshDirectory();
  await s.connects.filesWritten();
  assert.equal(new ConnectDirectory(s.rig.dir).get("ws", { id: "cl", origin: H })?.holder, S, "on disk with the next change");
  await close();
});

test("weixin connect directory claim matches Pion fingerprint vector, strips secrets, and refuses takeover", async () => {
  const own = { token: "wx-secret-token", botId: "bot-1@im.bot", userId: "owner@im.wechat", bindingId: "wxreg_1", botName: "MyWeChat" };
  const fp = fingerprint("weixin", own);
  assert.equal(fp, "a37f1756b8d4297658fe4862061a7b4acdb1716783bfee483d3226f488aafea3");
  const entry = { id: "wx1", kind: "weixin", mode: "multi-session", weixin: own, bind: { runtime: "claude" } };
  const claim = claimOfEntry(entry, { id: "wx1", origin: H }, "ws", H, 1, fp);
  assert.equal(claim.kind, "weixin");
  assert.equal(claim.name, "MyWeChat");
  assert.equal(claim.fingerprint, fp);
  const rawClaim = JSON.stringify(claim);
  for (const secret of ["wx-secret-token", "bot-1@im.bot", "owner@im.wechat", "wxreg_1"]) {
    assert.equal(rawClaim.includes(secret), false, `claim must not contain ${secret}`);
  }
  const shown = shownClaim(claim, H);
  assert.equal("fingerprint" in shown, false);
  assert.equal("claimHash" in shown, false);
  const rawShown = JSON.stringify(shown);
  assert.equal(rawShown.includes(fp!), false);

  const { h, s, t, close } = workspace();
  h.rig.raw.connects.push(entry);
  await fenced(h, s, t);
  await quiet();
  h.up = false;
  await assert.rejects(
    s.connects.takeover("ws", { id: "wx1", origin: H, kind: "weixin", credentials: own }, null),
    (e: Json) => e.status === 400 && /not taken over yet/.test(e.message),
  );
  await close();
});

test("connect directory allowlist accepts up to 512 unique stations and truncates past 512", () => {
  const list512 = Array.from({ length: 512 }, (_, i) => `st-${i}`);
  const list513 = [...list512, "st-512"];
  const base = { known: { id: "cl", origin: H }, workspace: "ws", kind: "slack", fingerprint: "f0e1", name: "cl", botImage: null, team: null, mode: "multi-session", holder: H, epoch: 1, removed: false };

  const c512 = claimIn(sealed({ ...base, allowlist: list512 }));
  assert.ok(c512 !== null);
  assert.equal(c512.allowlist.length, 512);
  assert.equal(c512.allowlist[0], "st-0");
  assert.equal(c512.allowlist[511], "st-511");

  const c513 = claimIn(sealed({ ...base, allowlist: list513 }));
  assert.ok(c513 !== null);
  assert.equal(c513.allowlist.length, 512);
  assert.equal(c513.allowlist[511], "st-511");

  const ce512 = claimOfEntry({ id: "cl", kind: "slack", stations: list512 }, { id: "cl", origin: H }, "ws", H, 1, null);
  assert.equal(ce512.allowlist.length, 512);
  const ce513 = claimOfEntry({ id: "cl", kind: "slack", stations: list513 }, { id: "cl", origin: H }, "ws", H, 1, null);
  assert.equal(ce513.allowlist.length, 512);
  assert.equal(ce513.allowlist[511], "st-511");
});

test("telegram connect directory claim matches Pion fingerprint vector (its bot's id, not its token), strips secrets, and refuses takeover", async () => {
  const own = { botToken: "123456:tg-secret-token", botId: "123456", username: "my_bot", botName: "My Bot", users: [{ id: "987654321", name: "Alice" }] };
  const fp = fingerprint("telegram", own);
  assert.equal(fp, "71342c8508b7873efd157dfd355d133552f60a364226c24e2eda5a382c3741f7");
  // a new token for the same bot is the same connect
  assert.equal(fingerprint("telegram", { ...own, botToken: "123456:another" }), fp);
  assert.equal(fingerprint("telegram", { botToken: "123456:tg-secret-token" }), null);
  const entry = { id: "tg1", kind: "telegram", mode: "multi-session", telegram: own, bind: { runtime: "claude" } };
  const claim = claimOfEntry(entry, { id: "tg1", origin: H }, "ws", H, 1, fp);
  assert.equal(claim.kind, "telegram");
  assert.equal(claim.name, "My Bot");
  assert.equal(claim.fingerprint, fp);
  const rawClaim = JSON.stringify(claim);
  for (const secret of ["tg-secret-token", "987654321", "Alice"]) assert.equal(rawClaim.includes(secret), false, `claim must not contain ${secret}`);
  const shown = shownClaim(claim, H);
  assert.equal("fingerprint" in shown, false);
  assert.equal(JSON.stringify(shown).includes(fp!), false);

  const { h, s, t, close } = workspace();
  h.rig.raw.connects.push(entry);
  await fenced(h, s, t);
  await quiet();
  h.up = false;
  await assert.rejects(
    s.connects.takeover("ws", { id: "tg1", origin: H, kind: "telegram", credentials: own }, null),
    (e: Json) => e.status === 400 && /not taken over yet/.test(e.message),
  );
  await close();
});
