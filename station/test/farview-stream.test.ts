// A person's client carried to a Farview tab's host (browser/module.ts `carryFarview`) over a fake stream: what a
// refusal says is the words it always did, with the code of the two that have one (a read-only member, a host that does
// not answer) right after them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { carryFarview } from "../src/browser/module.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import type { Stream } from "../src/mesh/native.ts";

class FakeStream implements Stream {
  written: Buffer[] = [];
  finished = false;
  async read() {
    return null;
  }
  async write(bytes: Buffer) {
    this.written.push(bytes);
  }
  async finish() {
    this.finished = true;
  }
  async stopped() {
    return null;
  }
  async reset() {}
  /// The head line, and the body after it.
  answered(): { head: any; body: string } {
    const all = Buffer.concat(this.written);
    const nl = all.indexOf(10);
    return { head: JSON.parse(all.subarray(0, nl).toString()), body: all.subarray(nl + 1).toString() };
  }
}

const viewer = (role: string): Viewer => ({ sub: "ann", email: "ann@x", name: "ann", role, workspace: "w1", device: "d" });
const store = { sessionWs: () => "w1" } as any;
const farview = (found: boolean) => ({ clientTarget: () => (found ? { port: 1, session: "chat:a" } : null) });
const carry = async (v: Viewer, over: { found?: boolean; reach?: () => Promise<any> } = {}) => {
  const stream = new FakeStream();
  await carryFarview({ viewer: v, head: { farview: { screen: "s1" } }, stream, reader: { carry: Buffer.alloc(0) } }, { farview: farview(over.found ?? true), store, ...(over.reach ? { reach: over.reach as any } : {}) });
  return stream;
};

test("a read-only member is refused with its code beside the words, status as before", async () => {
  const s = await carry(viewer("viewer"));
  assert.equal(s.answered().head.status, 403);
  assert.equal(s.answered().body, '{"error":"a read-only member does not drive a tab","errorCode":{"key":"station.refused.browser.readOnly"}}');
  assert.equal(s.finished, true);
});

test("a host that does not answer is refused 503 with its code, its own words after the prefix", async () => {
  const s = await carry(viewer("member"), { reach: async () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:1")) });
  assert.equal(s.answered().head.status, 503);
  assert.equal(s.answered().body, '{"error":"the tab\'s host does not answer: connect ECONNREFUSED 127.0.0.1:1","errorCode":{"key":"station.refused.browser.hostAway"}}');
});

test("a tab that is not there says its words alone", async () => {
  const s = await carry(viewer("member"), { found: false });
  assert.equal(s.answered().head.status, 404);
  assert.equal(s.answered().body, '{"error":"no such Farview tab: its chat\'s browser is not running"}');
});
