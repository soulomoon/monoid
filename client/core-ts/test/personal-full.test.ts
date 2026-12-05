// A station keeping as many of a person's locks as it keeps refuses a new one (station/src/mesh/person-chains.ts
// `CHAINS_A_PERSON`, `person_full`), never letting one it keeps go for it: the core says so with the station and the step
// its owner takes there, never a lock at odds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { t } from "../src/i18n.ts";
import { personalStations } from "../src/views/lock.ts";
import { Status, base, started, stationReplies } from "./station-fixture.ts";

test("a station keeping as many of the person's locks as it keeps: a lock brought is refused `person_full`, naming the station and the account for `lock reset --person`", async () => {
  const s = await started({
    ...base(),
    "GET /lock/person": { chains: [] },
    "POST /lock/person": new Status(409, { error: "this station keeps as many locks of this person's as it keeps", code: "person_full" }),
    "GET /v1/me/personal-lock": { entries: [] },
  }, 0, undefined, (x) => {
    x.cloud.also = { stations: [{ id: "st", name: "studio", online: true, last_seen: Math.floor(x.host.nowMs() / 1000) }] };
  });
  try {
    await s.host.time.pass(500, 10);
    const sub = s.core.inner.workspaces.owner("ws")!;
    const stations = personalStations(s.core.inner);
    // (what is brought is the station's to judge: here it refuses whatever comes)
    const chain = [{ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1, kind: "genesis", body: {}, sig: { key: "k", alg: "Ed25519", sig: "s" } }] as never;
    let out: { code: string; message: string } | null = null;
    s.core.inner.runner.fork(Effect.match(Effect.flatMap(stations.bring(sub, chain), (r) => (typeof r === "object" && r !== null ? r.later : Effect.succeed(r))), { onSuccess: () => void (out = { code: "", message: "" }), onFailure: (e) => void (out = { code: e.code, message: e.message }) }));
    await s.host.time.passUntil(60_000, () => out !== null);
    const o = out as { code: string; message: string } | null;
    assert.equal(o?.code, "person_full");
    assert.equal(o?.message, t("core-misc.personal.full", { station: "studio", account: sub }));
    // Any other refusal is a lock at odds, as the station said it.
    let other: string | null = null;
    stationReplies(s.host, (req) => (req.method === "POST" && req.url.endsWith("/lock/person") ? new Status(409, { error: "at odds" }) : undefined));
    s.core.inner.runner.fork(Effect.match(stations.bring(sub, chain), { onSuccess: () => void (other = ""), onFailure: (e) => void (other = e.code) }));
    await s.host.time.passUntil(60_000, () => other !== null);
    assert.equal(other, "lock_refused");
  } finally {
    s.core.close();
  }
});
