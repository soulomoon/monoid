import assert from "node:assert/strict";
import { test } from "node:test";
import { quotesOf } from "../src/api/routes/hub.ts";
import { setStationCloud, setStationLang, stationLang, tr } from "../src/ops/i18n.ts";
import { modelName } from "../src/ops/model-name.ts";
import { checkedPolicy, defaultPolicy } from "../src/sessions/archive-policy.ts";
import { renderProposalText } from "../src/sessions/projects.ts";

const HAN = /\p{Script=Han}/u;

test("non-Chinese station language renders cards, archive policy, quotes, model effort, and proposals without Chinese", () => {
  const prevLang = stationLang();
  try {
    setStationLang("en");
    setStationCloud("https://app.monoid.build");

    // Archive policy defaults & validation errors in English.
    const pol = defaultPolicy();
    assert.ok(!HAN.test(pol.policy), `expected English default policy, got: ${pol.policy}`);
    assert.equal(pol.options.length, 8);
    for (const o of pol.options) {
      assert.ok(!HAN.test(o.name) && !HAN.test(o.rubric), `unexpected Han in option ${o.id}: ${o.name}`);
    }
    assert.throws(() => checkedPolicy({ policy: "", options: [] }), (err: Error) => !HAN.test(err.message));

    // Quote fallback author follows station language.
    const [q] = quotesOf([{ text: "earlier" }]);
    assert.equal(q?.author, "Message");

    // Model fusion sidekick effort uses English wording matching core-ts.
    assert.equal(modelName("fusion-claude-opus-4-6-sidekick-claude-sonnet-4-6-xhigh"), "Opus 4.6 + Sonnet 4.6 (Extra high)");

    // Project proposal preserves stable marker and uses English text.
    const proposal = renderProposalText(
      { link: () => undefined } as any,
      { id: 1, surface: "slack", home: null } as any,
      "chat:c-1",
      { id: "p1", name: "infra", status: "pending", note: "Build infra" },
    );
    assert.match(proposal, /\[#p1\]/);
    assert.ok(!HAN.test(proposal), `unexpected Han in proposal: ${proposal}`);

    // All six approval card families + list separator render in English with no unresolved placeholders and apply monoid branding.
    const cardSamples = [
      tr("en", "station.vault.card.hintApprove"),
      tr("en", "station.signin.card.title", { site: "github.com", reason: "Check CI" }),
      tr("en", "station.adb.card.title", { whose: "Alice's phone", reason: "Run tests" }),
      tr("en", "station.rig.card.titleDevice", { device: "pixel", rig: "lab-mac", reason: "Verify UI" }),
      tr("en", "station.mcp.card.confirm"),
      tr("en", "station.password.card.title", { label: "GitHub", reason: "Run CI" }),
      tr("en", "station.list.separator"),
    ];
    for (const s of cardSamples) {
      assert.ok(!HAN.test(s), `unexpected Han in English card string: ${s}`);
      assert.ok(!/\{[a-zA-Z0-9_]+\}/.test(s), `unresolved placeholder left in English card string: ${s}`);
    }
    assert.match(cardSamples[0]!, /monoid/);
    assert.ok(!cardSamples[0]!.includes("still.fail"));
  } finally {
    setStationCloud(null);
    setStationLang(prevLang);
  }
});
