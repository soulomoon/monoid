import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setInterval } from "node:timers/promises";
import { setupRetireHarness, sha } from "../e2e/fault-replica-retire-harness.ts";
import { directories, scaledPair } from "./scale.ts";
import { cpu, observe, sample } from "./linux.ts";

setupRetireHarness();

for (const missing of [0, 2] as const) {
  test(`steady: ${directories} incoming directories, ${missing} missing records`, { timeout: 120_000 }, async t => {
    const { source: a, target: b, start: launch, root, ownerKey, repair } = await scaledPair(missing);
    const opens = await observe(root, join(b.data, "config.json"));
    // sweep_k writes its start time only after the whole sweep succeeds. Subscribe before launch.
    const remote = join(b.data, "remote");
    const marker = join(remote, "last-sweep.json");
    assert.ok(!existsSync(marker));
    const launched = Date.now();
    const { promise: swept, resolve } = Promise.withResolvers<number | Error>();
    const watcher = watch(remote, { signal: t.signal }, (_, name) => {
      if (name === "last-sweep.json" && existsSync(marker)) resolve(Date.now());
    });
    watcher.once("error", resolve);
    watcher.once("close", () => resolve(new Error("watch closed before startup sweep completed")));
    try {
      const { host, stop, call } = await launch();
      try {
        const mirrors = async () => {
          const { mirrors } = JSON.parse(await call("station_task", { action: "mirrors", station: "beta" }));
          assert.ok(Array.isArray(mirrors));
          return mirrors as { name: string; busy: boolean }[];
        };
        // task.mirrors returns an empty list before indexing if the room has no session.json.
        const room = join(b.data, "remote", "sessions", sha(JSON.stringify(["w1", a.id, "s1"])));
        for (const dir of ["mirrors", "slots", "work/repaired"]) mkdirSync(join(room, dir), { recursive: true });
        writeFileSync(join(room, "session.json"), JSON.stringify({ workspace: "w1", station: a.id, session: "s1" }));
        writeFileSync(join(room, "mirrors", "repaired.json"), JSON.stringify({ dir: "repaired" }));
        const busy = async () => (await mirrors()).find(m => m.name === "repaired")?.busy;
        const sweptAt = await swept;
        if (sweptAt instanceof Error) throw sweptAt;
        const stamp = JSON.parse(readFileSync(marker, "utf8"));
        assert.ok(typeof stamp === "number" && stamp >= launched && stamp <= sweptAt, "expected a fresh sweep");
        const cold = await opens.read();
        assert.ok(cold.directory > 1, "startup sweep must visit incoming");
        console.log(JSON.stringify({ missing, sweepMs: sweptAt - stamp, launchToSweepMs: sweptAt - launched, cold }));
        assert.equal(await busy(), false, "mirror query did not reach the room");
        const warm = await opens.read();
        assert.ok(warm.directory >= cold.directory, "directory counter reset");
        const pid = host.child.pid!;
        const start = sample(pid);
        for (let i = 0; i < 20; i++) await mirrors();
        const queried = await opens.read();
        const idle = sample(pid);
        // Machine sampling window only. Readiness and every transition are event or response gated.
        const samples = [];
        for await (const _ of setInterval(1000)) {
          samples.push(sample(pid));
          if (samples.length === 10) break;
        }
        const end = samples.at(-1)!;
        const counts = await opens.read();
        const scans = queried.directory - warm.directory;
        const readsPerSecond = (counts.config - warm.config) * 1000 / (end.ms - start.ms);
        const idleCpu = cpu(idle, end);
        console.log(JSON.stringify({ missing, cold, warm, queried, counts, scans, readsPerSecond, idleCpu, samples }));
        if (missing) {
          // The mirror file alone makes the mirror visible. The upload lease makes it
          // busy only if the repaired task belongs to this session.
          writeFileSync(join(room, "slots", "repaired.json"), JSON.stringify({ ownerKey, uploadAt: Date.now() }));
          assert.equal(await busy(), false, "missing task must not hold the slot");
          const stamp = statSync(root, { bigint: true }).mtimeNs;
          repair();
          assert.equal(statSync(root, { bigint: true }).mtimeNs, stamp);
          assert.equal(await busy(), true, "first query must find the repaired task for the slot owner");
        }
        assert.ok(scans === 0 && counts.directory === queried.directory && idleCpu < 5 && readsPerSecond < 1,
          JSON.stringify({ scans, idleScans: counts.directory - queried.directory, idleCpu, readsPerSecond }));
      } finally {
        await stop();
      }
    } finally { watcher.close(); await opens.close(); }
  });
}
