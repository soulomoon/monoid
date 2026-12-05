// A person's Git commit identity (`user.name` and `user.email`) carried per workspace by their own devices
// (src/views/git-identity.ts) to that workspace's stations only, over the station's `/git-identities` routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import type { Inner } from "../src/core.ts";
import { parseCall } from "../src/core/calls.ts";
import { handlers } from "../src/core/execute.ts";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { computed } from "../src/reactive.ts";
import { type GitIdentityViews, install } from "../src/views/git-identity.ts";

holdLanguage();

const stationClock = { now: 10_000 };

type Stored = { gitName: string | null; gitEmail: string | null; updatedAt: number };
type Rig = {
  address: string;
  name: string;
  /// Keyed by `${workspace}:${sub}` (or shared across two workspace addresses pointing to the same physical station).
  kept: Map<string, Stored>;
  before?: boolean;
  readOnly?: boolean;
  failOnce?: string;
};

const rig = (address: string, name: string, more: Partial<Rig> = {}): Rig => ({
  address,
  name,
  kept: more.kept ?? new Map(),
  ...more,
});

function device(
  rigs: Rig[],
  owners: Record<string, string>,
  opts: {
    accounts?: { sub: string; email: string; name: string; picture: string }[];
    localClockOffsetMs?: number;
    roles?: Record<string, string>;
  } = {},
) {
  const accounts = opts.accounts ?? [{ sub: "me", email: "lin@example.com", name: "Lin", picture: "" }];
  const clockOffset = opts.localClockOffsetMs ?? 0;
  const records = new Map<string, unknown>();
  const up = new Set(rigs.map((s) => s.address));
  const queue: Effect.Effect<unknown, unknown>[] = [];
  const asked: string[] = [];
  let puts = 0;
  const also: {
    read: (a: string) => Effect.Effect<void, CoreError>;
    event: (a: string, n: string, d: unknown) => void;
    resumed: (a: string) => Effect.Effect<void, CoreError>;
  }[] = [];

  const inner = {
    provider: { kind: "stillfail" },
    data: {
      record: (t: string, k: string) => records.get(`${t}:${k}`),
      put: (t: string, k: string, v: unknown) => {
        puts += 1;
        records.set(`${t}:${k}`, v);
      },
      shared: (topic: { workspace: string }) => ({
        role: opts.roles?.[topic.workspace] ?? "owner",
        stations: rigs
          .filter((s) => s.address.startsWith(`${topic.workspace}/`))
          .map((s) => ({ id: s.address.split("/")[1], name: s.name })),
      }),
    },
    stations: {
      also,
      link: (a: string) => ({ addr: { toString: () => a } }),
      reachable: (a: string) => up.has(a),
      requests: {
        call: (addr: { toString(): string }, method: string, path: string, body: { gitName?: string | null; gitEmail?: string | null } | null) =>
          Effect.suspend((): Effect.Effect<unknown, CoreError> => {
            const s = rigs.find((x) => x.address === addr.toString())!;
            const ws = s.address.split("/")[0]!;
            const sub = owners[ws]!;
            const email = accounts.find((a) => a.sub === sub)?.email ?? `${sub}@example.com`;
            const storeKey = `${ws}:${sub}`;
            asked.push(`${method} ${s.address}`);
            assert.equal(path, "/git-identities");
            if (!up.has(s.address)) return Effect.fail(new CoreError("offline", "not reached"));
            if (s.failOnce) {
              const msg = s.failOnce;
              s.failOnce = undefined;
              return Effect.fail(new CoreError("http_502", msg, 502));
            }
            if (s.before) return Effect.fail(new CoreError("http_404", "no route GET /git-identities", 404));
            if (method === "GET") {
              const cur = s.kept.get(storeKey);
              return Effect.succeed({
                workspace: ws,
                members: cur ? [{ email, ...cur }] : [],
                me: cur ? { email, ...cur } : { email, gitName: null, gitEmail: null, updatedAt: null },
              });
            }
            if (s.readOnly) return Effect.fail(new CoreError("http_403", "read-only", 403));
            if (method === "DELETE") {
              const removed = s.kept.delete(storeKey);
              return Effect.succeed({ workspace: ws, email, removed });
            }
            const next: Stored = {
              gitName: body?.gitName ?? null,
              gitEmail: body?.gitEmail ?? null,
              updatedAt: ++stationClock.now,
            };
            s.kept.set(storeKey, next);
            return Effect.succeed({ workspace: ws, member: { email, ...next } });
          }),
      },
    },
    scheduler: { enqueue: (_l: string, _k: string, _p: number, e: Effect.Effect<unknown, unknown>) => void queue.push(e) },
    workspaces: { owner: (ws: string) => owners[ws] ?? null, owned: () => Object.entries(owners) },
    accounts: { list: () => accounts },
    host: { nowMs: () => stationClock.now + clockOffset },
  } as unknown as Inner;

  const views: GitIdentityViews = install(inner);
  (inner as { gitIdentity: GitIdentityViews }).gitIdentity = views;
  const settle = async () => {
    while (queue.length > 0) await Effect.runPromise(Effect.ignore(queue.shift()!));
  };

  return {
    views,
    asked,
    up,
    puts: () => puts,
    resetPuts: () => {
      puts = 0;
    },
    shown: (ws = "w1") => views.shown(ws),
    read: async (s: Rig) => (await Effect.runPromise(also[0]!.read(s.address)), await settle()),
    resumed: async (s: Rig) => (up.add(s.address), await Effect.runPromise(also[0]!.resumed(s.address)), await settle()),
    firstShow: async (ws = "w1") => (views.firstShow(ws), await settle()),
    setMine: async (workspace: string, params: object) => {
      const done = await Effect.runPromise(
        Effect.result(handlers.gitIdentity!(inner, parseCall("gitIdentity.setMine", { workspace, ...params }), (() => {}) as never, ["c", 1] as never, null as never)),
      );
      await settle();
      return done;
    },
    clearMine: async (workspace = "w1") => {
      const done = await Effect.runPromise(
        Effect.result(handlers.gitIdentity!(inner, parseCall("gitIdentity.clearMine", { workspace }), (() => {}) as never, ["c", 1] as never, null as never)),
      );
      await settle();
      return done;
    },
    retry: async (workspace = "w1") => {
      const done = await Effect.runPromise(
        Effect.result(handlers.gitIdentity!(inner, parseCall("gitIdentity.retry", { workspace }), (() => {}) as never, ["c", 1] as never, null as never)),
      );
      await settle();
      return done;
    },
  };
}

