import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  type FetchLike,
  ITEM_TYPE,
  MAX_ENCRYPTED_MEDIA_BYTES,
  MAX_MEDIA_BYTES,
  MESSAGE_TYPE,
  SESSION_EXPIRED_ERRCODE,
  WeixinApiError,
  WeixinClient,
  WeixinSessionExpiredError,
  aesEcbPaddedSize,
  assertTrustedIlinkUrl,
  assertTrustedRedirectHost,
  assertTrustedWeixinCdnUrl,
  decryptAesEcb,
  encryptAesEcb,
  filterWeixinMarkdown,
  parseAesKey,
} from "../src/weixin/client.ts";
import { WeixinState } from "../src/weixin/state.ts";
import { WeixinRegistrations } from "../src/weixin/register.ts";
import {
  WeixinSurface,
  decodeCdnDescriptor,
  encodeCdnDescriptor,
  formatWeixinCard,
  parseWeixinMessage,
  splitWeixinText,
} from "../src/weixin/surface.ts";
import { makeWeixin, weixinStateKey } from "../src/weixin/index.ts";
import { weixinEntry, weixinRoutes } from "../src/api/routes/weixin.ts";
import { connectRoutes } from "../src/api/routes/connects.ts";
import { parseThreadAddress } from "../src/agents/instructions.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { NameBook } from "../src/connects/names.ts";
import type { ChatEvent } from "../src/sessions/chat.ts";
import { Hub } from "../src/sessions/hub.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";
import { FakeChat, FakeDriver } from "./hub-fakes.ts";
import { settle, testClock } from "./hub-fakes.ts";

type FakeState = {
  qrCount: number;
  qrStatuses: Array<Record<string, unknown>>;
  verifyCodesSeen: string[];
  updatesQueue: Array<Record<string, unknown> | ((cursor: string) => Record<string, unknown>)>;
  updatesCursors: string[];
  sentMessages: Array<Record<string, unknown>>;
  typingCalls: Array<Record<string, unknown>>;
  uploadedBlobs: Map<string, Buffer>;
  downloadBlobs: Map<string, Buffer>;
  uploadFullUrlOverride: string | null;
  notifyStartCalls: number;
  notifyStopCalls: number;
  customHandler: ((url: URL, init?: RequestInit) => Response | Promise<Response> | null) | null;
};

