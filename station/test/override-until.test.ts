// `until` wait conditions (an observation window): parsing, wording, matching on the clock, and the updates waking at
// its end to settle the wait with no release out meanwhile.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Release } from "../../shared/release-signed.ts";
import { ConfigFile } from "../src/ops/config.ts";
import {
  conditionsMet,
  formatUntil,
  formatWaitCondition,
  needsIncluded,
  nextUntil,
  parseAutoUpdateWhen,
  parseUntilValue,
  parseWaitCondition,
  parseWaitSpec,
} from "../src/updates/override.ts";
import { Updates } from "../src/updates/updates.ts";
import { settle, testClock } from "./hub-fakes.ts";

const AT = 1797228000000; // 2026-12-14T06:00:00Z

test("until: parsed from epoch milliseconds or a UTC instant, refused otherwise, worded the same", () => {
  assert.deepEqual(parseWaitSpec("until:1797228000000"), { kind: "until", value: AT });
  assert.deepEqual(parseWaitSpec(" until:2026-12-14T06:00:00Z "), { kind: "until", value: AT });
  assert.deepEqual(parseWaitSpec("UNTIL:2026-12-14T06:00Z"), { kind: "until", value: AT });
  assert.deepEqual(parseWaitSpec("until:2026-12-14T06:00:00.250Z"), { kind: "until", value: AT + 250 });
  assert.equal(parseUntilValue("2024-02-29T00:00:00Z"), 1709164800000);
  assert.equal(parseUntilValue("1970-01-01T00:00:00.001Z"), 1);
  for (const bad of [
    "until:",
    "until:0",
    "until:1797225600", // seconds, not milliseconds
    "until:17972280000000", // 14 digits
    "until:-1797228000000",
    "until:2026-12-14T06:00:00", // no zone
    "until:2026-12-14T06:00:00+08:00",
    "until:2026-12-14",
    "until:2026-13-01T00:00:00Z",
    "until:2026-02-29T00:00:00Z",
    "until:2026-04-31T00:00:00Z",
    "until:2026-12-14T24:00:00Z",
    "until:2026-12-14T06:60:00Z",
    "until:1969-12-31T23:59:59Z",
    "until:6h",
  ]) {
    assert.throws(() => parseWaitSpec(bad), /invalid wait condition/, bad);
  }

  assert.equal(formatUntil(AT), "2026-12-14T06:00:00Z");
  assert.equal(formatUntil(AT + 250), "2026-12-14T06:00:00.250Z");
  assert.equal(formatUntil(1709164800000), "2024-02-29T00:00:00Z");
  assert.equal(formatWaitCondition({ kind: "until", value: AT }), "until 2026-12-14T06:00:00Z");
  assert.equal(parseUntilValue(formatUntil(AT + 7)), AT + 7, "the words read back as the same instant");

  // The kept form is `{"kind":"until","value":<ms>}`; anything else in it is dropped.
  assert.deepEqual(parseWaitCondition({ kind: "until", value: AT }), { kind: "until", value: AT });
  assert.equal(parseWaitCondition({ kind: "until", value: 0 }), null);
  assert.equal(parseWaitCondition({ kind: "until", value: 1.5 }), null);
  assert.equal(parseWaitCondition({ kind: "until", value: String(AT) }), null);
  assert.deepEqual(parseAutoUpdateWhen({ autoUpdateWhen: { wait: [{ kind: "until", value: AT }], restoreAuto: true } }), {
    wait: [{ kind: "until", value: AT }],
    restoreAuto: true,
  });
  assert.equal(needsIncluded([{ kind: "until", value: AT }]), false);
});

test("until: met once the clock reaches it, AND-ed with the others; the next one ahead is when to look", () => {
  const rel: Release = { kind: "stillfail-station-release", version: "0.1.2000", build: 2000, commit: "a".repeat(40), node: "", builds: {} };
  const until = parseWaitSpec(`until:${AT}`);
  assert.equal(conditionsMet([until], rel, null, AT - 1), false);
  assert.equal(conditionsMet([until], rel, null, AT), true);
  assert.equal(conditionsMet([until, parseWaitSpec("version:0.1.2000")], rel, null, AT), true);
  assert.equal(conditionsMet([until, parseWaitSpec("version:0.1.2001")], rel, null, AT), false);
  assert.equal(conditionsMet([until, parseWaitSpec("pr:7")], rel, null, AT + 1), false, "a PR not known stays unmet");

  assert.equal(nextUntil([until, { kind: "until", value: AT - 10 }, parseWaitSpec("pr:7")], AT - 20), AT - 10);
  assert.equal(nextUntil([until, { kind: "until", value: AT - 10 }], AT - 10), AT);
  assert.equal(nextUntil([until], AT), null);
  assert.equal(nextUntil([parseWaitSpec("pr:7")], 0), null);
});

