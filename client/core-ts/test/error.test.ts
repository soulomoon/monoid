// What a failure under the core says to people (error.ts): their words for what kind of failure it was, with when it
// failed; what the host, the network or a library said in its own words kept as the cause, for telemetry only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError, HostError, asCoreError, causeLine, hostFailedLine } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";

holdLanguage();

test("a host's own words are not said to people; what kind of failure it was is", () => {
  const net = asCoreError(new HostError("error sending request for url (https://app.still.fail/v1/x): connection refused"));
  assert.deepEqual([net.code, net.message, net.cause], ["host", "网络连接失败", "error sending request for url (https://app.still.fail/v1/x): connection refused"]);
  const other = asCoreError(new HostError("SQLITE_FULL: database or disk is full"));
  assert.deepEqual([other.message, other.cause], ["此设备上的操作失败", "SQLITE_FULL: database or disk is full"]);
  assert.equal(asCoreError(new TypeError("Cannot read properties of undefined (reading 'x')")).message, "此设备上的操作失败");
  // What the core words itself is said as it is, as are the words of a wake.
  assert.equal(asCoreError(HostError.said("此浏览器不支持 IndexedDB")).message, "此浏览器不支持 IndexedDB");
  assert.equal(asCoreError(new HostError("网络变了，重新连接")).message, "网络变了，重新连接");
  // Said with when it failed, by which its spans are found.
  const plain = CoreError.plainly("fonts", new HostError("dns error: failed to lookup address"));
  plain.stamped(Date.UTC(2026, 10, 2, 6, 46, 33), 480);
  assert.deepEqual([plain.code, plain.message], ["fonts", "网络连接失败（11月2日 14:46:33）"]);
  // A caller's words for what failed, over the kind.
  assert.equal(CoreError.plainly("screen", new Error("bad frame"), "无法解析屏幕数据").message, "无法解析屏幕数据");
});

test("what people are only told failed on this device, its log has: what it was, the error's name and code, the system's codes; no secret, path or address", () => {
  const line = (e: unknown) => hostFailedLine("vault.ask", asCoreError(e));
  assert.equal(line(new HostError("secure.get: not unsealed (2148073483)")), "host failed: vault.ask code=host error=HostError cause=secure.get: not unsealed (2148073483)");
  assert.equal(line(new TypeError("undefined is not a function")), "host failed: vault.ask code=host error=TypeError cause=undefined is not a function");
  // What has words of its own, and the network's, has no line.
  assert.equal(line(new CoreError("vault_not_set_up", "未设置")), null);
  assert.equal(line(HostError.said("此浏览器不支持 IndexedDB")), null);
  assert.equal(line(new HostError("dns error: failed to lookup address")), null);
  for (const [cause, said] of [
    ["windows_hello_0x80070005", "windows_hello_0x80070005"],
    [`Unexpected token in JSON: "hunter2", 'pass' \`x\``, "Unexpected token in JSON: <…>, <…> <…>"],
    [`seed ${"0a".repeat(32)} of alice@example.com`, "seed <…> of <email>"],
    ["token ghp_abcdefABCDEF0123456789 at https://u:p@example.com/x?k=1", "token <…> at <url>"],
    ["C:\\Users\\Alice Li\\AppData\\monoid (os error 5)", "<path> (os error 5)"],
    ["open /Users/alice/Library/x: EACCES", "open <path>: EACCES"],
    ["a\n  b", "a b"],
    ["词".repeat(300), "词".repeat(200)],
  ] as const) assert.equal(causeLine(cause), said);
});
