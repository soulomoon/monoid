// The console's reads timed at scale (not run with the tests: `node test/run.ts test/admin-bench.ts`), the same seed
// and the same calls on any build: what each answer took (median of RUNS, ms) and weighed (KB), printed as JSON on a
// line of its own (`BENCH {...}`). A call the build does not serve is said as its status.
import test from "node:test";
import { harness } from "./harness.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const RUNS = 9;
const SPEC = { users: 1000, workspaces: 500, codes: 500, pending: 50, feedback: 200, seed: 3 };
const RELAYS = 10;
const SAMPLES = 10_080;

function relayStream(now: number, seed: number) {
  let x = seed;
  const random = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const out: { at: number; load: Record<string, number> }[] = [];
  const c = { sent: 0, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 0, disconnects: 0 };
  for (let i = SAMPLES - 1; i >= 0; i--) {
    const rate = 1000 + Math.floor(random() * 100_000);
    c.sent += rate * 60;
    c.recv += Math.floor(rate * 21);
    c.packets += Math.floor(rate / 10);
    c.dropped += Math.floor(random() * 10);
    c.frames += Math.floor(rate / 10);
    c.accepts += 3;
    c.disconnects = Math.max(0, c.accepts - 40);
    out.push({ at: now - i * 60, load: { ...c, rx: c.sent * 1.1, tx: c.recv * 1.1, load1: 0.5, time: now - i * 60 - 2 } });
  }
  return out;
}

test("the console's reads at scale", { timeout: 1_800_000 }, async () => {
  const h = await harness({ changelogCacheSeconds: 30 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const loads = await h.object("RELAY_LOAD", "primary");
    await directory.seedScale(SPEC);
    const now = h.now();
    const urls = Array.from({ length: RELAYS }, (_, i) => `https://r${i}.relay.example`);
    for (const [i, url] of urls.entries()) {
      const samples = relayStream(now, 7 + i);
      for (let k = 0; k < samples.length; k += 2500) await loads.writeSamples(url, samples.slice(k, k + 2500));
      // (put on the cloud's list, as its operator does)
      const put = await h.fetch("/v1/admin/relays/put", { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ url, name: `r${i}` }) });
      if (put.status !== 200) throw new Error(`relay put ${put.status}`);
    }
    const tokens = await h.login("alice");
    const session = h.as(tokens, "admin");
    // An admin key (read) for the rest, each group of calls from an address of its own (its requests a minute, login.ts
    // API_KEY_RATE); the operator's own session (its requests a minute: account.ts LIMITS) for the first page and the reports.
    const key = ((await (await session("POST", "/v1/admin/keys", { name: "bench" })).json()) as { key: string }).key;
    let group = 0;
    let by: "session" | "key" = "key";
    const minute = async () => {
      group++;
    };
    const once = async (path: string) => {
      const t0 = performance.now();
      const answer = by === "session" ? await session("GET", path) : await h.fetch(path, { headers: { authorization: `Bearer ${key}`, "cf-connecting-ip": `198.51.100.${group}` } });
      const body = await answer.arrayBuffer();
      return { ms: performance.now() - t0, kb: body.byteLength / 1024, status: answer.status };
    };
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const timed = async (paths: string[]) => {
      await minute();
      for (const p of paths) await once(p);
      const runs: number[] = [];
      let kb = 0;
      let status = 0;
      for (let r = 0; r < RUNS; r++) {
        const t0 = performance.now();
        const answers = await Promise.all(paths.map(once));
        runs.push(performance.now() - t0);
        kb = answers.reduce((n, a) => n + a.kb, 0);
        status = Math.max(...answers.map((a) => a.status));
      }
      return { ms: Math.round(median(runs) * 10) / 10, kb: Math.round(kb * 10) / 10, status };
    };
    const out: Record<string, J> = {};
    by = "session";
    out["4 lists (users+workspaces+codes+feedback)"] = await timed(["/v1/admin/users", "/v1/admin/workspaces", "/v1/admin/invite-codes", "/v1/admin/feedback"]);
    out["overview"] = await timed(["/v1/admin/overview"]);
    out["feedback (session, cache 30 s)"] = await timed(["/v1/admin/feedback"]);
    by = "key";
    // The first read of the relays (a build with the rollup rolls up each relay's samples once, here).
    await minute();
    out["relays (first read)"] = await once("/v1/admin/relays").then((a) => ({ ms: Math.round(a.ms), kb: Math.round(a.kb * 10) / 10, status: a.status }));
    out["relays"] = await timed(["/v1/admin/relays"]);
    out["workspaces (whole)"] = await timed(["/v1/admin/workspaces"]);
    out["workspaces?limit=50"] = await timed(["/v1/admin/workspaces?limit=50"]);
    out["workspaces?sort=active&limit=50"] = await timed(["/v1/admin/workspaces?sort=active&limit=50"]);
    out["workspaces?sort=active&filter=stale&limit=50"] = await timed(["/v1/admin/workspaces?sort=active&filter=stale&limit=50"]);
    out["workspaces?limit=50&q=acme"] = await timed(["/v1/admin/workspaces?limit=50&q=acme"]);
    out["users (whole)"] = await timed(["/v1/admin/users"]);
    out["users?limit=50"] = await timed(["/v1/admin/users?limit=50"]);
    out["users?limit=50&q=user1"] = await timed(["/v1/admin/users?limit=50&q=user1"]);
    out["invite-codes (whole)"] = await timed(["/v1/admin/invite-codes"]);
    out["invite-codes?limit=50"] = await timed(["/v1/admin/invite-codes?limit=50"]);
    out["user item"] = await timed(["/v1/admin/users/scale-u000010"]);
    out["workspace item"] = await timed(["/v1/admin/workspaces/WS000000000000000000000010"]);
    // A relay's sample recorded, one at a time (the rollup's cost as samples come).
    const more = relayStream(now + 60 * 120, 99).slice(-120).map((s) => ({ ...s, relay: urls[0] }));
    const t0 = performance.now();
    await loads.recordAt(urls[0], more);
    out["record (per sample)"] = { ms: Math.round(((performance.now() - t0) / more.length) * 100) / 100 };
    console.log(`BENCH ${JSON.stringify(out)}`);
  } finally {
    await h.close();
  }
});