/// In-memory trusted-origin iLink/CDN transport (zero sockets, zero timers).
function makeFakeIlink() {
  const state: FakeState = {
    qrCount: 0,
    qrStatuses: [],
    verifyCodesSeen: [],
    updatesQueue: [],
    updatesCursors: [],
    sentMessages: [],
    typingCalls: [],
    uploadedBlobs: new Map(),
    downloadBlobs: new Map(),
    uploadFullUrlOverride: null,
    notifyStartCalls: 0,
    notifyStopCalls: 0,
    customHandler: null,
  };
  let uploadSeq = 0;
  let updatesWaiters: Array<() => void> = [];

  const wakeUpdates = () => {
    const list = updatesWaiters;
    updatesWaiters = [];
    for (const w of list) w();
  };

  const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });

  const doFetch: FetchLike = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (state.customHandler) {
      const custom = await state.customHandler(url, init);
      if (custom) return custom;
    }

    const bodyText =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString("utf8")
          : "";
    const bodyBuf =
      init?.body instanceof Uint8Array
        ? Buffer.from(init.body)
        : typeof init?.body === "string"
          ? Buffer.from(init.body, "utf8")
          : Buffer.alloc(0);

    if (url.pathname === "/ilink/bot/get_bot_qrcode" && method === "POST") {
      state.qrCount += 1;
      return json(200, {
        qrcode: `qr-code-${state.qrCount}`,
        qrcode_img_content: `https://weixin.qq.com/x/qr-${state.qrCount}`,
      });
    }
    if (url.pathname === "/ilink/bot/get_qrcode_status" && method === "GET") {
      const vc = url.searchParams.get("verify_code");
      if (vc !== null) state.verifyCodesSeen.push(vc);
      const next = state.qrStatuses.shift() ?? { status: "wait" };
      return json(200, next);
    }
    if (url.pathname === "/ilink/bot/msg/notifystart") {
      state.notifyStartCalls += 1;
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/msg/notifystop") {
      state.notifyStopCalls += 1;
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/getupdates") {
      const parsed = bodyText ? (JSON.parse(bodyText) as { get_updates_buf?: string }) : {};
      const cursor = parsed.get_updates_buf ?? "";
      state.updatesCursors.push(cursor);
      const next = state.updatesQueue.shift();
      if (next !== undefined) {
        return json(200, typeof next === "function" ? next(cursor) : next);
      }
      // Suspend until aborted or another batch is pushed.
      await new Promise<void>((resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          return;
        }
        const onAbort = () => {
          updatesWaiters = updatesWaiters.filter((w) => w !== onWake);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        };
        const onWake = () => {
          sig?.removeEventListener("abort", onAbort);
          resolve();
        };
        sig?.addEventListener("abort", onAbort, { once: true });
        updatesWaiters.push(onWake);
      });
      const after = state.updatesQueue.shift();
      if (after !== undefined) {
        return json(200, typeof after === "function" ? after(cursor) : after);
      }
      return json(200, { ret: 0, msgs: [] });
    }
    if (url.pathname === "/ilink/bot/sendmessage") {
      state.sentMessages.push(JSON.parse(bodyText));
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/getconfig") {
      return json(200, { ret: 0, typing_ticket: "ticket-abc" });
    }
    if (url.pathname === "/ilink/bot/sendtyping") {
      state.typingCalls.push(JSON.parse(bodyText));
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/getuploadurl") {
      uploadSeq += 1;
      const param = `up-param-${uploadSeq}`;
      return json(200, {
        ret: 0,
        upload_param: param,
        upload_full_url: state.uploadFullUrlOverride ?? `${DEFAULT_CDN_BASE_URL}/upload?encrypted_query_param=${param}`,
      });
    }
    if (url.pathname === "/c2c/upload") {
      const key = `dl-param-${uploadSeq}`;
      state.uploadedBlobs.set(key, bodyBuf);
      return new Response(null, { status: 200, headers: { "x-encrypted-param": key } });
    }
    if (url.pathname === "/c2c/download") {
      const p = url.searchParams.get("encrypted_query_param") ?? "";
      const blob = state.downloadBlobs.get(p) ?? state.uploadedBlobs.get(p);
      if (!blob) return new Response("not found", { status: 404 });
      return new Response(new Uint8Array(blob), {
        status: 200,
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(blob.byteLength) },
      });
    }
    return new Response("not found", { status: 404 });
  };

  return {
    baseUrl: DEFAULT_BASE_URL,
    cdnBaseUrl: DEFAULT_CDN_BASE_URL,
    state,
    fetch: doFetch,
    pushUpdates(entry: Record<string, unknown> | ((cursor: string) => Record<string, unknown>)) {
      state.updatesQueue.push(entry);
      wakeUpdates();
    },
  };
}

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "stillfail-weixin-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("weixin client crypto, helpers & security", () => {
  it("encrypts and decrypts AES-128-ECB with PKCS#7 padding and parses all AES key encodings", () => {
    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const plain = Buffer.from("hello 微信 CDN!", "utf8");
    const enc = encryptAesEcb(plain, key);
    assert.equal(enc.length, aesEcbPaddedSize(plain.length));
    assert.deepEqual(decryptAesEcb(enc, key), plain);

    assert.deepEqual(parseAesKey(null, "00112233445566778899aabbccddeeff"), key);
    assert.deepEqual(parseAesKey(key.toString("base64"), null), key);
    assert.deepEqual(parseAesKey(Buffer.from("00112233445566778899aabbccddeeff", "ascii").toString("base64"), null), key);
  });

  it("filters markdown, splits long messages, formats options/text/login cards, and parses WeChat thread addresses", () => {
    assert.equal(
      filterWeixinMarkdown("##### Heading\n\n*中文斜体* ![alt](https://example.com/a.png)\n```ts\nconst x = 1;\n```"),
      "Heading\n\n中文斜体 alt\n```ts\nconst x = 1;\n```",
    );
    const chunks = splitWeixinText("a".repeat(30) + "\n\n" + "b".repeat(30), 40);
    assert.deepEqual(chunks, ["a".repeat(30), "b".repeat(30)]);
    assert.equal(
      formatWeixinCard("Pick one", { type: "options", options: [{ label: "Yes", detail: "Do it" }, { label: "No" }] }),
      "Pick one\n\n1. Yes — Do it\n2. No",
    );
    assert.equal(
      formatWeixinCard("Enter API key", { type: "text", placeholder: "sk_test_..." }),
      "Enter API key\n\nReply directly (e.g. sk_test_...)",
    );
    assert.equal(
      formatWeixinCard("Sign in to GitHub", { type: "login", page: { url: "https://github.com/login/device", code: "ABCD-1234" } }),
      "Sign in to GitHub\n\nSign in: https://github.com/login/device\nCode: ABCD-1234",
    );
    assert.deepEqual(parseThreadAddress("o9cq80_abc@im.wechat/o9cq80_abc@im.wechat"), [
      "o9cq80_abc@im.wechat",
      "o9cq80_abc@im.wechat",
    ]);
    assert.deepEqual(parseThreadAddress("wxid_abc123/wxid_abc123"), ["wxid_abc123", "wxid_abc123"]);
    assert.equal(parseThreadAddress("o9cq80_abc@im.wechat/other@im.wechat"), null);
  });

  it("parses inbound text, quoted ref_msg, image, voice, file, and video items", () => {
    const parsed = parseWeixinMessage({
      message_id: 42,
      from_user_id: "user1@im.wechat",
      item_list: [
        {
          type: ITEM_TYPE.TEXT,
          text_item: { text: "Reply text" },
          ref_msg: { title: "Quoted", message_item: { text_item: { text: "Original msg" } } },
        },
        {
          type: ITEM_TYPE.IMAGE,
          image_item: {
            aeskey: "00112233445566778899aabbccddeeff",
            hd_size: 1234,
            media: { encrypt_query_param: "p-img" },
          },
        },
        {
          type: ITEM_TYPE.VOICE,
          voice_item: { text: "Transcribed voice" },
        },
        {
          type: ITEM_TYPE.FILE,
          file_item: {
            file_name: "spec.pdf",
            len: "99",
            media: {
              full_url: "https://novac2c.cdn.weixin.qq.com/c2c/spec",
              aes_key: Buffer.alloc(16, 1).toString("base64"),
            },
          },
        },
      ],
    });
    assert.equal(parsed.text, "[Quote: Original msg]\nReply text\nTranscribed voice");
    assert.equal(parsed.files.length, 2);
    assert.equal(parsed.files[0]!.name, "image-42-1.jpg");
    assert.deepEqual(decodeCdnDescriptor(parsed.files[0]!.url!), {
      encryptQueryParam: "p-img",
      aesKeyHex: "00112233445566778899aabbccddeeff",
    });
    assert.equal(parsed.files[1]!.name, "spec.pdf");
    assert.equal(parsed.files[1]!.size, 99);
    assert.deepEqual(decodeCdnDescriptor(encodeCdnDescriptor({ fullUrl: "https://x" })), { fullUrl: "https://x" });
  });

  it("pins trusted HTTPS iLink/CDN origins and rejects untrusted URLs, redirects, and token-bearing origin edits", async () => {
    assert.equal(assertTrustedIlinkUrl("https://ilinkai.weixin.qq.com/"), "https://ilinkai.weixin.qq.com");
    assert.equal(assertTrustedIlinkUrl("https://sz-ilink.weixin.qq.com"), "https://sz-ilink.weixin.qq.com");
    assert.equal(assertTrustedRedirectHost("sz.ilinkai.weixin.qq.com"), "https://sz.ilinkai.weixin.qq.com");
    assert.equal(assertTrustedWeixinCdnUrl("https://novac2c.cdn.weixin.qq.com/c2c"), "https://novac2c.cdn.weixin.qq.com/c2c");
    assert.equal(assertTrustedWeixinCdnUrl("https://mmbiz.qpic.cn/img"), "https://mmbiz.qpic.cn/img");

    assert.throws(() => assertTrustedIlinkUrl("http://ilinkai.weixin.qq.com"), WeixinApiError);
    assert.throws(() => assertTrustedIlinkUrl("https://evil.example.com"), WeixinApiError);
    assert.throws(() => assertTrustedIlinkUrl("https://ilinkai.weixin.qq.com.evil.com"), WeixinApiError);
    assert.throws(() => assertTrustedIlinkUrl("https://user:pass@ilinkai.weixin.qq.com"), WeixinApiError);
    assert.throws(() => assertTrustedIlinkUrl("https://ilinkai.weixin.qq.com:8443"), WeixinApiError);
    assert.throws(() => assertTrustedRedirectHost("evil.example.com"), WeixinApiError);
    assert.throws(() => assertTrustedWeixinCdnUrl("https://evil.example.com/c2c"), WeixinApiError);

    // Reject untrusted upload_full_url returned by provider
    const fake = makeFakeIlink();
    fake.state.uploadFullUrlOverride = "https://evil.example.com/steal";
    const dir = makeTemp();
    const f = join(dir, "a.txt");
    writeFileSync(f, "hi");
    const client = new WeixinClient({ token: "tok", fetch: fake.fetch });
    await assert.rejects(() => client.uploadFile("alice@im.wechat", f), /untrusted WeChat upload_full_url host/);

    // Reject untrusted redirect on media download
    fake.state.customHandler = (url) => {
      if (url.pathname === "/c2c/redir-evil") {
        return new Response(null, { status: 302, headers: { Location: "https://evil.example.com/payload" } });
      }
      return null;
    };
    await assert.rejects(
      () => client.downloadMedia({ fullUrl: `${DEFAULT_CDN_BASE_URL}/redir-evil` }),
      /untrusted WeChat media redirect host/,
    );

    // weixinEntry rejects changing baseUrl or cdnBaseUrl origin while keeping saved bearer token
    const existing = {
      token: "saved-secret-token",
      botId: "bot-1@im.bot",
      baseUrl: "https://ilinkai.weixin.qq.com",
      cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
    };
    assert.throws(
      () => weixinEntry({ baseUrl: "https://sz.ilinkai.weixin.qq.com" }, existing),
      /requires rebinding/,
    );
    assert.throws(
      () => weixinEntry({ cdnBaseUrl: "https://other.cdn.weixin.qq.com/c2c" }, existing),
      /requires rebinding/,
    );
    assert.throws(
      () => weixinEntry({ baseUrl: "https://evil.example.com" }, existing),
      /untrusted WeChat baseUrl host/,
    );
  });

  it("caps streaming media downloads before buffering and omits raw provider error bodies", async () => {
    const fake = makeFakeIlink();
    let chunksPulled = 0;
    fake.state.customHandler = (url) => {
      if (url.pathname === "/c2c/huge-stream") {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(new Uint8Array(1024));
            if (chunksPulled >= 20) controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url.pathname === "/c2c/huge-header") {
        return new Response(new Uint8Array(8), { status: 200, headers: { "Content-Length": "999999999" } });
      }
      if (url.pathname === "/ilink/bot/getupdates") {
        return new Response("SENSITIVE_RAW_PROVIDER_BODY_SECRET", { status: 502 });
      }
      return null;
    };
    const client = new WeixinClient({ token: "tok", fetch: fake.fetch });

    await assert.rejects(
      () => client.downloadMedia({ fullUrl: `${DEFAULT_CDN_BASE_URL}/huge-stream` }, { maxBytes: 2500 }),
      /exceeds size limit/,
    );
    assert.ok(chunksPulled <= 4, `expected stream abort early, pulled ${chunksPulled} chunks`);

    await assert.rejects(
      () => client.downloadMedia({ fullUrl: `${DEFAULT_CDN_BASE_URL}/huge-header` }, { maxBytes: 2500 }),
      /exceeds size limit/,
    );

    await assert.rejects(
      () => client.getUpdates(""),
      (err: unknown) => {
        assert.ok(err instanceof WeixinApiError);
        assert.equal(err.code, 502);
        assert.ok(!err.message.includes("SENSITIVE_RAW_PROVIDER_BODY_SECRET"), "raw body must not leak into error");
        return true;
      },
    );
  });
});

