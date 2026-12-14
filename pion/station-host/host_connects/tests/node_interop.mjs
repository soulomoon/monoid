// Real Node <-> Pion bidirectional contract interop test:
// 1. Verifies Pion ConnectsActor outbound `msg.post` + `msg.edit` (with `body.target`) byte-for-byte with real `station/src/group/event.ts`.
// 2. Signs a `msg.post` GroupEvent in Node and sends Node Comma `fs.write` (`content_base64`, `append`),
//    `fs.read` (`content_base64`, `size`, `eof`, plus `length: 0`), and `fs.list` (`{name, type, size, mtime_ms}`)
//    requests matching `station/src/device/tools.ts:283,286,298,303,320`.
// 3. Verifies Pion rejects 1-byte tampered Ed25519 signature, missing `content_base64`, and wrong workspace.
// 4. WeChat `<data>/weixin-state.json`: Node's `WeixinState` writes, Pion reads and takes a poll in, Node reads it back
//    whole, other scopes and fields left as they came (`station/src/weixin/state.ts`, `weixin_state.pion`).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { eventId, eventOf, signEvent, signingKey, deviceOfKey, verified } from "../../../../station/src/group/event.ts";
import { WeixinState } from "../../../../station/src/weixin/state.ts";
import { weixinConnects, weixinStateKey } from "../../../../station/src/weixin/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const pionc = process.env.PIONC || execFileSync("sh", ["pion/station/scripts/ensure-pionc.sh", "--print-path"], { cwd: repoRoot, encoding: "utf8" }).trim();

function runPion(extraArgs) {
  return execFileSync(pionc, ["run", "pion/station-host/host_connects/tests", "--", ...extraArgs], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function parseKv(out) {
  return Object.fromEntries(
    out.trim().split("\n").map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }),
  );
}

// 1. Pion ConnectsActor outbound -> Node: verify BOTH `msg.post` AND `msg.edit` (with `body.target`)
const emitOut = runPion(["--interop-emit"]);
const lines = parseKv(emitOut);
assert.equal(lines.GROUP_POST_URL, "/events", "Pion Group outbound URL must be /events");
const pionPost = eventOf(JSON.parse(lines.GROUP_EVENT));
assert.ok(pionPost !== null, "Node eventOf() must accept Pion msg.post");
assert.equal(pionPost.kind, "msg.post", "Pion Group post kind must be msg.post");
assert.equal(verified(pionPost), true, "Node verified() must pass Ed25519 signature of Pion msg.post");
assert.equal(eventId(pionPost), lines.GROUP_EVENT_ID, "Node eventId() must match Pion group_event_id()");

const pionEdit = eventOf(JSON.parse(lines.GROUP_EDIT_EVENT));
assert.ok(pionEdit !== null, "Node eventOf() must accept Pion msg.edit");
assert.equal(pionEdit.kind, "msg.edit", "Pion Group edit kind must be msg.edit");
assert.equal(pionEdit.prev, eventId(pionPost), "Pion edit prev must chain from post eventId");
assert.equal(pionEdit.body.target, eventId(pionPost), "Pion msg.edit body.target must equal post eventId");
assert.equal(verified(pionEdit), true, "Node verified() must pass Ed25519 signature of Pion msg.edit");
assert.equal(eventId(pionEdit), lines.GROUP_EDIT_ID, "Node eventId() must match Pion edit eventId");
console.log("PASS: node_verified_pion_actor_msg_post_and_edit");

// 2. Node -> Pion: Node-signed `msg.post` + Node Comma fs.write/fs.read(incl. length:0)/fs.list
const seedHex = createHash("sha256").update("node-interop-seed").digest("hex");
const key = signingKey(seedHex);
const nodeEv = signEvent(key, {
  space: "s_abcdef0123456789abcdef01",
  author: "m_node",
  device: deviceOfKey(key),
  dseq: 3,
  hlc: [1796140001000, 2],
  prev: lines.GROUP_EVENT_ID,
  topic: "lobby",
  kind: "msg.post",
  body: { text: "hello from node" },
});
assert.equal(verified(nodeEv), true, "Node self-check");

