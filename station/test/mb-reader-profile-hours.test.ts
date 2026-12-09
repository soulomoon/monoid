// Profile pace hours read off the main thread by the readers (read/pool.ts `profileHours`, `internalProfileHours`:
// stillfail-pion, pion/station readops_core profile_hours.pion) compared with the store's
// own synchronous reads (store/profile-hours.ts `readProfileHours`, Store.profileHours) and the reference worker.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { HOUR_MS, PACE_HOURS, SPEED_QUARTER_HOURS, type ProfileHoursReadRequest } from "../src/store/profile-hours.ts";
import { Store } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const mb = pionBinary();
const pion = pionBinary();

test("the readers read profile quota hours, spend hours, speed quarters and the cache statistic identically to the store", { skip: mb === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-profile-hours-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const H = 498_900;
  const fromHour = H - PACE_HOURS;
  const fromSpeedQuarter = (H - SPEED_QUARTER_HOURS) * 4;
  const mkQuota = (at: number, used: number) => ({
    state: "ok",
    checkedAt: at,
    windows: [
      { label: "5 小时", scope: null, usedPercent: used, resetsAt: at + HOUR_MS, minutes: 300 },
      { label: "每周 · Gemini", scope: "gemini", usedPercent: used + 10, resetsAt: at + 24 * HOUR_MS, minutes: 10080 },
    ],
  });
  // Insert profiles out of alphabetical order and across old/recent hours.
  store.setProfileQuota("p9", mkQuota(H * HOUR_MS + 100, 40));
  store.setProfileQuota("p1", mkQuota((H - 2) * HOUR_MS + 200, 15));
  store.setProfileQuota("p1", mkQuota(H * HOUR_MS + 300, 55));
  store.setProfileQuota("p2", mkQuota((H - PACE_HOURS - 5) * HOUR_MS + 50, 99));
  store.setProfileQuota("p2", mkQuota((H - 1) * HOUR_MS + 400, 30));
  // Insert usage_15m rows (with both named model and empty model, fast=0 and fast=1, gen_ms>0).
  const insertUsage = store.db.prepare(
    `INSERT INTO usage (id, at, session, profile, runtime, model, fast, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertUsage.run("u1", H * HOUR_MS + 5_000, "s1", "p1", "claude", "claude-opus-5-5", 0, 100, 200, 30, 10, 400, 1200, 250);
  insertUsage.run("u2", (H - 1) * HOUR_MS + 5_000, "s1", "p9", "codex", "gpt-6.1-terra", 1, 50, 0, 0, 0, 300, 800, 180);
  insertUsage.run("u3", (H - 2) * HOUR_MS + 5_000, "s1", "p2", "claude", "", 0, 10, 0, 0, 0, 20, 0, 0);
  // Main calls with their contexts for the cache statistic (store/usage-cache.ts): a hit, a drop of another account.
  const insertCall = store.db.prepare(
    `INSERT INTO usage (id, at, session, profile, runtime, model, fast, input, cache_read, cache_write, cache_write_long, output, context)
     VALUES (?, ?, 's2', ?, 'claude', 'claude-opus-5-5', ?, ?, ?, ?, 0, 10, ?)`,
  );
  insertCall.run("c1", (H - 3) * HOUR_MS + 1_000, "p1", 0, 5, 0, 30_000, 30_000);
  insertCall.run("c2", (H - 3) * HOUR_MS + 61_000, "p1", 0, 5, 30_000, 1_000, 31_000);
  insertCall.run("c3", H * HOUR_MS + 1_000, "p9", 1, 5, 0, 32_000, 32_000);

  const asks: ProfileHoursReadRequest[] = [
    {},
    { quotaFromHour: fromHour, spendFromHour: fromHour, speedFromQuarter: fromSpeedQuarter },
    { quotaFromHour: fromHour },
    { spendFromHour: H - 1, speedFromQuarter: fromSpeedQuarter },
    { cacheFromHour: fromHour, cacheFromQuarter: fromSpeedQuarter },
    { cacheFromHour: H - 1 },
  ];
  const expected = asks.map((req) => {
    const out: Record<string, unknown> = {};
    if (req.quotaFromHour !== undefined) out.quotas = store.profileQuotaHours(req.quotaFromHour);
    if (req.spendFromHour !== undefined) out.spend = store.profileSpendHours(req.spendFromHour);
    if (req.speedFromQuarter !== undefined) out.speed = store.profileSpeedQuarters(req.speedFromQuarter);
    if (req.cacheFromHour !== undefined) out.cacheHours = store.profileCacheHours(req.cacheFromHour);
    if (req.cacheFromQuarter !== undefined) out.cacheQuarters = store.profileCacheQuarters(req.cacheFromQuarter);
    return out;
  });

  const engines: [string, Readers][] = [["reference", new Readers(data, 1, REFERENCE)], ["mb", readersOf(data, mb)]];
  if (pion !== null) engines.push(["pion", new Readers(data, 1, undefined, 1, {})]);
  try {
    assert.equal((expected[1]!.quotas as unknown[]).length, 4);
    assert.equal((expected[1]!.spend as unknown[]).length, 5);
    assert.deepEqual((expected[4]!.cacheHours as { at: number; profile: string; cont: number; drop: number; dropSwitch: number }[])
      .map((c) => [c.at, c.profile, c.cont, c.drop, c.dropSwitch]), [
      [H - 3, "p1", 1, 0, 0], [H - 2, "p2", 0, 0, 0], [H - 1, "p9", 0, 0, 0], [H, "p1", 0, 0, 0], [H, "p9", 1, 1, 1],
    ]);
    assert.equal((expected[5]!.cacheHours as unknown[]).length, 3);
    assert.equal((expected[1]!.speed as unknown[]).length, 2);
    assert.deepEqual((expected[2]!.quotas as { profile: string; hour: number }[]).map((q) => [q.profile, q.hour]), [["p1", H - 2], ["p1", H], ["p2", H - 1], ["p9", H]]);
    for (const [name, readers] of engines) {
      for (let i = 0; i < asks.length; i++) {
        const got = await readers.profileHours(asks[i]!);
        assert.deepEqual(got, expected[i], `${name} ask[${i}]`);
      }
    }
  } finally {
    for (const [, readers] of engines) readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