describe("weixin surface: allowlist, durable ack, media, and -14 expiry", () => {
  it("admits only the bound user, persists cursor & context_token, handles media and typing", async () => {
    const fake = makeFakeIlink();
    const dir = makeTemp();
    const time = testClock();
    const mediaKey = Buffer.from("ffeeddccbbaa99887766554433221100", "hex");
    const rawImage = Buffer.from("fake-jpeg-bytes-12345");
    fake.state.downloadBlobs.set("img-enc-1", encryptAesEcb(rawImage, mediaKey));

    fake.pushUpdates({
      ret: 0,
      get_updates_buf: "cursor-1",
      msgs: [
        // Unauthorized sender must be dropped and never wake Hub
        {
          message_id: 999,
          from_user_id: "stranger@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: MESSAGE_TYPE.USER,
          context_token: "ctx-stranger",
          item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "unauthorized prompt" } }],
        },
        // Message addressed to another bot must be dropped
        {
          message_id: 1000,
          from_user_id: "alice@im.wechat",
          to_user_id: "other-bot@im.bot",
          message_type: MESSAGE_TYPE.USER,
          item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "wrong bot" } }],
        },
        // Authorized bound user message
        {
          message_id: 1001,
          from_user_id: "alice@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: MESSAGE_TYPE.USER,
          context_token: "ctx-alice-1",
          item_list: [
            { type: ITEM_TYPE.TEXT, text_item: { text: "你好" } },
            {
              type: ITEM_TYPE.IMAGE,
              image_item: {
                aeskey: mediaKey.toString("hex"),
                hd_size: rawImage.length,
                media: { encrypt_query_param: "img-enc-1" },
              },
            },
          ],
        },
        // Duplicate should be ignored
        {
          message_id: 1001,
          from_user_id: "alice@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: MESSAGE_TYPE.USER,
          context_token: "ctx-alice-1",
          item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "你好" } }],
        },
      ],
    });

    const state = new WeixinState(join(dir, "weixin-state.json"));
    const book = new NameBook(join(dir, "weixin-names.json"));
    const surface = new WeixinSurface({
      connect: "wx-1",
      stateKey: "ws|bot-1@im.bot|bind-1",
      token: "bot-tok",
      botId: "bot-1@im.bot",
      userId: "alice@im.wechat",
      state,
      book,
      fetch: fake.fetch,
      clock: time.clock,
      backoffMs: 100,
    });

    try {
      const events: ChatEvent[] = [];
      await surface.start(async (ev) => {
        events.push(ev);
      });
      await settle();

      assert.equal(events.length, 1);
      const ev = events[0]!;
      assert.equal(ev.type, "message");
      assert.equal(ev.message.channel, "alice@im.wechat");
      assert.equal(ev.message.threadTs, "alice@im.wechat");
      assert.equal(ev.message.text, "你好");
      assert.equal(ev.message.files?.length, 1);
      assert.equal(state.cursor("ws|bot-1@im.bot|bind-1"), "cursor-1");
      assert.equal(state.contextToken("ws|bot-1@im.bot|bind-1", "alice@im.wechat"), "ctx-alice-1");
      assert.equal(state.contextToken("ws|bot-1@im.bot|bind-1", "stranger@im.wechat"), undefined);

      // Download encrypted inbound image
      const downloaded = await surface.download(ev.message.files![0]!);
      assert.deepEqual(Buffer.from(downloaded), rawImage);

      // Post reply + file attachment
      const attachPath = join(dir, "note.txt");
      writeFileSync(attachPath, "attachment payload");
      await surface.post(
        { channel: "alice@im.wechat", threadTs: "alice@im.wechat" },
        "收到！",
        [{ name: "note.txt", path: attachPath, size: 18 }],
        { type: "options", options: [{ label: "继续" }] },
      );
      assert.equal(fake.state.sentMessages.length, 2);
      assert.equal((fake.state.sentMessages[0]!.msg as any).context_token, "ctx-alice-1");
      assert.equal((fake.state.sentMessages[0]!.msg as any).item_list[0].text_item.text, "收到！\n\n1. 继续");
      const fileItem = (fake.state.sentMessages[1]!.msg as any).item_list[0].file_item;
      assert.equal(fileItem.file_name, "note.txt");
      const uploadedEnc = fake.state.uploadedBlobs.get(fileItem.media.encrypt_query_param)!;
      const uploadedKey = parseAesKey(fileItem.media.aes_key, null)!;
      assert.equal(decryptAesEcb(uploadedEnc, uploadedKey).toString("utf8"), "attachment payload");

      // Typing indicator
      surface.working({ channel: "alice@im.wechat", threadTs: "alice@im.wechat" }, null, "Thinking");
      await settle();
      assert.equal(fake.state.typingCalls.length, 1);
      assert.equal(fake.state.typingCalls[0]!.typing_ticket, "ticket-abc");
      assert.equal(fake.state.typingCalls[0]!.status, 1);
    } finally {
      await surface.stop();
      await state.written();
    }

    assert.ok(fake.state.notifyStartCalls >= 1);
    assert.ok(fake.state.notifyStopCalls >= 1);

    // Reload state from disk to confirm persistence including seenIds
    const reloaded = new WeixinState(join(dir, "weixin-state.json"));
    assert.equal(reloaded.cursor("ws|bot-1@im.bot|bind-1"), "cursor-1");
    assert.equal(reloaded.contextToken("ws|bot-1@im.bot|bind-1", "alice@im.wechat"), "ctx-alice-1");
    assert.equal(reloaded.hasSeen("ws|bot-1@im.bot|bind-1", "1001"), true);
  });

  it("does not advance cursor on handler failure and deduplicates already-accepted messages on replay", async () => {
    const fake = makeFakeIlink();
    const dir = makeTemp();
    const time = testClock();
    const batch = {
      ret: 0,
      get_updates_buf: "cursor-after-batch",
      msgs: [
        {
          message_id: 201,
          from_user_id: "alice@im.wechat",
          message_type: MESSAGE_TYPE.USER,
          context_token: "ctx-1",
          item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "first" } }],
        },
        {
          message_id: 202,
          from_user_id: "alice@im.wechat",
          message_type: MESSAGE_TYPE.USER,
          context_token: "ctx-2",
          item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "second" } }],
        },
      ],
    };
    fake.pushUpdates(batch);
    fake.pushUpdates(batch);

    const state = new WeixinState(join(dir, "weixin-state.json"));
    const surface = new WeixinSurface({
      connect: "wx-retry",
      stateKey: "wx-retry",
      token: "bot-tok",
      botId: "bot-1@im.bot",
      userId: "alice@im.wechat",
      state,
      fetch: fake.fetch,
      clock: time.clock,
      backoffMs: 250,
    });

    const delivered: string[] = [];
    let failSecondOnce = true;
    try {
      await surface.start(async (ev) => {
        if (ev.type === "message" && ev.message.text === "second" && failSecondOnce) {
          failSecondOnce = false;
          throw new Error("transient hub failure");
        }
        if (ev.type === "message") delivered.push(ev.message.text);
      });
      await settle();

      // First message accepted, second threw -> cursor MUST NOT advance
      assert.deepEqual(delivered, ["first"]);
      assert.equal(state.cursor("wx-retry"), "");
      assert.equal(state.hasSeen("wx-retry", "201"), true);
      assert.equal(state.hasSeen("wx-retry", "202"), false);

      // Advance test clock past backoff so pollLoop replays with previous cursor ("")
      await time.adjust(250);
      await settle();

      assert.deepEqual(fake.state.updatesCursors.slice(0, 2), ["", ""]);
      assert.deepEqual(delivered, ["first", "second"]);
      assert.equal(state.cursor("wx-retry"), "cursor-after-batch");
      assert.equal(state.hasSeen("wx-retry", "202"), true);
    } finally {
      await surface.stop();
      await state.written();
    }
  });

  it("detects -14 session expiration from getupdates", async () => {
    const fake = makeFakeIlink();
    fake.pushUpdates({ ret: SESSION_EXPIRED_ERRCODE, errmsg: "session expired" });
    const client = new WeixinClient({ token: "expired-tok", fetch: fake.fetch });
    await assert.rejects(() => client.getUpdates(""), WeixinSessionExpiredError);
  });
});