const reqWrite1 = JSON.stringify({
  op: "fs.write",
  id: "w1",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", content_base64: Buffer.from("hello ").toString("base64") },
});
const reqWrite2 = JSON.stringify({
  op: "fs.write",
  id: "w2",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", content_base64: Buffer.from("world!").toString("base64"), append: true },
});
const reqRead = JSON.stringify({
  op: "fs.read",
  id: "r1",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", offset: 0, length: 64 },
});
const reqReadZero = JSON.stringify({
  op: "fs.read",
  id: "r0",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", offset: 0, length: 0 },
});
const reqList = JSON.stringify({
  op: "fs.list",
  id: "l1",
  context: { workspace: "ws-interop" },
  args: { path: "." },
});
const reqMissingB64 = JSON.stringify({
  op: "fs.write",
  id: "w-bad",
  context: { workspace: "ws-interop" },
  args: { path: "README.md" },
});
const reqBadWs = JSON.stringify({
  op: "fs.read",
  id: "r-bad-ws",
  context: { workspace: "ws-wrong" },
  args: { path: "README.md" },
});

const verOut = runPion([
  "--interop-verify",
  JSON.stringify(nodeEv),
  reqWrite1,
  reqWrite2,
  reqRead,
  reqReadZero,
  reqList,
  reqMissingB64,
  reqBadWs,
]);
const vLines = parseKv(verOut);
assert.equal(vLines.VERIFIED_GROUP_ID, eventId(nodeEv), "Pion must verify and compute identical eventId for Node-signed msg.post");

const respW1 = JSON.parse(vLines.COMMA_RESP_0);
const respW2 = JSON.parse(vLines.COMMA_RESP_1);
const respRead = JSON.parse(vLines.COMMA_RESP_2);
const respReadZero = JSON.parse(vLines.COMMA_RESP_3);
const respList = JSON.parse(vLines.COMMA_RESP_4);
const respMissing = JSON.parse(vLines.COMMA_RESP_5);
const respBadWs = JSON.parse(vLines.COMMA_RESP_6);

assert.deepEqual(respW1, { ok: true, result: { size: 6 } });
assert.deepEqual(respW2, { ok: true, result: { size: 12 } });
assert.deepEqual(respRead, {
  ok: true,
  result: { content_base64: Buffer.from("hello world!").toString("base64"), size: 12, eof: true },
});
assert.deepEqual(respReadZero, {
  ok: true,
  result: { content_base64: "", size: 12, eof: false },
});
assert.deepEqual(respList, {
  ok: true,
  result: { entries: [{ name: "README.md", type: "file", size: 12, mtime_ms: 1796140000000 }] },
});
assert.equal(respMissing.ok, false);
assert.equal(respMissing.error?.code, "invalid_request");
assert.equal(respBadWs.ok, false);
assert.equal(respBadWs.error?.code, "forbidden");
console.log("PASS: pion_verified_node_group_and_comma_fs_tools");

// 3. Tamper 1 byte of Node Ed25519 signature -> Pion MUST reject!
const lastByte = parseInt(nodeEv.sig.slice(-2), 16) ^ 0x01;
const tamperedEv = { ...nodeEv, sig: nodeEv.sig.slice(0, -2) + lastByte.toString(16).padStart(2, "0") };
const badSigRes = spawnSync(pionc, ["run", "pion/station-host/host_connects/tests", "--", "--interop-verify", JSON.stringify(tamperedEv), reqRead], {
  cwd: repoRoot,
  encoding: "utf8",
});
assert.notEqual(badSigRes.status, 0, "Pion must reject 1-byte tampered Ed25519 signature");
assert.match(badSigRes.stderr, /ed25519 signature/i, "Error must report ed25519 signature failure");
console.log("PASS: pion_rejected_tampered_ed25519_sig");