test("one person in two workspaces keeps distinct identities (including on a shared physical station) and syncs only within that workspace", async () => {
  // One physical station `sharedStore` serves both `w_company` and `w_personal`!
  const sharedStore = new Map<string, Stored>();
  const coSt1 = rig("w_company/s1", "Office Mac", { kept: sharedStore });
  const coSt2 = rig("w_company/s2", "Build Linux");
  const homeSt1 = rig("w_personal/s1", "Office Mac", { kept: sharedStore });
  const homeSt2 = rig("w_personal/s3", "Home Box");

  const d = device([coSt1, coSt2, homeSt1, homeSt2], { w_company: "me", w_personal: "me" });

  // Setting company identity writes ONLY to w_company stations, never touching w_personal.
  assert.equal((await d.setMine("w_company", { gitName: "Lin (Acme)", gitEmail: "lin@acme.com" }))._tag, "Success");
  assert.deepEqual([d.shown("w_company").gitName, d.shown("w_company").gitEmail], ["Lin (Acme)", "lin@acme.com"]);
  assert.deepEqual([d.shown("w_personal").gitName, d.shown("w_personal").gitEmail], ["", ""]);
  assert.equal(coSt1.kept.get("w_company:me")?.gitEmail, "lin@acme.com");
  assert.equal(coSt2.kept.get("w_company:me")?.gitEmail, "lin@acme.com");
  assert.equal(homeSt1.kept.get("w_personal:me"), undefined);
  assert.equal(homeSt2.kept.get("w_personal:me"), undefined);

  // Setting personal identity writes ONLY to w_personal stations; company identity stays intact even on the shared station.
  assert.equal((await d.setMine("w_personal", { gitName: "Lin", gitEmail: "lin@personal.dev" }))._tag, "Success");
  assert.deepEqual([d.shown("w_personal").gitName, d.shown("w_personal").gitEmail], ["Lin", "lin@personal.dev"]);
  assert.deepEqual([d.shown("w_company").gitName, d.shown("w_company").gitEmail], ["Lin (Acme)", "lin@acme.com"]);
  assert.equal(sharedStore.get("w_company:me")?.gitEmail, "lin@acme.com");
  assert.equal(sharedStore.get("w_personal:me")?.gitEmail, "lin@personal.dev");
  assert.equal(homeSt2.kept.get("w_personal:me")?.gitEmail, "lin@personal.dev");

  // Clearing w_company does not affect w_personal.
  await d.clearMine("w_company");
  assert.deepEqual([d.shown("w_company").gitName, d.shown("w_company").gitEmail], ["", ""]);
  assert.deepEqual([d.shown("w_personal").gitName, d.shown("w_personal").gitEmail], ["Lin", "lin@personal.dev"]);
  assert.equal(sharedStore.get("w_company:me"), undefined);
  assert.equal(sharedStore.get("w_personal:me")?.gitEmail, "lin@personal.dev");
});