describe("weixin QR registration, push updates, privacy, autoSave retry & state ownership", () => {
  it("pushes QR state changes to connects subscribers, keeps PIN off disk, clears secrets on save, and isolates state across delete/rebind", async () => {
    const fake = makeFakeIlink();
    const dir = makeTemp();
    const time = testClock();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ profiles: [{ id: "p1", access: { kind: "env" }, runtimes: ["claude"] }], connects: [] }),
    );
    const config = new ConfigFile(dir);
    const weixin = makeWeixin({
      data: dir,
      config,
      clock: time.clock,
      fetch: fake.fetch,
      pollGapMs: 100,
      store: { surface: () => "weixin:x" } as any,
      receive: async () => {},
      bound: () => false,
      create: () => ({
        platform: () => "weixin",
        botUserId: () => "bot@im.bot",
        botId: () => "bot@im.bot",
        botName: () => "MyBot",
        workspace: () => "bot@im.bot",
        identity: () => ({
          team: "",
          teamId: "",
          url: fake.baseUrl,
          botUserId: "bot@im.bot",
          botName: "MyBot",
          botImage: null,
          botId: "bot@im.bot",
        }),
        socket: () => ({ connected: true, lastError: null }),
        onChange: () => () => {},
        refreshIdentity: async () => {},
        start: async () => {},
        stop: async () => {},
        post: async () => "m1",
      }),
    });

    // Subscribe to weixin.onChange WITHOUT injecting overview directly (verifies Blocking #6)
    let changeNotifications = 0;
    const unsub = weixin.onChange(() => {
      changeNotifications += 1;
    });

    try {
      fake.state.qrStatuses.push({ status: "scaned" }, { status: "need_verifycode" });

      const routes = weixinRoutes({
        weixin,
        config,
        data: dir,
        hub: () => undefined,
        overview: async () => ({ ok: true }),
        place: () => null,
        heldBy: async () => null,
      });
      const call = async (method: string, path: string, body?: unknown) => {
        const route = routes.find((rt) => rt.method === method && rt.pattern.test(path));
        assert.ok(route, `no route for ${method} ${path}`);
        const match = route.pattern.exec(path)!;
        return route.handle(
          {
            method,
            path,
            query: [],
            headers: {},
            body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
            viewer: { sub: "u1", email: "alice@example.com", name: "Alice", role: "owner", workspace: "", device: "d1" },
            lang: "en",
          },
          match.slice(1),
        );
      };

      const startRes = await call("POST", "/weixin/registrations", {
        baseUrl: fake.baseUrl,
        botName: "Personal WX",
        bind: { runtime: "claude" },
        mode: "single-session",
      });
      assert.equal(startRes.status, 200);
      const started = JSON.parse(startRes.body.toString("utf8"));
      assert.ok(started.id);
      assert.equal(started.url, "https://weixin.qq.com/x/qr-1");
      const beforeVerifyCount = changeNotifications;

      // Advance testClock through "scaned" -> "need_verifycode"
      await settle();
      await time.adjust(100);
      await settle();

      assert.equal(weixin.registrations.of("alice@example.com", "")[0]?.state, "verify");
      assert.ok(changeNotifications > beforeVerifyCount, "onChange must fire when QR transitions to verify");

      // Submit PIN code and verify it is NOT written to weixin-registrations.json
      fake.state.qrStatuses.push({
        status: "confirmed",
        bot_token: "fresh-bot-token",
        ilink_bot_id: "wxbot-1@im.bot",
        baseurl: fake.baseUrl,
        ilink_user_id: "owner@im.wechat",
      });
      const verifyRes = await call("POST", `/weixin/registrations/${started.id}/verify`, { code: "654321" });
      assert.equal(verifyRes.status, 200);
      await settle();
      await time.adjust(100);
      await settle();
      await weixin.registrations.written();

      const regFileText = readFileSync(join(dir, "weixin-registrations.json"), "utf8");
      assert.ok(!regFileText.includes("654321"), "PIN verification code must never be persisted to disk");
      assert.ok(!regFileText.includes("fresh-bot-token"), "confirmed token must be cleared after connect save");
      assert.ok(!regFileText.includes("https://weixin.qq.com/x/qr-1"), "QR url must be cleared after connect save");
      assert.ok(!regFileText.includes("qr-code-1"), "QR secret must be cleared after connect save");

      const doneReg = weixin.registrations.of("alice@example.com", "")[0]!;
      assert.equal(doneReg.state, "done");
      assert.equal(doneReg.error, null);
      assert.ok(doneReg.connectId);
      assert.ok(fake.state.verifyCodesSeen.includes("654321"));

      // Verify saved connect & shown() does not leak token
      const savedConnect = (config.raw().connects as any[]).find((c) => c.id === doneReg.connectId);
      assert.ok(savedConnect);
      assert.equal(savedConnect.kind, "weixin");
      assert.equal(savedConnect.weixin.token, "fresh-bot-token");
      assert.equal(savedConnect.weixin.botId, "wxbot-1@im.bot");
      assert.equal(savedConnect.weixin.userId, "owner@im.wechat");
      assert.equal(savedConnect.weixin.bindingId, started.id);
      const shown = weixin.shown(savedConnect) as any;
      assert.equal(shown.weixin.hasToken, true);
      assert.equal("token" in shown.weixin, false);

      // Verify weixinEntry preserves token when editing non-origin fields
      const edited = weixinEntry({ botName: "Renamed WX" }, savedConnect.weixin);
      assert.equal(edited.token, "fresh-bot-token");
      assert.equal(edited.botName, "Renamed WX");

      // Re-bind the existing connect with a new bot account (must drop old state & replace bindingId)
      const oldKey = weixinStateKey({
        id: doneReg.connectId!,
        botId: "wxbot-1@im.bot",
        workspace: null,
        bindingId: started.id,
        registration: started.id,
      });
      weixin.weixinState.setCursor(oldKey, "old-cursor");
      fake.state.qrStatuses.push({
        status: "confirmed",
        bot_token: "rebound-token-2",
        ilink_bot_id: "wxbot-2@im.bot",
        baseurl: fake.baseUrl,
        ilink_user_id: "owner2@im.wechat",
      });
      const rebindRes = await call("POST", "/weixin/registrations", {
        baseUrl: fake.baseUrl,
        rebindConnectId: doneReg.connectId,
      });
      assert.equal(rebindRes.status, 200);
      const rebindId = JSON.parse(rebindRes.body.toString("utf8")).id;
      await settle();
      await time.adjust(100);
      await settle();

      const updatedConnect = (config.raw().connects as any[]).find((c) => c.id === doneReg.connectId);
      assert.equal(updatedConnect.weixin.token, "rebound-token-2");
      assert.equal(updatedConnect.weixin.botId, "wxbot-2@im.bot");
      assert.equal(updatedConnect.weixin.bindingId, rebindId);
      assert.equal(weixin.weixinState.cursor(oldKey), "");

      // Deleting the connect prunes its state automatically
      const newKey = weixinStateKey({
        id: doneReg.connectId!,
        botId: "wxbot-2@im.bot",
        workspace: null,
        bindingId: rebindId,
        registration: rebindId,
      });
      weixin.weixinState.setCursor(newKey, "cursor-before-delete");
      config.update((doc) => {
        doc.connects = [];
      });
      assert.equal(weixin.weixinState.cursor(newKey), "");

      // Verify cancel notifies onChange
      const cStart = await call("POST", "/weixin/registrations", { baseUrl: fake.baseUrl });
      const cId = JSON.parse(cStart.body.toString("utf8")).id;
      const beforeCancel = changeNotifications;
      const cancelRes = await call("DELETE", `/weixin/registrations/${cId}`);
      assert.equal(cancelRes.status, 200);
      assert.ok(changeNotifications > beforeCancel, "onChange must fire on cancel");
    } finally {
      unsub();
      await weixin.close();
    }
  });

  it("auto-refreshes expired QR codes up to 3 times, fails on untrusted redirect/missing userId, retries autoSave, and expires retained records after 24h", async () => {
    const fake = makeFakeIlink();
    const time = testClock();
    fake.state.qrStatuses.push(
      { status: "expired" },
      { status: "expired" },
      { status: "expired" },
      { status: "expired" },
    );
    const regs = new WeixinRegistrations({ clock: time.clock, fetch: fake.fetch, pollGapMs: 100 });
    try {
      let notifications = 0;
      regs.onChange(() => {
        notifications += 1;
      });
      const made = await regs.begin("u1", { baseUrl: fake.baseUrl });
      await settle();
      assert.equal(regs.of("u1", null)[0]?.state, "expired");
      assert.equal(fake.state.qrCount, 4); // 1 initial + 3 refreshes
      assert.equal(made.id.length, 24);
      assert.ok(notifications >= 4);

      // Retained record expires automatically after 24h + 5m TTL
      await time.adjust(24 * 60 * 60_000 + 5 * 60_000);
      await settle();
      assert.equal(regs.of("u1", null).length, 0);

      // Untrusted redirect_host fails registration
      fake.state.qrStatuses.push({ status: "scaned_but_redirect", redirect_host: "evil.example.com" });
      const rRedir = await regs.begin("u1", { baseUrl: fake.baseUrl });
      await settle();
      assert.equal(regs.of("u1", null).find((x) => x.id === rRedir.id)?.state, "failed");

      // Missing ilink_user_id fails registration
      fake.state.qrStatuses.push({
        status: "confirmed",
        bot_token: "tok-no-user",
        ilink_bot_id: "bot-no-user@im.bot",
        baseurl: fake.baseUrl,
      });
      const rNoUser = await regs.begin("u1", { baseUrl: fake.baseUrl });
      await settle();
      assert.equal(regs.of("u1", null).find((x) => x.id === rNoUser.id)?.state, "failed");

      // autoSave retries after transient failure
      let saveAttempts = 0;
      regs.start(async () => {
        saveAttempts += 1;
        if (saveAttempts === 1) throw new Error("temporary write lock");
        return "wx-retried";
      });
      fake.state.qrStatuses.push({
        status: "confirmed",
        bot_token: "tok-retry",
        ilink_bot_id: "bot-retry@im.bot",
        baseurl: fake.baseUrl,
        ilink_user_id: "alice@im.wechat",
      });
      const rRetry = await regs.begin("u1", {
        baseUrl: fake.baseUrl,
        context: {
          viewer: { sub: "u1", email: "u1", name: "U1", role: "owner", workspace: "", device: "d1" },
          lang: "en",
          input: {},
        },
      });
      await settle();
      assert.equal(saveAttempts, 1);
      assert.equal(regs.of("u1", null).find((x) => x.id === rRetry.id)?.connectId, null);

      await time.adjust(2_000);
      await settle();
      assert.equal(saveAttempts, 2);
      assert.equal(regs.of("u1", null).find((x) => x.id === rRetry.id)?.connectId, "wx-retried");
    } finally {
      await regs.close();
    }
  });

  it("keeps bound WeChat identity fields read-only on PUT edit, propagates transient Hub createSession failure without advancing cursor, and isolates bindings on delete/rebind", async () => {
    const dir = makeTemp();
    const had = {
      token: "tok-1",
      botId: "wxbot-1@im.bot",
      userId: "owner@im.wechat",
      bindingId: "reg-1",
      registration: "reg-1",
      baseUrl: DEFAULT_BASE_URL,
      cdnBaseUrl: DEFAULT_CDN_BASE_URL,
      botName: "Bot One",
    };

    // Read-only identity fields reject edits via weixinEntry when had !== null
    for (const [k, bad] of [
      ["botId", "wxbot-evil@im.bot"],
      ["userId", "attacker@im.wechat"],
      ["bindingId", "reg-evil"],
      ["registration", "reg-evil"],
    ] as const) {
      assert.throws(() => weixinEntry({ [k]: bad }, had), /cannot be edited directly/);
    }
    // Echoing identical identity values while changing botName succeeds
    const okEdit = weixinEntry({ botId: had.botId, userId: had.userId, botName: "Bot One Renamed" }, had);
    assert.equal(okEdit.botName, "Bot One Renamed");
    assert.equal(okEdit.botId, had.botId);

    // Transient Hub createSession failure must propagate so WeixinSurface does NOT mark seen or advance cursor
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig(
      {
        profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }],
        connects: [{ id: "wx-1", kind: "weixin", mode: "single-session", requireMention: false, bind: { runtime: "claude" } }],
      },
      dir,
    );
    const fake = makeFakeIlink();
    const state = new WeixinState(join(dir, "weixin-state.json"));
    const surface = new WeixinSurface({
      connect: "wx-1",
      stateKey: "ws|bot-1|reg-1",
      bindingId: "reg-1",
      token: "tok-1",
      botId: "bot-1",
      userId: "owner@im.wechat",
      baseUrl: fake.baseUrl,
      cdnBaseUrl: fake.baseUrl,
      state,
      fetch: fake.fetch,
      clock: time.clock,
      backoffMs: 100,
    });
    const driver = new FakeDriver("claude");
    const hub = new Hub({
      config: () => cfg,
      store,
      chats: (id) => (id === "wx-1" ? surface : undefined),
      drivers: [driver],
      mcpUrl: "http://127.0.0.1:1/mcp",
      internal: null,
    });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    const origCreate = hub.createSession.bind(hub);
    let createCalls = 0;
    hub.createSession = async (...args) => {
      createCalls += 1;
      if (createCalls === 1) throw new Error("transient SQLITE_BUSY");
      return origCreate(...args);
    };

    try {
      const msg = {
        message_id: 901,
        from_user_id: "owner@im.wechat",
        to_user_id: "bot-1",
        message_type: MESSAGE_TYPE.USER,
        context_token: "ctx-901",
        item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "first message" } }],
      };
      fake.state.updatesQueue.push({ ret: 0, msgs: [msg], get_updates_buf: "buf-901" });
      fake.state.updatesQueue.push({ ret: 0, msgs: [msg], get_updates_buf: "buf-901" });

      surface.start((ev) => hub.receive("wx-1", ev));
      await settle();

      // First attempt threw transiently: message must NOT be marked seen and cursor must NOT advance
      assert.equal(createCalls, 1);
      assert.equal(state.hasSeen("ws|bot-1|reg-1", "901"), false);
      assert.equal(state.cursor("ws|bot-1|reg-1"), "");

      // Advance test clock past backoff -> retry succeeds, creates session, marks seen, advances cursor
      await time.adjust(100);
      await settle();
      assert.equal(createCalls, 2);
      assert.equal(state.hasSeen("ws|bot-1|reg-1", "901"), true);
      assert.equal(state.cursor("ws|bot-1|reg-1"), "buf-901");
      const boundBeforeDelete = store.binding("wx-1");
      assert.ok(boundBeforeDelete, "single-session binding should be set");

      // DELETE /connects/wx-1 must clear the single-session binding so reusing connect id starts fresh
      const config = new ConfigFile(dir);
      config.update((doc) => {
        doc.profiles = [{ id: "cl", runtime: "claude", home: join(dir, "h") }];
        doc.connects = [{ id: "wx-1", kind: "weixin", mode: "single-session", bind: { runtime: "claude" }, weixin: had }];
      });
      const cRoutes = connectRoutes({
        config,
        data: dir,
        hub: () => hub,
        overview: async () => ({ ok: true }),
        place: () => null,
        heldBy: async () => null,
        entry: (kind) => (kind === "weixin" ? weixinEntry : undefined),
        reconnect: async () => {},
      });
      const delRoute = cRoutes.find((r) => r.method === "DELETE")!;
      const delRes = await delRoute.handle(
        {
          method: "DELETE",
          path: "/connects/wx-1",
          query: [],
          headers: {},
          body: Buffer.alloc(0),
          viewer: { sub: "u1", email: "alice@example.com", name: "Alice", role: "owner", workspace: "", device: "d1" },
          lang: "en",
        },
        ["wx-1"],
      );
      assert.equal(delRes.status, 200);
      assert.equal(store.binding("wx-1"), null, "DELETE /connects/:id must clear single-session binding");

      // A new WeixinSurface with a new bindingId produces a distinct threadTs so it never collides with old threads
      const events2: ChatEvent[] = [];
      const surface2 = new WeixinSurface({
        connect: "wx-1",
        stateKey: "ws|bot-2|reg-2",
        bindingId: "reg-2",
        token: "tok-2",
        botId: "bot-2",
        userId: "owner@im.wechat",
        baseUrl: fake.baseUrl,
        cdnBaseUrl: fake.baseUrl,
        state,
        fetch: fake.fetch,
        clock: time.clock,
      });
      try {
        fake.state.updatesQueue.push({
          ret: 0,
          msgs: [
            {
              message_id: 902,
              from_user_id: "owner@im.wechat",
              to_user_id: "bot-2",
              message_type: MESSAGE_TYPE.USER,
              item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "after recreate" } }],
            },
          ],
          get_updates_buf: "buf-902",
        });
        surface2.start(async (ev) => {
          if (ev.type === "message") events2.push(ev);
        });
        await settle();
        assert.equal(events2.length, 1);
        const first2 = events2[0]!;
        assert.equal(first2.type, "message");
        assert.equal(first2.message.threadTs, "owner@im.wechat.reg-2");
        assert.notEqual(first2.message.threadTs, "owner@im.wechat.reg-1");

        // Blocking #4: outbound reply to old binding thread is rejected with "binding was replaced"
        await assert.rejects(
          () =>
            surface2.post(
              { channel: "owner@im.wechat", threadTs: "owner@im.wechat.reg-1" },
              "stale reply",
              [],
            ),
          /binding was replaced/i,
        );
        // Legacy unscoped thread is also rejected when connect has a new bindingId
        await assert.rejects(
          () =>
            surface2.post(
              { channel: "owner@im.wechat", threadTs: "owner@im.wechat" },
              "legacy reply",
              [],
            ),
          /binding was replaced/i,
        );
        // Replying on the current binding thread succeeds
        await surface2.post(
          { channel: "owner@im.wechat", threadTs: "owner@im.wechat.reg-2" },
          "current reply",
          [],
        );
        assert.equal(fake.state.sentMessages.length, 1);
      } finally {
        await surface2.stop();
      }
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("parseThreadAddress parses binding-scoped WeChat threads and rejects mismatched users", () => {
    assert.deepEqual(parseThreadAddress("alice@im.wechat/alice@im.wechat.reg-1"), ["alice@im.wechat", "alice@im.wechat.reg-1"]);
    assert.deepEqual(parseThreadAddress("wxid_abc/wxid_abc.wxreg_1"), ["wxid_abc", "wxid_abc.wxreg_1"]);
    assert.equal(parseThreadAddress("alice@im.wechat/bob@im.wechat.reg-1"), null);
    assert.equal(parseThreadAddress("alice@im.wechat/alice@im.wechat."), null);
    assert.equal(parseThreadAddress("wxid_abc/wxid_other"), null);
  });

  it("24h registration prune exempts confirmed unsaved registrations for retry", async () => {
    const dir = makeTemp();
    const regFile = join(dir, "regs.json");
    const clock = testClock();
    const oldTs = clock.clock.currentTimeMillisUnsafe() - 25 * 60 * 60 * 1000;
    writeFileSync(
      regFile,
      JSON.stringify([
        {
          id: "wxreg_unsaved",
          by: "alice@example.com",
          workspace: null,
          rebindConnectId: null,
          baseUrl: DEFAULT_BASE_URL,
          pollBaseUrl: DEFAULT_BASE_URL,
          routeTag: null,
          qrcode: "",
          url: "",
          state: "done",
          error: "transient save failure",
          connectId: null,
          botName: "Unsaved Bot",
          refreshes: 0,
          createdAt: oldTs,
          expiresAt: oldTs + 60_000,
          confirmed: {
            token: "tok-keep",
            botId: "bot-keep@im.bot",
            baseUrl: DEFAULT_BASE_URL,
            userId: "alice@im.wechat",
          },
          context: null,
        },
        {
          id: "wxreg_saved_old",
          by: "alice@example.com",
          workspace: null,
          rebindConnectId: null,
          baseUrl: DEFAULT_BASE_URL,
          pollBaseUrl: DEFAULT_BASE_URL,
          routeTag: null,
          qrcode: "",
          url: "",
          state: "done",
          error: null,
          connectId: "wx-saved",
          botName: "Saved Bot",
          refreshes: 0,
          createdAt: oldTs,
          expiresAt: oldTs + 60_000,
          confirmed: null,
          context: null,
        },
      ]),
    );
    const regs = new WeixinRegistrations({ file: regFile, clock: clock.clock });
    try {
      await regs.ready();
      const visible = regs.of("alice@example.com");
      assert.equal(visible.length, 1);
      assert.equal(visible[0]!.id, "wxreg_unsaved");
      assert.equal(visible[0]!.state, "done");
      assert.equal(visible[0]!.connectId, null);
      await settle();
    } finally {
      await regs.close();
    }
  });

  it("50 MiB media boundary distinguishes plaintext (52,428,800) vs PKCS#7 ciphertext (52,428,816) vs decrypted size", async () => {
    assert.equal(MAX_MEDIA_BYTES, 52_428_800);
    assert.equal(MAX_ENCRYPTED_MEDIA_BYTES, 52_428_816);
    assert.equal(aesEcbPaddedSize(52_428_800), 52_428_816);

    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const plain32 = Buffer.alloc(32, 0x41);
    const enc32 = encryptAesEcb(plain32, key); // 48 bytes ciphertext for 32 bytes plaintext
    assert.equal(enc32.length, 48);

    const plain33 = Buffer.alloc(33, 0x42);
    const enc33 = encryptAesEcb(plain33, key); // also 48 bytes ciphertext, decrypts to 33 > 32
    assert.equal(enc33.length, 48);

    const plain48 = Buffer.alloc(48, 0x43);
    const enc48 = encryptAesEcb(plain48, key); // 64 bytes ciphertext > padded(32)=48
    assert.equal(enc48.length, 64);

    let payload: Buffer = enc32;
    const mockFetch: FetchLike = async () =>
      new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    const client = new WeixinClient({ token: "tok", fetch: mockFetch });

    // Exact boundary plaintext (32B) with 48B PKCS#7 ciphertext MUST succeed at maxBytes=32
    const ok = await client.downloadMedia(
      { encryptQueryParam: "exact", aesKeyHex: key.toString("hex") },
      { maxBytes: 32 },
    );
    assert.equal(ok.byteLength, 32);

    // 33B plaintext inside 48B ciphertext MUST fail after decryption at maxBytes=32
    payload = enc33;
    await assert.rejects(
      () => client.downloadMedia({ encryptQueryParam: "over-plain", aesKeyHex: key.toString("hex") }, { maxBytes: 32 }),
      /after decryption/i,
    );

    // 64B ciphertext MUST fail before decrypting at maxBytes=32 (wire cap = 48)
    payload = enc48;
    await assert.rejects(
      () => client.downloadMedia({ encryptQueryParam: "over-cipher", aesKeyHex: key.toString("hex") }, { maxBytes: 32 }),
      /exceeds size limit/i,
    );
  });

  it("in-flight outbound post paused during upload is rejected when rebind stops the binding (0 sends to old or new bot)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "wx-inflight-rebind-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const state = new WeixinState(join(dir, "state.json"));
    const sampleFile = join(dir, "report.png");
    writeFileSync(sampleFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    let uploadEntered!: () => void;
    const uploadStarted = new Promise<void>((r) => { uploadEntered = r; });
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((r) => { releaseUpload = r; });
    const sentOld: unknown[] = [];
    const sentNew: unknown[] = [];

    // Mock fetch that intentionally ignores AbortSignal on the CDN upload to verify
    // the post-upload assertActiveBinding() re-check ALSO blocks sendMessage even if upload resolves!
    const oldFetch: FetchLike = async (url, init) => {
      const u = String(url);
      if (u.includes("/ilink/bot/getuploadurl")) {
        return new Response(
          JSON.stringify({ ret: 0, errcode: 0, upload_full_url: "https://novac2c.cdn.weixin.qq.com/c2c/upload?k=1" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/c2c/upload")) {
        uploadEntered();
        await uploadGate;
        return new Response(null, { status: 200, headers: { "x-encrypted-param": "enc-param-1" } });
      }
      if (u.includes("/ilink/bot/sendmessage")) {
        sentOld.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ret: 0, errcode: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ret: 0, errcode: 0 }), { status: 200 });
    };

    const newFetch: FetchLike = async (url, init) => {
      if (String(url).includes("/ilink/bot/sendmessage")) {
        sentNew.push(JSON.parse(String(init?.body ?? "{}")));
      }
      return new Response(JSON.stringify({ ret: 0, errcode: 0 }), { status: 200 });
    };

    const oldSurface = new WeixinSurface({
      connect: "wx-rebind-race",
      bindingId: "bind-old",
      token: "tok-old",
      botId: "bot-old@im.bot",
      userId: "alice@im.wechat",
      state,
      fetch: oldFetch,
    });
    const newSurface = new WeixinSurface({
      connect: "wx-rebind-race",
      bindingId: "bind-new",
      token: "tok-new",
      botId: "bot-new@im.bot",
      userId: "alice@im.wechat",
      state,
      fetch: newFetch,
    });

    const oldThread = { channel: "alice@im.wechat", threadTs: "alice@im.wechat.bind-old" };
    // Start a file-only post (no text) so execution pauses inside uploadFile before sendMessage.
    const inflight = oldSurface.post(oldThread, "", [{ name: "report.png", path: sampleFile, size: 8 }]);
    await uploadStarted;

    // Trigger rebind: stop oldSurface while upload is still in-flight!
    await oldSurface.stop();
    releaseUpload();

    await assert.rejects(inflight, /binding was replaced/i);
    assert.equal(sentOld.length, 0, "old bot must not receive sendmessage after stop/rebind");
    assert.equal(sentNew.length, 0, "new bot must not receive sendmessage for old thread");

    // Also verify newSurface rejects the old thread immediately.
    await assert.rejects(
      () => newSurface.post(oldThread, "late reply", []),
      /binding was replaced/i,
    );
    assert.equal(sentNew.length, 0, "new bot must reject old thread bindingId");
  });
});