function station(prefix: string) {
  const data = mkdtempSync(join(tmpdir(), prefix));
  const app = join(data, "app");
  mkdirSync(app);
  mkdirSync(join(data, "run"));
  writeFileSync(join(app, "BUILD"), "1300\n");
  return { data, app, config: new ConfigFile(data) };
}

/// Updates on a test clock whose readings of the feed are stood in for (none comes back: no release out), each ending
/// as `check` ends: the next look scheduled.
function started(data: string, app: string, config: ConfigFile, time: ReturnType<typeof testClock>) {
  const updates = new Updates({ app, data, config, origin: () => "http://127.0.0.1:1", stationOnly: true, clock: time.clock });
  const internal = updates as unknown as {
    lastCheck: number | null;
    checkedAt: number | null;
    items: { station: { channel: string | null } };
    schedule(): void;
  };
  let reads = 0;
  updates.check = async () => {
    reads++;
    internal.lastCheck = internal.checkedAt = time.clock.currentTimeMillisUnsafe();
    internal.items.station.channel = "stable";
    internal.schedule();
  };
  updates.start();
  return { updates, reads: () => reads };
}

test("Updates: an observation window ends at its time with no release out, restoring auto-update", async (t) => {
  const { data, app, config } = station("updates-until-");
  const time = testClock();
  const end = 2 * 3600_000; // well before the next reading, 6 hours on
  config.update((raw) => {
    raw.autoUpdate = false;
    raw.autoUpdateWhen = { wait: [{ kind: "until", value: end }], restoreAuto: true, setAt: 0 };
  });
  const { updates, reads } = started(data, app, config, time);
  t.after(async () => { await updates.close(); rmSync(data, { recursive: true, force: true }); });
  await settle();
  assert.equal(reads(), 1);
  assert.deepEqual(updates.get("en")[0]!.autoWhen, ["until 1970-01-01T02:00:00Z"]);
  await time.adjust(end - 1);
  await settle();
  assert.notEqual(config.raw()?.autoUpdateWhen, undefined, "frozen until its end");
  assert.equal(config.raw()?.autoUpdate, false);
  await time.adjust(1);
  await settle();
  assert.equal(config.raw()?.autoUpdateWhen, undefined, "settled at its end, not at the next reading");
  assert.equal(config.raw()?.autoUpdate, true, "restoreAuto");
  assert.equal(reads(), 2, "the feed read again at its end (what was read may be hours old), not at the next reading");
});

test("Updates: a window with restoreAuto false ends without turning auto-update on; one with a PR waits for it", async (t) => {
  const { data, app, config } = station("updates-until-mixed-");
  const time = testClock();
  config.update((raw) => {
    raw.autoUpdate = false;
    raw.autoUpdateWhen = { wait: [{ kind: "until", value: 1000 }, { kind: "pr", value: 42 }], restoreAuto: true };
  });
  const { updates } = started(data, app, config, time);
  t.after(async () => { await updates.close(); rmSync(data, { recursive: true, force: true }); });
  await settle();
  await time.adjust(5000);
  await settle();
  assert.deepEqual(config.raw()?.autoUpdateWhen?.wait, [{ kind: "until", value: 1000 }, { kind: "pr", value: 42 }], "the PR is not out");
  assert.equal(updates.toUpdateTo(), null);

  config.update((raw) => {
    raw.autoUpdateWhen = { wait: [{ kind: "until", value: 9000 }], restoreAuto: false };
  });
  await settle();
  await time.adjust(4000);
  await settle();
  assert.equal(config.raw()?.autoUpdateWhen, undefined);
  assert.equal(config.raw()?.autoUpdate, false, "restoreAuto false leaves it off");
});
