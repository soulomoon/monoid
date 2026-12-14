// Dual-core differential parity test for mention link identity, parse/serialize, and ref_title:
// Pion `words` (via `parity_cli`) vs TypeScript `client/core-ts/src/refLinks.ts` & `refs.ts`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { chatLinkId, mentionLinksIn, parseMentions, serializeMentions } from "../../../client/core-ts/src/refLinks.ts";
import { title as refTitle } from "../../../client/core-ts/src/refs.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(__dirname, "..");
// (one build shared by the suites a run takes together, `PION_PARITY_BIN`, else its own)
const BIN = process.env.PION_PARITY_BIN || path.join(CORE_DIR, "target", "parity_cli_mentions");

function findPionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const home = process.env.HOME || "";
  for (const cand of [
    path.join(home, ".cache", "shelf", "pion-57380b7aa9", "out", "pionc"),
    path.join(home, ".cache", "shelf", "pion-6e7ad618", "bin", "pionc"),
    "pionc",
  ]) {
    if (cand === "pionc" || fs.existsSync(cand)) return cand;
  }
  return "pionc";
}

function buildParityCli() {
  if (process.env.PION_PARITY_BIN) return;
  const pionc = findPionc();
  const r = spawnSync(pionc, ["build", path.join(CORE_DIR, "packages", "parity_cli"), "-o", BIN], {
    cwd: CORE_DIR,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`failed to build parity_cli: ${r.stderr || r.stdout}`);
  }
}

