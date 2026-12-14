import assert from "node:assert/strict";
import { test } from "node:test";
import * as decisions from "../src/decisions.ts";
import { parseCall } from "../src/core/calls.ts";
import { holdLanguage, setCurrent } from "../src/i18n.ts";

holdLanguage();

test("optionsShown, cardShown, and quickOptions handle multiple: true", () => {
  const raw = {
    type: "options",
    multiple: true,
    options: [
      { label: "Alpha", recommended: true },
      { label: "Beta" },
      { label: "Gamma", recommended: true },
    ],
  };
  assert.deepEqual(
    decisions.optionsShown(raw.options, raw).map((o) => o.label),
    ["Alpha", "Beta", "Gamma"],
  );
  const shown = decisions.cardShown(raw);
  assert.equal(shown.multiple, true);
  assert.deepEqual(
    shown.options.map((o: { label: string }) => o.label),
    ["Alpha", "Beta", "Gamma"],
  );
  assert.equal(decisions.quickOptions(raw), null);

  const single = {
    type: "options",
    options: [
      { label: "Alpha", recommended: true },
      { label: "Beta" },
    ],
  };
  assert.equal("multiple" in decisions.cardShown(single), false);
  assert.deepEqual(decisions.quickOptions(single), { labels: ["Beta", "Alpha"] });
});

test("resolveOptions, formatMultiAnswer, and answer enforce single vs multi rules", () => {
  const multiRowCard = {
    seq: 1,
    card: {
      type: "options",
      multiple: true,
      options: [{ label: "A" }, { label: "B" }, { label: "C" }],
    },
    message: { ts: "t1", text: "Pick any", authorName: "agent" },
  };
  const resolved = decisions.resolveOptions(multiRowCard, ["C", "A", "C"]);
  assert.deepEqual(
    resolved?.map((r) => r.shownLabel),
    ["A", "C"],
  );
  assert.equal(decisions.formatMultiAnswer(["A"]), "A");
  assert.equal(decisions.formatMultiAnswer(["A", "C"]), "- A\n- C");
  const ans = decisions.answer(multiRowCard, ["C", "A"]);
  assert.equal(ans?.[0], "- A\n- C");

  const multiWithClose = {
    seq: 1,
    card: {
      type: "options",
      multiple: true,
      options: [{ label: "A" }, { label: "B", action: "close" }],
    },
    message: { ts: "t1", text: "Pick any", authorName: "agent" },
  };
  assert.equal(decisions.resolveOptions(multiWithClose, ["B"]), null);

  const singleRowCard = {
    seq: 1,
    card: {
      type: "options",
      options: [{ label: "A" }, { label: "B" }],
    },
    message: { ts: "t1", text: "Pick one", authorName: "agent" },
  };
  assert.equal(decisions.resolveOptions(singleRowCard, ["A", "B"]), null);
  assert.deepEqual(
    decisions.resolveOptions(singleRowCard, ["A", "A"])?.map((r) => r.shownLabel),
    ["A"],
  );
});

test("inMessages matches single and multiple chosen options on multi-select cards", () => {
  setCurrent("en");
  const ask = {
    seq: 1,
    ts: "t1",
    authorKind: "agent",
    card: {
      type: "options",
      multiple: true,
      options: [{ label: "A" }, { label: "B" }, { label: "C" }],
    },
  };

  // Single choice on multi-select card
  const one = decisions.inMessages(
    [ask, { seq: 2, ts: "t2", authorKind: "person", by: { name: "Alice" }, text: "B", quotes: [{ ts: "t1" }] }],
    null,
  );
  assert.equal(one[0].decision.chosen, "B");
  assert.deepEqual(one[0].decision.chosenOptions, ["B"]);
  assert.equal(one[0].decision.text, "Alice chose “B”");

  // Multiple choices with "- " prefix in reverse order -> normalized to card order
  const manyDash = decisions.inMessages(
    [ask, { seq: 2, ts: "t2", authorKind: "person", by: { name: "Alice" }, text: "- C\n- A", quotes: [{ ts: "t1" }] }],
    null,
  );
  assert.equal(manyDash[0].decision.chosen, undefined);
  assert.deepEqual(manyDash[0].decision.chosenOptions, ["A", "C"]);
  assert.equal(manyDash[0].decision.text, "Alice chose “A” and 1 more");

  // Multiple choices with "• " prefix in zh
  setCurrent("zh");
  const manyBullet = decisions.inMessages(
    [ask, { seq: 2, ts: "t2", authorKind: "person", by: { name: "林晓" }, text: "• A\n• B\n• C", quotes: [{ ts: "t1" }] }],
    null,
  );
  assert.deepEqual(manyBullet[0].decision.chosenOptions, ["A", "B", "C"]);
  assert.equal(manyBullet[0].decision.text, "林晓 选择了「A」及其他 2 项");

  // Unmatched line falls back to replied
  setCurrent("en");
  const unmatched = decisions.inMessages(
    [ask, { seq: 2, ts: "t2", authorKind: "person", by: { name: "Alice" }, text: "- A\n- Unknown", quotes: [{ ts: "t1" }] }],
    null,
  );
  assert.equal(unmatched[0].decision.chosenOptions, undefined);
  assert.equal(unmatched[0].decision.text, "Alice replied");

  // Single-select card never sets chosenOptions
  const singleAsk = {
    seq: 1,
    ts: "t1",
    authorKind: "agent",
    card: { type: "options", options: [{ label: "A" }, { label: "B" }] },
  };
  const singleRes = decisions.inMessages(
    [singleAsk, { seq: 2, ts: "t2", authorKind: "person", by: { name: "Alice" }, text: "A", quotes: [{ ts: "t1" }] }],
    null,
  );
  assert.equal(singleRes[0].decision.chosen, "A");
  assert.equal("chosenOptions" in singleRes[0].decision, false);
});

test("parseCall decision.answer accepts option or options[], rejects both/neither/empty", () => {
  const one = parseCall("decision.answer", { station: "st", thread: 1, seq: 2, option: " A " });
  assert.equal(one.kind, "decisionAnswer");
  assert.equal(one.option, "A");
  assert.equal("options" in one, false);

  const many = parseCall("decision.answer", { station: "st", thread: 1, seq: 2, options: [" A ", "B"] });
  assert.equal(many.kind, "decisionAnswer");
  assert.deepEqual(many.options, ["A", "B"]);
  assert.equal("option" in many, false);

  assert.throws(() => parseCall("decision.answer", { station: "st", thread: 1, seq: 2, option: "A", options: ["A"] }));
  assert.throws(() => parseCall("decision.answer", { station: "st", thread: 1, seq: 2 }));
  assert.throws(() => parseCall("decision.answer", { station: "st", thread: 1, seq: 2, options: [] }));
  assert.throws(() => parseCall("decision.answer", { station: "st", thread: 1, seq: 2, options: ["A", "  "] }));
});
