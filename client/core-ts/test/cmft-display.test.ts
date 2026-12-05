import assert from "node:assert/strict";
import { test } from "node:test";
import { worded } from "../src/chat-row.ts";
import {
  cmftChannelAuthorName,
  extractLegacyCmftDisplay,
  extractLegacyCmftPreview,
  parseProviderMessageHeader,
  stripLeadingSystemReminders,
} from "../src/cmft-display.ts";
import { authorNameOf, merge } from "../src/entries.ts";

const WORDS = { untitled: "Untitled", directMessage: "DM", quotedOnly: "Quoted" };

test("cmft-display strips leading system-reminder and provider headers without touching mid-message text", () => {
  assert.equal(cmftChannelAuthorName("channel:Alice"), "Alice");
  assert.equal(cmftChannelAuthorName("channel:user"), "Comma");
  assert.equal(cmftChannelAuthorName("channel:unknown"), "Comma");

  const stripped = stripLeadingSystemReminders(
    "<system-reminder>A</system-reminder>\n<system-reminder>B</system-reminder>\nSlack message from Alice in #ops (C1):\nCheck <system-reminder>literal</system-reminder>",
  );
  const parsed = parseProviderMessageHeader(stripped);
  assert.deepEqual(parsed, {
    sender: "Alice",
    body: "Check <system-reminder>literal</system-reminder>",
  });
});

test("entries merge and authorNameOf clean legacy <cmft-event> messages and channel:user authors", () => {
  assert.equal(authorNameOf("person", "channel:user", "channel:user"), "Comma");
  assert.equal(authorNameOf("person", "channel:Alice", "channel:Alice"), "Alice");
  assert.equal(authorNameOf("person", "channel:Alice", "Alice"), "Alice");

  const legacy =
    '<cmft-event id="cft_1" event_kind="user_message" channel="slack">\n' +
    'trusted_origin: {"provider":"slack","provider_context":{"sender_name":"Alice"}}\n' +
    '</cmft-event id="cft_1">\n' +
    "--- cmft-body-cft_1 ---\n" +
    "<system-reminder>Internal prompt</system-reminder>\n" +
    "Slack message from Alice in #ops (C1):\nHello from Slack\n" +
    "--- /cmft-body-cft_1 ---";

  const extracted = extractLegacyCmftDisplay(legacy);
  assert.deepEqual(extracted, { text: "Hello from Slack", sender: "Alice" });

  const merged = merge([
    {
      n: 1,
      kind: "message",
      authorKind: "person",
      author: "channel:user",
      authorName: "channel:user",
      text: legacy,
      at: 1000,
    },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.text, "Hello from Slack");
  assert.equal(merged[0]!.authorName, "Alice");
});

test("chat-row worded cleans both full and truncated legacy <cmft-event> previews and channel: authorName", () => {
  const truncated =
    '<cmft-event id="cft_2" event_kind="user_message" channel="slack" conversation_id="conv_1">\n' +
    'trusted_origin: {"provider":"slack","source_actor_type":"user","provider_context":{"sender_name":"Alice"}}\n' +
    'reply_target: {"channel":"C1","ts":"1.2"}';
  assert.deepEqual(extractLegacyCmftPreview(truncated), {
    text: "[Slack]",
    sender: "Alice",
  });

  const row = {
    id: "channel:c:comma-2:cmft:router:p1",
    title: "Bot · Router",
    last: {
      seq: 3,
      authorKind: "person",
      author: "channel:user",
      authorName: "channel:user",
      text: truncated,
      createdAt: 2000,
    },
  };
  const out = worded(row, WORDS);
  assert.equal(out.last.text, "[Slack]");
  assert.equal(out.last.authorName, "Alice");
  // Input row must never be mutated.
  assert.equal(row.last.authorName, "channel:user");
  assert.ok(row.last.text.startsWith("<cmft-event "));
});