function askBatch(requests) {
  const input = requests.map((req) => JSON.stringify(req)).join("\n") + "\n";
  const r = spawnSync(BIN, [], { input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`parity_cli failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("mention link identity & parser parity (Pion words vs core-ts)", () => {
  buildParityCli();

  it("chatLinkId parity across /w, /o, suffixes, ?service=, relative and non-chat links", () => {
    const hrefs = [
      "https://app.monoid.build/w/ws1/s/st1/chats/c1",
      "https://app.monoid.build/w/ws1/s/st1/chats/c%2F1?message=42",
      "https://app.monoid.build/w/ws1/s/st1/chats/c%291?history=run-1&entry=5",
      "/w/ws1/s/st1/chats/rel-chat",
      "https://app.monoid.build/o/ws2/st2/sess-9",
      "https://app.monoid.build/o/ws2/st2/sess-9?history=h1&entry=3",
      "https://app.monoid.build/o/ws2/st2/sess-9?message=99",
      "https://app.monoid.build/o/ws2/st2/sess-9?service=web-1",
      "https://app.monoid.build/o/ws2/st2/sess-9?foo=1&service=web-2",
      "/o/ws2/st2/sess-9",
      "https://example.com/w/ws1/s/st1/screen/sc1",
      "https://example.com/docs",
      "",
    ];
    const replies = askBatch(hrefs.map((href, i) => ({ id: i + 1, op: "words.chatLinkId", args: { href } })));
    for (let i = 0; i < hrefs.length; i++) {
      const pionVal = replies[i].ok;
      const tsVal = chatLinkId(hrefs[i]);
      assert.deepEqual(pionVal, tsVal, `chatLinkId mismatch for ${hrefs[i]}`);
    }
  });

  it("parseMentions, mentionLinksIn, and refTitle parity", () => {
    const l1 = "https://app.monoid.build/w/ws1/s/st1/chats/c1";
    const l2 = "https://app.monoid.build/o/ws2/st2/c2?history=h1&entry=3";
    const l3 = "https://app.monoid.build/w/ws2/s/st2/chats/c2?message=7";
    const svc = "https://app.monoid.build/o/ws2/st2/c2?service=job1";
    const docs = [
      "",
      `see [Same](${l1}) and [Same](${l2})`,
      `before [Real](${l1}) \`[Inline](${l1})\` \\[Esc](${l1}) \\\\[Double](${l2}) ${l1} [Svc](${svc})\n\`\`\`md\n[Fenced](${l1})\n\`\`\`\nafter`,
      `[A](${l2}) [B](${l3}) [C](${l1})`,
      `😀 [Emoji 🚀](${l1}) tail`,
      // P1 #4: adjacent ordinary Markdown link + chat link must NOT swallow the ordinary link
      `[docs](https://example.com)[chat](${l2})`,
      `[docs](https://example.com) [chat](${l1}) [other](https://example.com/a)[next](${l3})`,
      // P1 #5: single backtick crossing a newline must NOT swallow a mention on the next line
      `\`unclosed\n[NextLine](${l2}) tail\``,
      `\`same line [Inside](${l1})\`\n\`cross\n[Outside](${l2})\``,
    ];
    const parseReplies = askBatch(docs.map((text, i) => ({ id: i + 1, op: "words.parseMentions", args: { text } })));
    const linkReplies = askBatch(docs.map((text, i) => ({ id: i + 1, op: "words.mentionLinksIn", args: { text } })));
    for (let i = 0; i < docs.length; i++) {
      const tsShown = parseMentions(docs[i]);
      assert.deepEqual(parseReplies[i].ok, tsShown, `parseMentions mismatch on doc[${i}]`);
      assert.equal(serializeMentions(tsShown), docs[i], `TS round-trip doc[${i}]`);
      const tsLinks = mentionLinksIn(docs[i]).map((x) => ({
        link: x.link,
        station: x.chat.station,
        workspace: x.chat.workspace,
        id: x.chat.id,
        history: x.chat.history,
        message: x.chat.message,
      }));
      assert.deepEqual(linkReplies[i].ok, tsLinks, `mentionLinksIn mismatch on doc[${i}]`);
    }
    // Explicit assertions for P1 #4 & P1 #5
    const adj = parseMentions(`[docs](https://example.com)[chat](${l2})`);
    assert.equal(adj.text, "[docs](https://example.com)@chat");
    assert.equal(adj.mentions.length, 1);
    assert.equal(adj.mentions[0].link, l2);
    const crossLine = parseMentions(`\`unclosed\n[NextLine](${l2}) tail\``);
    assert.equal(crossLine.mentions.length, 1);
    assert.equal(crossLine.mentions[0].link, l2);

    const titles = ["plain", "a[b]c`d`e\\f\ng\u3000h", "```code```", "1234567890123456789012345"];
    const titleReplies = askBatch(titles.map((full, i) => ({ id: i + 1, op: "words.refTitle", args: { lang: "en", full } })));
    for (let i = 0; i < titles.length; i++) {
      assert.equal(titleReplies[i].ok, refTitle(titles[i]), `refTitle mismatch for ${titles[i]}`);
    }

    const originCases = [
      { origin: "https://app.youdid.wtf", href: "https://app.still.fail/o/ws/st/c-1" },
      { origin: "https://app.youdid.wtf", href: "https://app.stillfail/o/ws/st/c-1" },
      { origin: "https://cloud.example.com", href: "https://cloud.example.com/o/other/st/chat%3Ac-1" },
      { origin: "https://cloud.example.com", href: "https://app.still.fail/o/other/st/chat%3Ac-1" },
      { origin: "http://10.0.2.2:8877", href: "http://10.0.2.2:8877/o/ws/st/c-1" },
      { origin: "https://cloud.example.com", href: "https://cloud.example.com/o/ws/st/c-1?service=job1" },
    ];
    const cidReplies = askBatch(originCases.map((c, i) => ({ id: i + 1, op: "words.chatLinkId", args: c })));
    const pmReplies = askBatch(originCases.map((c, i) => ({ id: i + 1, op: "words.parseMentions", args: { text: `[D1](${c.href})`, origin: c.origin } })));
    const mlReplies = askBatch(originCases.map((c, i) => ({ id: i + 1, op: "words.mentionLinksIn", args: { text: `[D1](${c.href})`, origin: c.origin } })));
    for (let i = 0; i < originCases.length; i++) {
      const { origin, href } = originCases[i];
      assert.deepEqual(cidReplies[i].ok, chatLinkId(href, origin), `chatLinkId origin mismatch case[${i}]`);
      assert.deepEqual(pmReplies[i].ok, parseMentions(`[D1](${href})`, origin), `parseMentions origin mismatch case[${i}]`);
      const tsLinks = mentionLinksIn(`[D1](${href})`, origin).map((x) => ({
        link: x.link,
        station: x.chat.station,
        workspace: x.chat.workspace,
        id: x.chat.id,
        history: x.chat.history,
        message: x.chat.message,
      }));
      assert.deepEqual(mlReplies[i].ok, tsLinks, `mentionLinksIn origin mismatch case[${i}]`);
    }
  });
});
