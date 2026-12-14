import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { compactionMetrics, session as presentSession } from "../src/present.ts";
import { card } from "../src/views/brief.ts";

holdLanguage();
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_750_000_000_000;

function makeAgent(compactions?: number, compactionTimes?: number[]) {
  return {
    session: {
      key: "chat:c1",
      runtime: "agy",
      model: "gemini-4-neon",
      process: "warm",
      pending: 0,
      ...(compactions !== undefined ? { compactions } : {}),
      ...(compactionTimes !== undefined ? { compactionTimes } : {}),
    },
    turns: [],
    jobs: [],
    attention: [],
  };
}

const LIVE_USAGE = {
  usage: {
    modelCalls: 12,
    inputTokens: 400_000,
    cachedTokens: 320_000,
    outputTokens: 18_000,
    contextTokens: 180_000,
    contextWindow: 1_000_000,
    cost: 1.25,
    unpricedCalls: 0,
  },
};

test("compactionMetrics: normal, amber, and red thresholds", () => {
  // 0 compactions -> no tension
  assert.deepEqual(compactionMetrics({}, NOW), {
    total: 0, recent: 0, avgMinutes: null, level: null, badge: null,
  });

  // 2 compactions, 1 recent -> normal
  assert.deepEqual(compactionMetrics({ compactions: 2, compactionTimes: [NOW - 5 * HOUR, NOW - 30 * MIN] }, NOW), {
    total: 2, recent: 1, avgMinutes: 270, level: null, badge: null,
  });

  // Amber by total >= 5 (0 recent)
  assert.deepEqual(compactionMetrics({ compactions: 5, compactionTimes: [NOW - 10 * HOUR, NOW - 8 * HOUR] }, NOW), {
    total: 5, recent: 0, avgMinutes: 120, level: "amber", badge: "5×",
  });

  // Amber by recent >= 3 (total = 3)
  assert.deepEqual(compactionMetrics({ compactions: 3, compactionTimes: [NOW - 90 * MIN, NOW - 60 * MIN, NOW - 30 * MIN] }, NOW), {
    total: 3, recent: 3, avgMinutes: 30, level: "amber", badge: "3×",
  });

  // Red by total >= 10 (0 recent)
  assert.deepEqual(compactionMetrics({ compactions: 10, compactionTimes: [NOW - 12 * HOUR, NOW - 6 * HOUR] }, NOW), {
    total: 10, recent: 0, avgMinutes: 360, level: "red", badge: "10×",
  });

  // Red by recent >= 5 (total = 5)
  const fiveRecent = [NOW - 120 * MIN, NOW - 90 * MIN, NOW - 60 * MIN, NOW - 30 * MIN, NOW - 10 * MIN];
  const mRed = compactionMetrics({ compactions: 5, compactionTimes: fiveRecent }, NOW);
  assert.equal(mRed.level, "red");
  assert.equal(mRed.recent, 5);
  assert.equal(mRed.badge, "5×");
});

test("brief.card and present.session project compaction tile, tooltip, badge, and handoff attention", () => {
  setCurrent("zh");

  // 0 compactions: clean baseline
  const zero = card(makeAgent(), LIVE_USAGE, undefined, NOW);
  assert.equal(zero.context.compactionText, undefined);
  assert.equal(zero.context.compactionLevel, undefined);
  assert.equal(zero.attention.length, 0);
  const zeroSess = presentSession(makeAgent().session, NOW);
  assert.equal(zeroSess.compactionLevel, undefined);
  assert.equal(zeroSess.compactionBadge, undefined);

  // Normal (2 compactions): subtitle + tooltip, no tension, no handoff attention, no capsule badge
  const normTimes = [NOW - 5 * HOUR, NOW - 20 * MIN];
  const norm = card(makeAgent(2, normTimes), LIVE_USAGE, undefined, NOW);
  assert.equal(norm.context.compactions, 2);
  assert.equal(norm.context.compactionsRecent, 1);
  assert.equal(norm.context.compactionLevel, undefined);
  assert.equal(norm.context.compactionText, "压缩 2 次");
  assert.match(norm.context.compactionTip, /累计压缩 2 次/);
  assert.equal(norm.attention.length, 0);
  const normSess = presentSession(makeAgent(2, normTimes).session, NOW);
  assert.equal(normSess.compactions, 2);
  assert.equal(normSess.compactionLevel, undefined);
  assert.equal(normSess.compactionBadge, undefined);

  // Amber (6 compactions, 3 recent)
  const amberTimes = [NOW - 90 * MIN, NOW - 60 * MIN, NOW - 30 * MIN];
  const amber = card(makeAgent(6, amberTimes), LIVE_USAGE, undefined, NOW);
  assert.equal(amber.context.compactionLevel, "amber");
  assert.equal(amber.context.compactionText, "压缩 6 次");
  assert.equal(amber.attention.length, 1);
  assert.equal(amber.attention[0].level, "amber");
  assert.equal(amber.attention[0].kind, "compaction");
  assert.match(amber.attention[0].text, /建议交接新对话/);
  const amberSess = presentSession(makeAgent(6, amberTimes).session, NOW);
  assert.equal(amberSess.compactionLevel, "amber");
  assert.equal(amberSess.compactionBadge, "6×");

  // Red (12 compactions, 6 recent) in English
  setCurrent("en");
  const redTimes = [NOW - 150 * MIN, NOW - 120 * MIN, NOW - 90 * MIN, NOW - 60 * MIN, NOW - 30 * MIN, NOW - 10 * MIN];
  const red = card(makeAgent(12, redTimes), LIVE_USAGE, undefined, NOW);
  assert.equal(red.context.compactionLevel, "red");
  assert.equal(red.context.compactionText, "12× compacted");
  assert.match(red.context.compactionTip, /Compacted 12 times, 6 in last 3h/);
  assert.equal(red.attention.length, 1);
  assert.equal(red.attention[0].level, "red");
  assert.equal(red.attention[0].kind, "compaction");
  assert.match(red.attention[0].text, /handing off to a new chat/);
  const redSess = presentSession(makeAgent(12, redTimes).session, NOW);
  assert.equal(redSess.compactionLevel, "red");
  assert.equal(redSess.compactionBadge, "12×");

  setCurrent("zh");
});
