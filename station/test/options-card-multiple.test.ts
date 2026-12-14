import assert from "node:assert/strict";
import { test } from "node:test";
import { cardArg, cardSaid, hasExplicitRecommendedTag, optionsArg, optionsSaid } from "../src/sessions/args.ts";
import { matchCloseCardOption } from "../src/store/card-choice.ts";
import { questionOf } from "../src/comma/surface.ts";
import { answerOf, questionBlocks, SEND } from "../src/slack/cards.ts";
import { questionCard } from "../src/feishu/cards.ts";
import { formatCard } from "../src/telegram/surface.ts";
import { decisionBody } from "../src/group/surface.ts";
import { formatWeixinCard } from "../src/weixin/surface.ts";

test("cardArg validates multiple: true rules and keeps single-select JSON unchanged", () => {
  const single = cardArg({ type: "options", options: [{ label: "A" }, { label: "B", recommended: true }] }, undefined);
  assert.deepEqual(single, { type: "options", options: [{ label: "A" }, { label: "B", recommended: true }] });
  assert.equal("multiple" in single, false);

  const singleFalse = cardArg({ type: "options", multiple: false, options: [{ label: "A" }] }, undefined);
  assert.equal("multiple" in singleFalse, false);

  const multi = cardArg(
    {
      type: "options",
      multiple: true,
      options: [
        { label: "A", recommended: true },
        { label: "B", recommended: true },
        { label: "C" },
      ],
    },
    undefined,
  );
  assert.equal(multi.multiple, true);
  assert.equal(multi.options.length, 3);
  assert.equal(matchCloseCardOption(multi, "A"), null);

  assert.throws(() => cardArg({ type: "text", multiple: true }, undefined), /only allowed/);
  assert.throws(() => cardArg({ type: "login", login: "abc123", multiple: true }, undefined), /only allowed/);
  assert.throws(() => cardArg({ type: "options", multiple: true, options: [{ label: "Only one" }] }, undefined), /2 to 6/);
  assert.throws(
    () => cardArg({ type: "options", multiple: true, options: [{ label: "A" }, { label: "B", action: "close" }] }, undefined),
    /close/,
  );
  assert.throws(
    () => cardArg({ type: "options", options: [{ label: "A", recommended: true }, { label: "B", recommended: true }] }, undefined),
    /only one option may be recommended/,
  );
});

test("optionsArg infers recommended: true from explicit bracketed tags without rewriting labels", () => {
  for (const label of ["方案 A（推荐）", "(Recommended) Option A", "[推荐] 方案 A", "方案 A（强烈推荐）", "Option A [Strongly Recommended]", "方案 A【おすすめ】", "方案 A (추천)"]) {
    assert.equal(hasExplicitRecommendedTag(label), true, `expected tag match for ${label}`);
    const out = optionsArg([{ label }, { label: "方案 B" }]);
    assert.deepEqual(out, [{ label, recommended: true }, { label: "方案 B" }]);
  }

  // Single-select with 2 tagged options and no explicit recommended -> fail-open (no error, none auto-marked)
  const twoTagged = optionsArg([{ label: "方案 A（推荐）" }, { label: "方案 B（推荐）" }]);
  assert.deepEqual(twoTagged, [{ label: "方案 A（推荐）" }, { label: "方案 B（推荐）" }]);

  // Explicit recommended: true already present -> do not override or add extra recommended
  const explicitWins = optionsArg([{ label: "方案 A（推荐）" }, { label: "方案 B", recommended: true }]);
  assert.deepEqual(explicitWins, [{ label: "方案 A（推荐）" }, { label: "方案 B", recommended: true }]);

  // Multi-select with multiple tagged options and no explicit recommended -> all tagged marked recommended: true
  const multiTagged = cardArg(
    {
      type: "options",
      multiple: true,
      options: [{ label: "方案 A（推荐）" }, { label: "方案 B" }, { label: "(Recommended) Option C" }],
    },
    undefined,
  );
  assert.deepEqual(multiTagged, {
    type: "options",
    multiple: true,
    options: [
      { label: "方案 A（推荐）", recommended: true },
      { label: "方案 B" },
      { label: "(Recommended) Option C", recommended: true },
    ],
  });

  // Negative cases: mid-sentence or qualified text inside brackets must not match
  for (const label of ["按推荐配置执行", "方案 A（推荐但耗时久）", "Use recommended defaults", "方案 A (not recommended)"]) {
    assert.equal(hasExplicitRecommendedTag(label), false, `expected no match for ${label}`);
  }
  const negative = optionsArg([{ label: "按推荐配置执行" }, { label: "方案 A（推荐但耗时久）" }]);
  assert.deepEqual(negative, [{ label: "按推荐配置执行" }, { label: "方案 A（推荐但耗时久）" }]);
});