// 4. WeChat state both ways through one <data>/weixin-state.json.
const wxData = mkdtempSync(join(tmpdir(), "weixin-state-interop-"));
try {
  const wxConnect = {
    id: "wx-interop",
    kind: "weixin",
    workspace: "ws-interop",
    weixin: { token: "tok", botId: "bot@im.bot", userId: "owner@im.wechat", registration: "reg-1" },
  };
  const [nodeConnect] = weixinConnects({ connects: [wxConnect] });
  const wxScope = weixinStateKey(nodeConnect);
  const nodeState = new WeixinState(join(wxData, "weixin-state.json"));
  nodeState.setCursor("other|b|x", "other-cursor");
  nodeState.markSeen("other|b|x", "other-1");
  nodeState.setCursor(wxScope, "node-cursor");
  nodeState.setContextToken(wxScope, "owner@im.wechat", "node-ctx");
  nodeState.setThread(wxScope, "owner@im.wechat", "node-thread");
  nodeState.markSeen(wxScope, "m1");
  await nodeState.written();
  const before = JSON.parse(readFileSync(join(wxData, "weixin-state.json"), "utf8"));

  const body = JSON.stringify({
    ret: 0,
    get_updates_buf: "pion-cursor",
    msgs: [
      { message_id: "m1", from_user_id: "owner@im.wechat", message_type: 1, item_list: [{ type: 1, text_item: { text: "seen" } }] },
      { message_id: "m2", from_user_id: "owner@im.wechat", message_type: 1, context_token: "pion-ctx", item_list: [{ type: 1, text_item: { text: "new" } }] },
    ],
  });
  const wx = parseKv(runPion(["--weixin-state", wxData, JSON.stringify(wxConnect), body]));
  assert.equal(wx.KEY, wxScope, "Pion weixin_state_key must equal Node weixinStateKey");
  assert.equal(wx.CURSOR, "node-cursor", "Pion must read Node's cursor");
  assert.equal(wx.CONTEXT, "node-ctx", "Pion must read Node's contextTokens");
  assert.equal(wx.THREAD, "node-thread", "Pion must read Node's threads");
  assert.equal(wx.SEEN, "m1", "Pion must read Node's seenIds");
  assert.equal(wx.DELIVERED, "node-thread", "Pion must deliver once, Node's seen id skipped, into Node's thread");

  const nodeAgain = new WeixinState(join(wxData, "weixin-state.json"));
  assert.equal(nodeAgain.cursor(wxScope), "pion-cursor");
  assert.equal(nodeAgain.contextToken(wxScope, "owner@im.wechat"), "pion-ctx");
  assert.equal(nodeAgain.threadOf(wxScope, "owner@im.wechat"), "node-thread");
  assert.equal(nodeAgain.hasSeen(wxScope, "m1"), true);
  assert.equal(nodeAgain.hasSeen(wxScope, "m2"), true);
  const after = JSON.parse(readFileSync(join(wxData, "weixin-state.json"), "utf8"));
  assert.deepEqual(after["other|b|x"], before["other|b|x"], "Pion must keep other scopes as they came");
  assert.deepEqual(Object.keys(after[wxScope]), ["cursor", "contextTokens", "threads", "seenIds"]);
  nodeAgain.markSeen(wxScope, "m3");
  await nodeAgain.written();
  const wx2 = parseKv(runPion(["--weixin-state", wxData, JSON.stringify(wxConnect), JSON.stringify({ ret: 0, get_updates_buf: "", msgs: [] })]));
  assert.equal(wx2.CURSOR, "pion-cursor");
  assert.equal(wx2.SEEN, "m1,m2,m3", "Pion must read what Node wrote after it");
  console.log("PASS: weixin_state_node_pion_both_ways");
} finally {
  rmSync(wxData, { recursive: true, force: true });
}
