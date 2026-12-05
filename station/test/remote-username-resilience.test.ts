// Remote connect metadata lookups (userName/userEmail/userOf/channelName) reuse NameBook and in-memory caches
// and degrade to null on peer disconnects instead of failing message delivery (`session task failed`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { channelKey, personKey } from "../src/connects/keys.ts";
import { NameBook } from "../src/connects/names.ts";
import { RemoteSurface, type Described } from "../src/connects/remote.ts";
import { PeerGone } from "../src/mesh/peer.ts";
import { formatDelivery, handedWithChoices, type SessionDeps } from "../src/sessions/actor.ts";

const DESCRIBED: Described = {
  kind: "feishu",
  workspace: "ws1",
  mode: "multi-session",
  requireMention: true,
  bind: { runtime: "claude" },
  botUserId: "ou_bot",
  botId: "cli_bot",
  botName: "Bot",
  identity: null,
  platform: "feishu",
  team: null,
  cards: true,
  loginCards: false,
  mention: ["<at id=", "></at>"],
  link: null,
  has: ["userName", "userEmail", "userOf", "channelName", "working", "standsAt"],
};

test("RemoteSurface metadata lookups return null on PeerGone, retry on recovery, and cache hits + NameBook entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-names-"));
  try {
    const connectId = "feishu1@st-origin";
    const namesPath = join(dir, "feishu-names.json");
    writeFileSync(namesPath, JSON.stringify({
      [personKey(connectId, "ou_book")]: { person: { name: "Book User", email: "book@example.com" }, at: 1 },
      [channelKey(connectId, "oc_book")]: { channel: "general", at: 1 },
    }));
    const book = new NameBook(namesPath);
    let fail = true;
    let flakyChannelCalls = 0;
    const calls: string[] = [];
    const surface = new RemoteSurface(
      connectId,
      { id: "feishu1", origin: "st-origin" },
      "st-origin",
      DESCRIBED,
      async (_station, req) => {
        calls.push(`${req.op}:${String(req.args?.[0] ?? "")}`);
        if (fail) throw new PeerGone();
        if (req.op === "userName") return { result: "Remote Lin" };
        if (req.op === "userEmail") return { result: "lin@example.com" };
        if (req.op === "userOf") return { result: "ou_lin" };
        if (req.op === "channelName") {
          if (req.args?.[0] === "oc_flaky") {
            flakyChannelCalls++;
            return { result: flakyChannelCalls === 1 ? null : "eng-ops" };
          }
          return { result: req.args?.[0] === "oc_dm" ? null : "eng-ops" };
        }
        return { result: null };
      },
      book,
    );

    // Entries already present in NameBook resolve with zero remote RPCs even while the peer is down.
    assert.equal(await surface.userName("ou_book"), "Book User");
    assert.equal(await surface.userEmail("ou_book"), "book@example.com");
    assert.equal(await surface.channelName("oc_book"), "general");
    assert.deepEqual(calls, []);

    // Uncached lookups degrade to null instead of throwing PeerGone, and are not negatively cached.
    assert.equal(await surface.userName("ou_lin"), null);
    assert.equal(await surface.userEmail("ou_lin"), null);
    assert.equal(await surface.userOf("lin@example.com"), null);
    assert.equal(await surface.channelName("oc_ops"), null);
    assert.equal(calls.length, 4);

    // Once the peer recovers, retries succeed and subsequent reads hit the in-memory cache with 0 extra RPCs.
    fail = false;
    assert.equal(await surface.userName("ou_lin"), "Remote Lin");
    assert.equal(await surface.userEmail("ou_lin"), "lin@example.com");
    assert.equal(await surface.userOf("LIN@example.com"), "ou_lin");
    assert.equal(await surface.channelName("oc_ops"), "eng-ops");
    const afterWarm = calls.length;
    assert.equal(await surface.userName("ou_lin"), "Remote Lin");
    assert.equal(await surface.userEmail("ou_lin"), "lin@example.com");
    assert.equal(await surface.userOf("lin@example.com"), "ou_lin");
    assert.equal(await surface.channelName("oc_ops"), "eng-ops");
    assert.equal(calls.length, afterWarm, "cached lookups must not issue repeat RPCs");

    // A null channelName reply (e.g. transient upstream API degradation) is never negatively cached.
    assert.equal(await surface.channelName("oc_flaky"), null);
    assert.equal(await surface.channelName("oc_flaky"), "eng-ops");
    const afterFlaky = calls.length;
    assert.equal(await surface.channelName("oc_flaky"), "eng-ops");
    assert.equal(calls.length, afterFlaky, "non-null channelName hit must be cached after recovery");

    await book.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatDelivery and handedWithChoices deliver with fallback author id even when chat.userName rejects", async () => {
  const deps = {
    store: {
      heardThreads: () => [],
      postsAfter: () => [null],
      deferredFiles: () => new Map(),
      untoldWidgetModels: () => [],
      untoldCardChoices: () => [{ thread: 1, where: ["oc_1", "om_1"], ts: "om_card", question: "Deploy?", by: "ou_lin", option: "Ship it", at: 1_796_000_000_000 }],
      threadSessions: () => [{ session: "feishu1@st-origin:oc_1:om_1", connect: "feishu1@st-origin" }],
      markCardChoicesTold: () => {},
      untoldMovedNote: () => null,
      getSession: () => null,
      now: () => 1_796_000_000_000,
    },
    chat: () => ({
      botName: () => "Bot",
      botUserId: () => "ou_bot",
      mention: (u: string) => `<at id=${u}></at>`,
      userName: async () => { throw new PeerGone(); },
    }),
    deliveryCardState: async () => null,
  } as unknown as SessionDeps;

  const [text] = await formatDelivery(
    deps,
    "feishu1@st-origin:oc_1:om_1",
    [{
      connect: "feishu1@st-origin",
      surface: "feishu:app1",
      channel: "oc_1",
      threadTs: "om_1",
      hasDeferred: false,
      message: {
        thread: 1,
        n: 1,
        ts: "om_2",
        authorKind: "person",
        author: "ou_lin",
        text: "please check the build",
        attachments: [],
        quotes: [],
        at: 1_796_000_000_000,
      },
    }],
    new AbortController().signal,
  );
  assert.match(text, /please check the build/);
  assert.match(text, /from="ou_lin"/);

  const [withChoices] = await handedWithChoices(deps, "feishu1@st-origin:oc_1:om_1", 1_796_000_000_000, text);
  assert.match(withChoices, /ou_lin/);
  assert.match(withChoices, /Ship it/);
});