test("set reaches every station in the workspace, offline stations receive it on reconnect, and converged resumed sends zero requests", async () => {
  const [a, b, otherWs] = [rig("w1/a", "Willow"), rig("w1/b", "Maple"), rig("w2/c", "Cedar")];
  const d = device([a, b, otherWs], { w1: "me", w2: "me" });

  const reactiveName = computed(() => d.shown("w1").gitName);
  assert.equal(reactiveName.get(), "");

  // Station b is offline when user saves
  d.up.delete("w1/b");
  const saved = await d.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.equal(saved._tag, "Success");
  assert.equal(reactiveName.get(), "Lin");
  assert.deepEqual([a.kept.get("w1:me")?.gitName, a.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);
  assert.equal(b.kept.size, 0);
  assert.equal(otherWs.kept.size, 0, "other workspace must not be touched");

  // Station b comes online later -> gets it on resumed
  await d.resumed(b);
  assert.deepEqual([b.kept.get("w1:me")?.gitName, b.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);

  // Once everything in w1 has converged, resumed issues ZERO requests
  const askedBefore = d.asked.length;
  for (const s of [a, b]) await d.resumed(s);
  assert.equal(d.asked.length, askedBefore, "converged stations must not be re-read on resumed");

  // Clear propagates DELETE to online stations and offline stations on reconnect
  d.up.delete("w1/b");
  const cleared = await d.clearMine("w1");
  assert.equal(cleared._tag, "Success");
  assert.deepEqual([d.shown("w1").gitName, d.shown("w1").gitEmail], ["", ""]);
  assert.equal(a.kept.size, 0);
  assert.equal(b.kept.size, 1);
  await d.resumed(b);
  assert.equal(b.kept.size, 0);
});

test("clear on device B is never undone when device A reconnects, opens link, or shows page", async () => {
  const a = rig("w1/a", "Willow");
  const devA = device([a], { w1: "me" });
  const devB = device([a], { w1: "me" });

  await devA.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
  await devB.read(a);
  assert.equal(devB.shown("w1").gitName, "Lin");

  await devB.clearMine("w1");
  assert.equal(a.kept.size, 0);
  assert.equal(devB.shown("w1").gitName, "");

  const beforeResumed = devA.asked.length;
  await devA.resumed(a);
  assert.equal(devA.asked.length, beforeResumed);
  assert.equal(a.kept.size, 0);

  await devA.read(a);
  assert.equal(a.kept.size, 0, "device A must not resurrect cleared identity on link open");
  assert.deepEqual([devA.shown("w1").gitName, devA.shown("w1").gitEmail], ["", ""]);

  await devA.firstShow("w1");
  assert.equal(a.kept.size, 0, "device A must not resurrect cleared identity on firstShow");
  assert.deepEqual([devA.shown("w1").gitName, devA.shown("w1").gitEmail], ["", ""]);
});

test("new device reading an older station before a newer station adopts the newer one and converges the older station", async () => {
  const oldSt = rig("w1/a", "Willow");
  const newSt = rig("w1/b", "Maple");
  oldSt.kept.set("w1:me", { gitName: "Old Name", gitEmail: "old@example.com", updatedAt: 1000 });
  newSt.kept.set("w1:me", { gitName: "New Name", gitEmail: "new@example.com", updatedAt: 2000 });

  const fresh = device([oldSt, newSt], { w1: "me" });
  await fresh.read(oldSt);
  assert.equal(fresh.shown("w1").gitName, "New Name", "reading oldSt triggers check of newSt and adopts New Name");
  assert.equal(newSt.kept.get("w1:me")?.gitName, "New Name", "old station value must never overwrite newer station");
  assert.equal(oldSt.kept.get("w1:me")?.gitName, "New Name", "older station converges to newest station value");
});

test("two devices editing with a skewed local clock: station updatedAt wins, never local clock", async () => {
  const a = rig("w1/a", "Willow");
  const fastDev = device([a], { w1: "me" }, { localClockOffsetMs: 600_000 });
  const normalDev = device([a], { w1: "me" }, { localClockOffsetMs: 0 });

  await fastDev.setMine("w1", { gitName: "FastClock", gitEmail: "fast@example.com" });
  assert.equal(a.kept.get("w1:me")?.gitName, "FastClock");

  await normalDev.read(a);
  await normalDev.setMine("w1", { gitName: "LaterEdit", gitEmail: "later@example.com" });
  assert.equal(a.kept.get("w1:me")?.gitName, "LaterEdit");

  await fastDev.read(a);
  assert.equal(fastDev.shown("w1").gitName, "LaterEdit");
  assert.equal(a.kept.get("w1:me")?.gitName, "LaterEdit");
});

test("two devices editing with one offline: newer online station write is adopted instead of overwritten by stale offline edit", async () => {
  const [stA, stB] = [rig("w1/a", "Willow"), rig("w1/b", "Maple")];
  const devA = device([stA, stB], { w1: "me" });
  const devB = device([stA, stB], { w1: "me" });

  await devA.setMine("w1", { gitName: "V1", gitEmail: "v1@example.com" });
  await devB.read(stA);
  await devB.read(stB);

  devA.up.delete("w1/a");
  devA.up.delete("w1/b");
  await devA.setMine("w1", { gitName: "A-offline", gitEmail: "a@example.com" });

  devB.up.delete("w1/a");
  await devB.setMine("w1", { gitName: "B-newer", gitEmail: "b@example.com" });
  assert.equal(stB.kept.get("w1:me")?.gitName, "B-newer");

  devA.up.add("w1/a");
  await devA.resumed(stB);
  assert.equal(stB.kept.get("w1:me")?.gitName, "B-newer", "stale offline edit must not clobber newer station write");
  assert.equal(devA.shown("w1").gitName, "B-newer");
  assert.equal(stA.kept.get("w1:me")?.gitName, "B-newer", "stA converges to B-newer");
});

test("older stations (404) are skipped and named in outdated; upgrading preserves and delivers Lin; firstShow runs once without timers", async () => {
  const [fresh, old] = [rig("w1/a", "Willow"), rig("w1/b", "Maple", { before: true })];
  const d = device([fresh, old], { w1: "me" });

  await d.firstShow("w1");
  assert.deepEqual(d.shown("w1").outdated, ["Maple"]);
  assert.equal(d.shown("w1").error, "");

  const countAfterFirst = d.asked.length;
  await d.firstShow("w1");
  assert.equal(d.asked.length, countAfterFirst);

  assert.equal((await d.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" }))._tag, "Success");
  assert.equal(fresh.kept.get("w1:me")?.gitName, "Lin");
  assert.deepEqual(d.shown("w1").outdated, ["Maple"]);
  assert.equal(d.shown("w1").error, "");

  const beforeResume = d.asked.length;
  for (const s of [fresh, old]) await d.resumed(s);
  assert.equal(d.asked.length, beforeResume);

  // Station upgrades and opens a fresh link (`read`) -> outdated clears, Lin is preserved, and Maple receives Lin.
  old.before = false;
  await d.read(old);
  assert.deepEqual(d.shown("w1").outdated, []);
  assert.deepEqual([d.shown("w1").gitName, d.shown("w1").gitEmail], ["Lin", "lin@example.com"]);
  assert.deepEqual([old.kept.get("w1:me")?.gitName, old.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);
  assert.deepEqual([fresh.kept.get("w1:me")?.gitName, fresh.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);

  const afterUpgrade = d.asked.length;
  for (const s of [fresh, old]) await d.resumed(s);
  assert.equal(d.asked.length, afterUpgrade);
});

test("saving with 0 stations or only outdated (404) stations keeps the edit pending and carries it when a station joins or upgrades", async () => {
  // 1. 0 stations in workspace
  const rigs0: Rig[] = [];
  const d0 = device(rigs0, { w1: "me" });
  assert.equal((await d0.setMine("w1", { gitName: "Lin Zero", gitEmail: "zero@example.com" }))._tag, "Success");
  assert.deepEqual([d0.shown("w1").gitName, d0.shown("w1").gitEmail], ["Lin Zero", "zero@example.com"]);

  const joined = rig("w1/s1", "Birch");
  rigs0.push(joined);
  d0.up.add(joined.address);
  await d0.read(joined);
  assert.deepEqual([joined.kept.get("w1:me")?.gitName, joined.kept.get("w1:me")?.gitEmail], ["Lin Zero", "zero@example.com"]);
  assert.deepEqual([d0.shown("w1").gitName, d0.shown("w1").gitEmail], ["Lin Zero", "zero@example.com"]);

  // 2. Only already-known outdated (404) station
  const onlyOld = rig("w1/old", "Maple", { before: true });
  const dOld = device([onlyOld], { w1: "me" });
  await dOld.firstShow("w1");
  assert.deepEqual(dOld.shown("w1").outdated, ["Maple"]);

  assert.equal((await dOld.setMine("w1", { gitName: "Lin Old", gitEmail: "old@example.com" }))._tag, "Success");
  assert.deepEqual([dOld.shown("w1").gitName, dOld.shown("w1").gitEmail], ["Lin Old", "old@example.com"]);
  assert.deepEqual(dOld.shown("w1").outdated, ["Maple"]);

  onlyOld.before = false;
  await dOld.read(onlyOld);
  assert.deepEqual(dOld.shown("w1").outdated, []);
  assert.deepEqual([onlyOld.kept.get("w1:me")?.gitName, onlyOld.kept.get("w1:me")?.gitEmail], ["Lin Old", "old@example.com"]);
  assert.deepEqual([dOld.shown("w1").gitName, dOld.shown("w1").gitEmail], ["Lin Old", "old@example.com"]);

  // 3. Only station newly discovered as 404 during the save itself
  const newlyOld = rig("w1/old2", "Cedar", { before: true });
  const dNew = device([newlyOld], { w1: "me" });
  assert.equal((await dNew.setMine("w1", { gitName: "Lin Fresh", gitEmail: "fresh@example.com" }))._tag, "Success");
  assert.deepEqual([dNew.shown("w1").gitName, dNew.shown("w1").gitEmail], ["Lin Fresh", "fresh@example.com"]);
  assert.deepEqual(dNew.shown("w1").outdated, ["Cedar"]);

  newlyOld.before = false;
  await dNew.read(newlyOld);
  assert.deepEqual(dNew.shown("w1").outdated, []);
  assert.deepEqual([newlyOld.kept.get("w1:me")?.gitName, newlyOld.kept.get("w1:me")?.gitEmail], ["Lin Fresh", "fresh@example.com"]);
});

test("read-only viewers cannot edit via setMine/clearMine and station 403 is never silently swallowed", async () => {
  // 1. Client knows role is viewer -> setMine and clearMine fail immediately with 403
  const st = rig("w1/a", "Willow", { readOnly: true });
  const dViewer = device([st], { w1: "me" }, { roles: { w1: "viewer" } });
  const setRes = await dViewer.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.equal(setRes._tag, "Failure");
  assert.equal(setRes.failure.status, 403);
  const clearRes = await dViewer.clearMine("w1");
  assert.equal(clearRes._tag, "Failure");
  assert.equal(clearRes.failure.status, 403);
  assert.equal(st.kept.size, 0);

  // 2. Server returns 403 unexpectedly (e.g. demoted to viewer on server before workspace topic updated) -> error surfaced, edit reverted
  const st403 = rig("w1/b", "Maple", { readOnly: true });
  const dStaleRole = device([st403], { w1: "me" }, { roles: { w1: "member" } });
  await dStaleRole.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.match(dStaleRole.shown("w1").error, /read-only/);
  assert.deepEqual([dStaleRole.shown("w1").gitName, dStaleRole.shown("w1").gitEmail], ["", ""]);
  assert.equal(st403.kept.size, 0);
});

test("newly joined station receives the workspace's saved identity and converges cleanly", async () => {
  const existing = rig("w1/a", "Willow");
  const rigs = [existing];
  const d = device(rigs, { w1: "me" });

  await d.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.deepEqual([existing.kept.get("w1:me")?.gitName, existing.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);

  const joined = rig("w1/b", "Birch");
  rigs.push(joined);
  d.up.add(joined.address);
  await d.read(joined);
  assert.deepEqual([joined.kept.get("w1:me")?.gitName, joined.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);

  const joined2 = rig("w1/c", "Cedar");
  rigs.push(joined2);
  await d.resumed(joined2);
  assert.deepEqual([joined2.kept.get("w1:me")?.gitName, joined2.kept.get("w1:me")?.gitEmail], ["Lin", "lin@example.com"]);

  const before = d.asked.length;
  for (const s of rigs) await d.resumed(s);
  assert.equal(d.asked.length, before);
});

test("partial clear on one device reaching only some stations converges without flip-flop", async () => {
  {
    const [st1, st2] = [rig("w1/a", "Willow"), rig("w1/b", "Maple")];
    const devA = device([st1, st2], { w1: "me" });
    const devB = device([st1, st2], { w1: "me" });

    await devA.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
    await devB.read(st1);
    await devB.read(st2);

    devB.up.delete(st2.address);
    await devB.clearMine("w1");
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.get("w1:me")?.gitName, "Lin");

    devA.up.delete(st2.address);
    await devA.read(st1);
    assert.deepEqual([devA.shown("w1").gitName, devA.shown("w1").gitEmail], ["", ""]);

    await devA.resumed(st2);
    assert.equal(st2.kept.size, 0);
    assert.equal(st1.kept.size, 0);

    await devB.resumed(st2);
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.size, 0);

    const aBefore = devA.asked.length;
    const bBefore = devB.asked.length;
    await devA.read(st1);
    await devA.read(st2);
    await devB.read(st1);
    await devB.read(st2);
    const writes = [...devA.asked.slice(aBefore), ...devB.asked.slice(bBefore)].filter((x) => !x.startsWith("GET "));
    assert.deepEqual(writes, [], "no PUT or DELETE flip-flop once every station is reached");
  }

  {
    const [st1, st2] = [rig("w1/a", "Willow"), rig("w1/b", "Maple")];
    const devA = device([st1, st2], { w1: "me" });
    const devB = device([st1, st2], { w1: "me" });

    await devA.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
    await devB.read(st1);
    await devB.read(st2);

    devB.up.delete(st2.address);
    await devB.clearMine("w1");

    await devA.read(st2);
    await devA.read(st1);
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.size, 0);

    await devB.resumed(st2);
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.size, 0);
  }
});

test("batches workspace write once and touches marks once on setMine across multiple stations", async () => {
  const [a, b, c] = [rig("w1/a", "Willow"), rig("w1/b", "Maple"), rig("w1/c", "Cedar")];
  const d = device([a, b, c], { w1: "me" });
  d.up.clear();
  let recomputes = 0;
  const view = computed(() => {
    recomputes += 1;
    return d.shown("w1").gitName;
  });
  assert.equal(view.get(), "");
  recomputes = 0;
  d.resetPuts();

  await d.setMine("w1", { gitName: "Batched", gitEmail: "batched@example.com" });
  assert.equal(d.puts(), 1, "one SQLite put per workspace regardless of station count");
  assert.equal(view.get(), "Batched");
  assert.equal(recomputes, 1, "view recomputes once, not once per station");
});

test("transient sync error surfaces in shown().error and retry clears it and completes sync", async () => {
  const a = rig("w1/a", "Willow", { failOnce: "gateway timeout while reaching station" });
  const d = device([a], { w1: "me" });

  await d.setMine("w1", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.equal(d.shown("w1").error, "gateway timeout while reaching station");
  assert.equal(a.kept.size, 0);

  await d.retry("w1");
  assert.equal(d.shown("w1").error, "");
  assert.equal(a.kept.get("w1:me")?.gitName, "Lin");
});

test("validates name, email (including Unicode whitespace), and empty inputs with clear messages", async () => {
  const a = rig("w1/a", "Willow");
  const d = device([a], { w1: "me" });

  const empty = await d.setMine("w1", { gitName: "   ", gitEmail: "" });
  assert.equal(empty._tag, "Failure");
  assert.match(empty.failure.message, /请至少填写 Git 姓名或 Git 邮箱/);

  const badName = await d.setMine("w1", { gitName: "a".repeat(257), gitEmail: "lin@example.com" });
  assert.equal(badName._tag, "Failure");
  assert.match(badName.failure.message, /256/);

  const newlineName = await d.setMine("w1", { gitName: "Lin\nDev", gitEmail: "lin@example.com" });
  assert.equal(newlineName._tag, "Failure");
  assert.match(newlineName.failure.message, /单行/);

  const badEmailNbsp = await d.setMine("w1", { gitName: "Lin", gitEmail: "lin\u00A0@example.com" });
  assert.equal(badEmailNbsp._tag, "Failure");
  assert.equal(badEmailNbsp.failure.message, "请填写 name@example.com 这样的邮箱");

  const badEmailFullwidth = await d.setMine("w1", { gitName: "Lin", gitEmail: "lin@exam\u3000ple.com" });
  assert.equal(badEmailFullwidth._tag, "Failure");
  assert.equal(badEmailFullwidth.failure.message, "请填写 name@example.com 这样的邮箱");

  const trimmedOk = await d.setMine("w1", { gitName: "\u3000Lin\u00A0", gitEmail: "\u00A0lin@example.com\u3000" });
  assert.equal(trimmedOk._tag, "Success");
  assert.deepEqual([d.shown("w1").gitName, d.shown("w1").gitEmail], ["Lin", "lin@example.com"]);
});