test("optionsSaid preserves original order and says pick one or more when multiple is true", () => {
  const opts = [
    { label: "First", recommended: true },
    { label: "Second" },
    { label: "Third", recommended: true },
  ];
  const said = cardSaid({ type: "options", multiple: true, options: opts });
  assert.ok(said.includes("pick one or more"));
  assert.ok(said.includes("1. First (recommended); 2. Second; 3. Third (recommended)"));

  const singleSaid = optionsSaid([{ label: "First", recommended: true }, { label: "Second" }]);
  assert.ok(singleSaid.includes("1. Second; 2. First (recommended)"));
});

test("Comma questionOf sets multi_select from card.multiple", () => {
  const multi = questionOf({ type: "options", multiple: true, options: [{ label: "A" }, { label: "B" }] }, "Pick any?");
  assert.equal(multi?.multi_select, true);
  const single = questionOf({ type: "options", options: [{ label: "A" }, { label: "B" }] }, "Pick one?");
  assert.equal(single?.multi_select, false);
});

test("Slack renders checkboxes without initial_options for multiple: true and parses selected_options", () => {
  const card = {
    type: "options",
    multiple: true,
    options: [
      { label: "First", recommended: true },
      { label: "Second" },
      { label: "Third" },
    ],
  };
  const blocks = questionBlocks("Choose:", card, "en");
  const actions = blocks.find((b) => b.type === "actions");
  assert.ok(actions);
  const pick = actions.elements[0];
  assert.equal(pick.type, "checkboxes");
  assert.equal("initial_options" in pick, false);
  assert.deepEqual(
    pick.options.map((o: { text: { text: string } }) => o.text.text),
    ["First", "Second", "Third"],
  );
  const btnValue = actions.elements[1].value;

  const none = answerOf({
    actions: [{ action_id: SEND, value: btnValue }],
    state: { values: { b1: { sf_pick: { selected_options: [] } } } },
  });
  assert.deepEqual(none, { said: "", field: false });

  const one = answerOf({
    actions: [{ action_id: SEND, value: btnValue }],
    state: { values: { b1: { sf_pick: { selected_options: [{ value: "1", text: { text: "Second" } }] } } } },
  });
  assert.deepEqual(one, { said: "Second", field: false });

  const many = answerOf({
    actions: [{ action_id: SEND, value: btnValue }],
    state: {
      values: {
        b1: {
          sf_pick: {
            selected_options: [
              { value: "2", text: { text: "Third" } },
              { value: "0", text: { text: "First" } },
            ],
          },
        },
      },
    },
  });
  assert.deepEqual(many, { said: "- First\n- Third", field: false });
});

test("Feishu, Telegram, and Group handle multiple: true options cards", () => {
  const card = {
    type: "options",
    multiple: true,
    options: [
      { label: "Alpha", recommended: true, detail: "First detail" },
      { label: "Beta" },
    ],
  };

  const feishu = questionCard("Pick any", card, "om_1", "en");
  const tags = feishu.body.elements.map((e: { tag: string }) => e.tag);
  assert.equal(tags.includes("button"), false);
  const mdText = feishu.body.elements.map((e: { content?: string }) => e.content ?? "").join("\n");
  assert.ok(mdText.includes("1. **Alpha** (recommended) — First detail\n2. **Beta**"));
  assert.ok(mdText.includes("Multiple choices allowed"));

  const tg = formatCard("Pick any", card, "en");
  assert.equal(tg.keyboard, null);
  assert.ok(tg.text.includes("1. Alpha (recommended) — First detail\n2. Beta"));
  assert.ok(tg.text.includes("Multiple choices allowed"));

  const wx = formatWeixinCard("Pick any", card, "en");
  assert.ok(wx.includes("1. Alpha (recommended) — First detail"));
  assert.ok(wx.includes("Multiple choices allowed"));

  const grpMulti = decisionBody("Pick any", card);
  assert.equal(grpMulti.multiple, true);
  const grpSingle = decisionBody("Pick one", { type: "options", options: [{ label: "A" }, { label: "B" }] });
  assert.equal("multiple" in grpSingle, false);
});
