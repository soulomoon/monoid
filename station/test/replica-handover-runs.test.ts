// A copy handed over is let go only where the keeper it went to holds as much (places.ts `holdsAll`): a head further on
// of another run (a station rolled back, its old run's head handed to one keeper and its new run's to another) holds
// none of this one's, so the copy here stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Head, VERSION } from "../src/replica/format.ts";
import { type Held, holdsAll, holdsAllLogical } from "../src/replica/places.ts";
import { HOME } from "./replica-fakes.ts";

const gen = "1-00000001";
const batch = (n: number) => `0000000001-${String(n).padStart(10, "0")}-aaaaaaaa.ndjson.zst`;
const head = (to: number, runs: { run: string; from: number }[]): Head => ({
  v: VERSION, origin: "a".repeat(64), workspace: HOME, gen, name: "laptop", dataDir: "/tmp/a", made: to, to,
  batches: [batch(1)], files: {}, chats: 1, messages: 1, bytes: 1, runs,
});
const held = (h: Head): Held => ({ gens: [{ gen, head: h, batches: [...h.batches] }], files: [] });

test("a head further on holds as much only where it is known to go on from this one's run", async () => {
  const mine = held(head(11, [{ run: "bbbbbbbb", from: 1 }]));
  const cases: [string, Head, boolean][] = [
    ["the same run further on", head(12, [{ run: "bbbbbbbb", from: 1 }]), true],
    ["the same run, then another from 12", head(14, [{ run: "bbbbbbbb", from: 1 }, { run: "cccccccc", from: 12 }]), true],
    ["another run further on", head(12, [{ run: "aaaaaaaa", from: 1 }]), false],
    ["a history cut short, from 20, naming no run of this one", head(30, [{ run: "aaaaaaaa", from: 20 }]), false],
    ["this run, ended before 11", head(14, [{ run: "bbbbbbbb", from: 1 }, { run: "cccccccc", from: 10 }]), false],
    ["a run of that name begun after 11", head(30, [{ run: "aaaaaaaa", from: 1 }, { run: "bbbbbbbb", from: 20 }]), false],
    ["no run named", head(12, []), false],
  ];
  const noRuns = held(head(11, []));
  assert.equal(holdsAll(noRuns, held(head(12, []))), false, "neither naming a run: no evidence");
  assert.equal(await holdsAllLogical(noRuns, held(head(12, []))), false, "neither naming a run: no evidence (logical)");
  for (const [why, theirs, holds] of cases) {
    assert.equal(holdsAll(mine, held(theirs)), holds, why);
    assert.equal(await holdsAllLogical(mine, held(theirs)), holds, `${why} (logical)`);
  }
});
