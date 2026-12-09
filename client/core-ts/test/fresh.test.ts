import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { FreshWatch, type AppFreshSpan, type FreshCatching, type FreshVia, type StationFreshSpan } from "../src/station/fresh.ts";

type Step = {
  at: number;
  wall: number;
  op: "shown" | "wake" | "link" | "try" | "backoff" | "heard" | "deadline" | "focus";
  shown?: boolean;
  away_ms?: number;
  network?: boolean;
  retry?: boolean;
  station?: string;
  inScope?: boolean;
  presumedOff?: boolean;
  state?: string;
  cause?: string;
  catching?: FreshCatching;
  behind?: number;
  resumed?: boolean;
  via?: FreshVia;
  ms?: number;
  seldom?: boolean;
};

type Fixture = {
  name: string;
  steps: Step[];
  expectApp: AppFreshSpan[];
  expectStation: StationFreshSpan[];
};

const fixturePath = path.resolve(import.meta.dirname, "../../../shared/fixtures/fresh-cases.json");
const cases = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as Fixture[];

for (const c of cases) {
  test(`fresh fixture: ${c.name}`, () => {
    const apps: AppFreshSpan[] = [];
    const stations: StationFreshSpan[] = [];
    let armed = 0;
    let cancelled = 0;
    const watch = new FreshWatch({
      onApp: (s) => apps.push(s),
      onStation: (s) => stations.push(s),
      armDeadline: () => { armed++; },
      cancelDeadline: () => { cancelled++; },
    });
    for (const step of c.steps) {
      switch (step.op) {
        case "shown":
          watch.onShown(Boolean(step.shown), step.at, step.wall);
          break;
        case "wake":
          watch.onWake(step.away_ms ?? 0, Boolean(step.network), Boolean(step.retry), step.at, step.wall);
          break;
        case "focus":
          watch.onWorkspaceFocus(step.at, step.wall);
          break;
        case "link":
          watch.onLink(step.station!, {
            inScope: step.inScope ?? true,
            presumedOff: step.presumedOff ?? false,
            state: step.state ?? "connecting",
            cause: step.cause,
            catching: step.catching ?? "none",
            behind: step.behind ?? 0,
            resumed: step.resumed,
            via: step.via,
          }, step.at, step.wall);
          break;
        case "try":
          watch.onTry(step.station!);
          break;
        case "backoff":
          watch.onBackoff(step.station!, step.ms ?? 0, Boolean(step.seldom));
          break;
        case "heard":
          watch.onHeard(step.station!, step.at, step.wall);
          break;
        case "deadline":
          watch.onDeadline(step.at, step.wall);
          break;
      }
    }
    assert.deepEqual(apps, c.expectApp, `app.fresh mismatch in ${c.name}`);
    assert.deepEqual(stations, c.expectStation, `station.fresh mismatch in ${c.name}`);
    assert.equal(armed, cancelled, `deadline timer leaked in ${c.name}`);
  });
}

test("fresh regressions: wake-before-shown, mid-look presumedOff, workspace switch, and decoupled areActiveStationsFresh", () => {
  const apps: AppFreshSpan[] = [];
  const stations: StationFreshSpan[] = [];
  let armed = 0;
  let cancelled = 0;
  const watch = new FreshWatch({
    onApp: (s) => apps.push(s),
    onStation: (s) => stations.push(s),
    armDeadline: () => { armed++; },
    cancelDeadline: () => { cancelled++; },
  });
  // Wake arrives just before shown(true) (Web visibilitychange order): must start foreground look.
  watch.onLink("s1", { inScope: true, presumedOff: false, state: "online", catching: "none", behind: 0 }, 0, 1_000_000);
  watch.onShown(true, 10, 1_000_010);
  watch.onShown(false, 100, 1_000_100);
  watch.onWake(10_000, false, false, 10_100, 1_010_100);
  watch.onShown(true, 10_120, 1_010_120);
  assert.equal(watch.isVerifying(), true);
  // Decoupled freshness: healthy idle stream during verifying is still fresh_at_open=true!
  assert.equal(watch.areActiveStationsFresh(), true);
  watch.onHeard("s1", 10_300, 1_010_300);
  assert.equal(apps.at(-1)?.trigger, "foreground");
  assert.equal(apps.at(-1)?.outcome, "held");

  // Mid-look presumedOff: s1 comes online, s2 transitions to presumedOff -> look finishes fresh without 120s timeout.
  watch.onLink("s1", { inScope: true, presumedOff: false, state: "reconnecting", catching: "none", behind: 0 }, 20_000, 1_020_000);
  watch.onLink("s2", { inScope: true, presumedOff: false, state: "connecting", catching: "none", behind: 0 }, 20_000, 1_020_000);
  assert.equal(watch.areActiveStationsFresh(), false);
  watch.onLink("s1", { inScope: true, presumedOff: false, state: "online", catching: "none", behind: 0 }, 20_500, 1_020_500);
  watch.onLink("s2", { inScope: true, presumedOff: true, state: "offline", cause: "station", catching: "none", behind: 0 }, 24_000, 1_024_000);
  assert.equal(apps.at(-1)?.outcome, "fresh");
  assert.equal(apps.at(-1)?.stations_off, 1);

  // Offline past 120s timeout: look ends timeout, yet areActiveStationsFresh() stays false!
  watch.onLink("s1", { inScope: true, presumedOff: false, state: "reconnecting", catching: "none", behind: 0 }, 30_000, 1_030_000);
  watch.onDeadline(150_000, 1_150_000);
  assert.equal(apps.at(-1)?.outcome, "timeout");
  assert.equal(watch.isActive(), false);
  assert.equal(watch.areActiveStationsFresh(), false);
  assert.equal(armed, cancelled);
});
