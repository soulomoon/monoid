import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { draftOf, DraftRefusal, TITLE_MOST } from "../src/board-drafts.ts";
import { chatLinkId, chatOfLink, mentionLinksIn, parseMentions, serializeMentions } from "../src/refLinks.ts";
import { link as refLink, title as refTitle } from "../src/refs.ts";

describe("mention rendering milestone 1 (core-ts)", () => {
  it("refTitle folds brackets, backticks, backslashes, and whitespace", () => {
    assert.equal(refTitle("a[b]c`d`e\\f\ng\u3000h"), "a b c d e f g h");
    assert.equal(refTitle("```code```"), "code");
    assert.equal(refTitle("1234567890123456789012345"), "123456789012345678901234…");
  });

  it("chatLinkId parses /w and /o links with suffixes and rejects ?service=", () => {
    const w = chatLinkId("https://app.monoid.build/w/ws1/s/st1/chats/c%2F1?message=42");
    assert.deepEqual(w, { station: "ws1/st1", workspace: "ws1", id: "c/1", history: "", message: "?message=42" });

    const o = chatLinkId("https://app.monoid.build/o/ws2/st2/sess-9?history=run-1&entry=7");
    assert.deepEqual(o, { station: "ws2/st2", workspace: "ws2", id: "sess-9", history: "?history=run-1&entry=7", message: "" });

    const svc = "https://app.monoid.build/o/ws2/st2/sess-9?service=web-1";
    assert.equal(chatLinkId(svc), null);
    assert.equal(chatOfLink(svc), null);
    assert.equal(chatLinkId("https://example.com/docs"), null);
    assert.equal(chatLinkId("/o/ws2/st2/sess-9"), null);
  });

  it("parseMentions / serializeMentions round-trip and respect code, escapes, parens, and duplicate titles", () => {
    const l1 = "https://app.monoid.build/w/ws1/s/st1/chats/c1";
    const l2 = "https://app.monoid.build/o/ws2/st2/c2?history=h1&entry=3";
    const l3 = refLink("https://app.monoid.build", "ws1/st1", "c)paren");
    assert.equal(l3, "https://app.monoid.build/w/ws1/s/st1/chats/c%29paren");

    const dup = `see [Same](${l1}) and [Same](${l2})`;
    const shownDup = parseMentions(dup);
    assert.equal(shownDup.text, "see @Same and @Same");
    assert.equal(shownDup.mentions.length, 2);
    assert.equal(shownDup.mentions[0]!.link, l1);
    assert.equal(shownDup.mentions[1]!.link, l2);
    assert.equal(serializeMentions(shownDup), dup);

    const serializedParen = serializeMentions({
      text: "hi @Bug",
      mentions: [{ start: 3, end: 7, link: "https://app.monoid.build/w/ws1/s/st1/chats/c)paren" }],
    });
    assert.equal(serializedParen, `hi [Bug](${l3})`);
    assert.deepEqual(parseMentions(serializedParen), {
      text: "hi @Bug",
      mentions: [{ start: 3, end: 7, link: l3 }],
    });

    const svc = "https://app.monoid.build/o/ws2/st2/c2?service=job1";
    const complex =
      `before [Real](${l1}) \`[Inline](${l1})\` \\[Esc](${l1}) \\\\[Double](${l2}) ${l1} [Svc](${svc})\n` +
      `\`\`\`md\n[Fenced](${l1})\n\`\`\`\nafter`;
    const parsed = parseMentions(complex);
    assert.equal(parsed.mentions.length, 2);
    assert.equal(parsed.mentions[0]!.link, l1);
    assert.equal(parsed.mentions[1]!.link, l2);
    assert.equal(serializeMentions(parsed), complex);

    const deduped = mentionLinksIn(`[A](${l2}) [B](https://app.monoid.build/w/ws2/s/st2/chats/c2?message=9) [C](${l1})`);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0]!.link, l2);
    assert.equal(deduped[0]!.chat.station, "ws2/st2");
    assert.equal(deduped[0]!.chat.id, "c2");
    assert.equal(deduped[1]!.chat.id, "c1");
  });

  it("board draft accepts encoding:1 and rejects visible<=4000 but serialized>4000 UTF-16", () => {
    const ok = draftOf({
      id: "bd-1",
      owner: "u-alice",
      rev: 1,
      at: 1000,
      updatedAt: 1000,
      title: "ping [A](https://app.monoid.build/o/ws1/st1/c1)",
      station: "ws1/st1",
      stationName: "Maple",
      files: [],
      encoding: 1,
    });
    assert.equal("gone" in ok, false);
    if (!("gone" in ok)) assert.equal(ok.encoding, 1);

    // Visible text < 4000 UTF-16, serialized > 4000 UTF-16
    const parts: string[] = [];
    for (let i = 0; i < 60; i++) {
      parts.push(`[X](https://app.monoid.build/o/01ARZ3NDEKTSV4RRFFQ69G5FAV/st1/chat-long-identifier-${i})`);
    }
    const longSerialized = parts.join(" ");
    assert.ok(longSerialized.length > TITLE_MOST);
    assert.ok(parseMentions(longSerialized).text.length < TITLE_MOST);
    assert.throws(
      () =>
        draftOf({
          id: "bd-long",
          owner: "u-alice",
          rev: 1,
          at: 1000,
          updatedAt: 1000,
          title: longSerialized,
          station: "ws1/st1",
          stationName: "Maple",
          files: [],
          encoding: 1,
        }),
      DraftRefusal,
    );

    // Old station stripping encoding reads back without encoding
    const stripped = draftOf({
      id: "bd-1",
      owner: "u-alice",
      rev: 2,
      at: 1000,
      updatedAt: 2000,
      title: "literal @[Alpha]",
      station: "ws1/st1",
      stationName: "Maple",
      files: [],
    });
    if (!("gone" in stripped)) assert.equal(stripped.encoding, undefined);
  });
});
