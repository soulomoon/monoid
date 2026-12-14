// Black-box HTTP member-door parity tests (Batch 10): terminals list & end routes
// (corresponds to station/test/terminals.test.ts: GET /terminals, POST /terminals/:id/end
// RBAC viewer 403, unknown terminal 404 & cross-workspace scoping) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /terminals & POST /terminals/:id/end enforce RBAC, 404 & workspace scoping", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /terminals returns empty list for owner, viewer, and joined workspace.
    const t1 = await ask(homeOwner, "GET", "/terminals");
    assert.equal(t1.status, 200, t1.text);
    assert.ok(Array.isArray(t1.json?.terminals), t1.text);
    assert.equal(t1.json.terminals.length, 0);
    assert.equal((await ask(homeViewer, "GET", "/terminals")).status, 200);
    const t2 = await ask(joinedOwner, "GET", "/terminals");
    assert.equal(t2.status, 200, t2.text);
    assert.ok(Array.isArray(t2.json?.terminals), t2.text);

    // 2. POST /terminals/:id/end: viewer refused 403; unknown terminal -> 404 for owner & joined workspace.
    assert.equal((await ask(homeViewer, "POST", "/terminals/term-missing/end", {})).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/terminals/term-missing/end", {})).status, 404);
    assert.equal((await ask(joinedOwner, "POST", "/terminals/term-missing/end", {})).status, 404);

    // 3. Real PTY terminal duplex stream: open, screen replay, live I/O, multi-viewer, KIND.control release/takeover, workspace isolation & end.
    const KIND = { screen: 1, out: 2, state: 3, input: 16, resize: 17, control: 18 } as const;
    const encodeFrame = (kind: number, payload: Buffer | string) => {
      const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
      const out = Buffer.allocUnsafe(5 + body.length);
      out[0] = kind;
      out.writeUInt32BE(body.length, 1);
      body.copy(out, 5);
      return out;
    };
    class FrameReader {
      private reader: LineReader;
      private buf = Buffer.alloc(0);
      constructor(reader: LineReader) { this.reader = reader; }
      async nextFrame(label = "frame", timeoutMs = 8000): Promise<{ kind: number; payload: Buffer } | null> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          if (this.buf.length >= 5) {
            const len = this.buf.readUInt32BE(1);
            if (this.buf.length >= 5 + len) {
              const kind = this.buf[0]!;
              const payload = this.buf.subarray(5, 5 + len);
              this.buf = this.buf.subarray(5 + len);
              return { kind, payload };
            }
          }
          const rem = deadline - Date.now();
          if (rem <= 0) throw new Error(`timeout waiting for ${label} (buffered=${this.buf.length})`);
          const chunk = await Promise.race([
            this.reader.chunk(),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout waiting for ${label}`)), rem)),
          ]);
          if (chunk === null) return null;
          this.buf = Buffer.concat([this.buf, chunk]);
        }
      }
    }

    // 3a. Read-only viewer cannot open a new terminal (403, uncoded body).
    const vNew = await homeViewer.conn.openBi();
    await writeLine(vNew, { method: "POST", path: "/admin/api/terminals/new/view", headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24 } });
    await vNew.finish();
    const vNewReader = new LineReader(vNew);
    const vNewHead = await vNewReader.line();
    assert.equal(vNewHead.status, 403, JSON.stringify(vNewHead));
    // The exact bytes, as station/test/terminals.test.ts says them (`refusal()`: what follows the head line, no code).
    const vNewText = (await vNewReader.rest()).toString("utf8");
    assert.equal(vNewText, '{"error":"a read-only member does not open a terminal"}');

    // 3b. Owner opens a real PTY terminal.
    const s1 = await homeOwner.conn.openBi();
    await writeLine(s1, { method: "POST", path: "/admin/api/terminals/new/view", headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24 } });
    const lr1 = new LineReader(s1);
    const h1 = await lr1.line();
    assert.equal(h1.status, 200, JSON.stringify(h1));
    assert.equal(h1.headers?.["content-type"], "application/x-stillfail-terminal", JSON.stringify(h1));
    const fr1 = new FrameReader(lr1);
    const frames1: { kind: number; payload: Buffer }[] = [];
    let termId = "";
    let sawTypingTrue = false;
    while (!termId || !sawTypingTrue) {
      const f = await fr1.nextFrame(`initial-state-1 (types=${sawTypingTrue},n=${frames1.length})`, 4000);
      assert.ok(f, "stream ended before initial state");
      frames1.push(f);
      if (f.kind === KIND.state) {
        const st = JSON.parse(f.payload.toString("utf8"));
        if (st.id) termId = st.id;
        if (st.types === true) sawTypingTrue = true;
      }
    }
    assert.ok(termId.startsWith("term-"), `expected term-* id, got ${termId}`);

    // 3c. GET /terminals lists termId for w1 owner & viewer, and hides it from w2 joinedOwner.
    const listW1 = await ask(homeOwner, "GET", "/terminals");
    assert.ok(listW1.json.terminals.some((x: any) => x.id === termId), listW1.text);
    const listW1V = await ask(homeViewer, "GET", "/terminals");
    assert.ok(listW1V.json.terminals.some((x: any) => x.id === termId), listW1V.text);
    const listW2 = await ask(joinedOwner, "GET", "/terminals");
    assert.equal(listW2.json.terminals.some((x: any) => x.id === termId), false, listW2.text);

    // 3d. Cross-workspace view & end refused 404.
    const w2View = await joinedOwner.conn.openBi();
    await writeLine(w2View, { method: "POST", path: `/admin/api/terminals/${termId}/view`, headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24, control: false } });
    await w2View.finish();
    assert.equal((await new LineReader(w2View).line()).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/terminals/${termId}/end`, {})).status, 404);

    // 3e. Owner types BEFORE_ATTACH_MARK before second viewer attaches, so viewer's initial KIND.screen captures it and subsequent KIND.out only replays bytes after the snapshot.
    // Split the literal with empty quotes so the PTY input echo ("echo BEFORE_ATTACH''_MARK") never satisfies the wait before `sh` actually runs `echo` and emits the output line.
    await s1.write(encodeFrame(KIND.input, "echo BEFORE_ATTACH''_MARK\r"));
    let s1Pre = "";
    while (!s1Pre.includes("BEFORE_ATTACH_MARK\r\n") && !s1Pre.includes("BEFORE_ATTACH_MARK\n")) {
      const f = await fr1.nextFrame("before-attach-mark", 8000);
      assert.ok(f, `stream ended before BEFORE_ATTACH_MARK; got: ${s1Pre}`);
      if (f.kind === KIND.out || f.kind === KIND.screen) s1Pre += f.payload.toString("utf8");
    }

    // Second viewer (read-only) attaches to termId: gets 200 + initial screen containing BEFORE_ATTACH_MARK + types:false.
    const s2 = await homeViewer.conn.openBi();
    await writeLine(s2, { method: "POST", path: `/admin/api/terminals/${termId}/view`, headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24, control: false } });
    const lr2 = new LineReader(s2);
    const h2 = await lr2.line();
    assert.equal(h2.status, 200, JSON.stringify(h2));
    const fr2 = new FrameReader(lr2);
    let sawScreen2 = false;
    let screen2Text = "";
    let sawWatching2 = false;
    while (!sawScreen2 || !sawWatching2) {
      const f = await fr2.nextFrame("viewer-screen-state-2");
      assert.ok(f, "viewer stream ended before screen/state");
      if (f.kind === KIND.screen) {
        sawScreen2 = true;
        screen2Text += f.payload.toString("utf8");
      }
      if (f.kind === KIND.state) {
        const st = JSON.parse(f.payload.toString("utf8"));
        if (st.types === false) sawWatching2 = true;
      }
    }
    assert.ok(screen2Text.includes("BEFORE_ATTACH_MARK"), `initial KIND.screen must contain pre-attach output; got: ${JSON.stringify(screen2Text)}`);

    // 3f. Owner types a command via KIND.input and both s1 & s2 receive ONLY post-snapshot output (no duplicate BEFORE_ATTACH_MARK in s2 KIND.out).
    await s1.write(encodeFrame(KIND.input, "echo BLACKBOX_TERM''_OK\r"));
    let outAccum = "";
    while (!outAccum.includes("BLACKBOX_TERM_OK")) {
      const f = await fr1.nextFrame("echo-output");
      assert.ok(f, `stream ended before command output; got: ${outAccum}`);
      if (f.kind === KIND.out || f.kind === KIND.screen) outAccum += f.payload.toString("utf8");
    }
    let s2Out = "";
    while (!s2Out.includes("BLACKBOX_TERM_OK")) {
      const f = await fr2.nextFrame("viewer-post-snapshot-out");
      assert.ok(f, `viewer stream ended before post-snapshot output; got: ${s2Out}`);
      if (f.kind === KIND.out) s2Out += f.payload.toString("utf8");
    }
    assert.equal(s2Out.includes("BEFORE_ATTACH_MARK"), false, `viewer KIND.out must not replay pre-snapshot bytes: ${JSON.stringify(s2Out)}`);

    // 3g. In-band KIND.control release (只看) & takeover (接管) without reopening stream.
    await s1.write(encodeFrame(KIND.control, JSON.stringify({ control: false })));
    for (;;) {
      const f = await fr1.nextFrame("control-release");
      assert.ok(f, "stream ended waiting for types:false");
      if (f.kind === KIND.state && JSON.parse(f.payload.toString("utf8")).types === false) break;
    }
    await s1.write(encodeFrame(KIND.control, JSON.stringify({ control: true })));
    for (;;) {
      const f = await fr1.nextFrame("control-takeover");
      assert.ok(f, "stream ended waiting for types:true");
      if (f.kind === KIND.state && JSON.parse(f.payload.toString("utf8")).types === true) break;
    }

    // 3h. Capacity limit (MOST = 16): opening 15 more terminals succeeds, and the 17th returns 429.
    const extraIds: string[] = [];
    const extraStreams: any[] = [];
    try {
      for (let i = 0; i < 15; i++) {
        const es = await homeOwner.conn.openBi();
        extraStreams.push(es);
        await writeLine(es, { method: "POST", path: "/admin/api/terminals/new/view", headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24 } });
        const elr = new LineReader(es);
        const eh = await elr.line();
        assert.equal(eh.status, 200, `terminal #${i + 2} expected 200, got ${JSON.stringify(eh)}`);
        const efr = new FrameReader(elr);
        let eid = "";
        while (!eid) {
          const ef = await efr.nextFrame(`extra-term-${i + 2}`, 8000);
          assert.ok(ef, `extra terminal #${i + 2} ended before state`);
          if (ef.kind === KIND.state) eid = JSON.parse(ef.payload.toString("utf8")).id ?? "";
        }
        extraIds.push(eid);
      }
      const s17 = await homeOwner.conn.openBi();
      await writeLine(s17, { method: "POST", path: "/admin/api/terminals/new/view", headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24 } });
      await s17.finish();
      const h17Reader = new LineReader(s17);
      const h17 = await h17Reader.line();
      assert.equal(h17.status, 429, `17th terminal must be rejected 429, got ${JSON.stringify(h17)}`);
      const h17Text = (await h17Reader.rest()).toString("utf8");
      assert.equal(h17Text, '{"error":"a station keeps 16 terminals at most: end one first","errorCode":{"key":"station.refused.terminal.limit","args":{"limit":16}}}');
    } finally {
      for (const eid of extraIds) {
        await ask(homeOwner, "POST", `/terminals/${eid}/end`, {});
      }
      for (const es of extraStreams) {
        try { await es.finish(); } catch {}
      }
    }

    // 3i. POST /terminals/:id/end kills the PTY and removes it from GET /terminals once its views went (an ended
    //     terminal stays listed while a view is on it, as terminals.ts says: the next case looks at that).
    const ended = await ask(homeOwner, "POST", `/terminals/${termId}/end`, {});
    assert.equal(ended.status, 200, ended.text);
    await s1.finish();
    await s2.finish();
    await given("ended terminal removed from list", async () => {
      const g = await ask(homeOwner, "GET", "/terminals");
      return g.status === 200 && !g.json.terminals.some((x: any) => x.id === termId);
    }, station.err);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

/// A member credential of its own name (each view says who types and who looks by name).
function namedSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  const grantKeys = { keys: [{ kty: "OKP", crv: "Ed25519", x, kid: "k1" }] };
  const sign = (ws: string, device: string, role: string, name: string) => {
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ iss: "stillfail-cloud", ws, device, sub: `u-${name}`, email: `${name}@example.com`, name, role, iat: now - 10, exp: now + 3600, sid: `sid-${name}` })).toString("base64url");
    return `${head}.${body}.${cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
  };
  return { grantKeys, sign };
}

const TK = { screen: 1, out: 2, state: 3, input: 16, resize: 17, control: 18 } as const;
const tframe = (kind: number, payload: Buffer | string) => {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = kind;
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
};

/// One view of a terminal: its head, then every frame it is sent, kept as they come.
class TermView {
  head: any = null;
  readonly frames: { kind: number; payload: Buffer }[] = [];
  ended = false;
  private buf = Buffer.alloc(0);
  readonly stream: any;
  private constructor(stream: any) { this.stream = stream; }
  static async open(conn: any, id: string, terminal: Record<string, unknown>): Promise<TermView> {
    const stream = await conn.openBi();
    await writeLine(stream, { method: "POST", path: `/admin/api/terminals/${id}/view`, headers: { "stillfail-lang": "en" }, terminal });
    const v = new TermView(stream);
    const reader = new LineReader(stream);
    v.head = await reader.line();
    if (v.head.status !== 200) {
      await stream.finish().catch(() => {});
      return v;
    }
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.chunk();
          if (chunk === null) break;
          v.buf = Buffer.concat([v.buf, chunk]);
          while (v.buf.length >= 5 && v.buf.length >= 5 + v.buf.readUInt32BE(1)) {
            const n = v.buf.readUInt32BE(1);
            v.frames.push({ kind: v.buf[0]!, payload: Buffer.from(v.buf.subarray(5, 5 + n)) });
            v.buf = v.buf.subarray(5 + n);
          }
        }
      } catch {}
      v.ended = true;
    })();
    return v;
  }
  states(): any[] { return this.frames.filter((f) => f.kind === TK.state).map((f) => JSON.parse(f.payload.toString("utf8"))); }
  state(): any { return this.states().at(-1); }
  text(from = 0): string { return this.frames.slice(from).filter((f) => f.kind === TK.out || f.kind === TK.screen).map((f) => f.payload.toString("utf8")).join(""); }
  screens(from = 0): number { return this.frames.slice(from).filter((f) => f.kind === TK.screen).length; }
  send(kind: number, payload: Buffer | string) { return this.stream.write(tframe(kind, payload)); }
  close() { return this.stream.finish().catch(() => {}); }
}

test("blackbox HTTP: a terminal opened in its chat's folder; one view types, the others look; 接管 and in-band control; resizes only from the typing view; what a view asks checked; OSC 7 and 9;9 folders; ending one", { skip, timeout: 60000 }, async () => {
  const { grantKeys, sign } = namedSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: `${binOf("a-reply")}:/usr/bin:/bin`, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = await Promise.all([0, 1, 2, 3].map(() => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" })));
  const views: TermView[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const [ann, bob, carol, vic] = await Promise.all([["owner", "ann"], ["member", "bob"], ["member", "carol"], ["viewer", "vic"]].map(async ([role, name], i) => {
      const c = await openAdminConn(eps[i]!, a.id, at, sign("w1", eps[i]!.id(), role!, name!));
      assert.ok(c.helloReply.ok, JSON.stringify(c.helloReply));
      return c;
    }));
    const ask = async (c: typeof ann, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c!.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const open = async (c: typeof ann, id: string, terminal: Record<string, unknown>) => {
      const v = await TermView.open(c!.conn, id, terminal);
      views.push(v);
      return v;
    };
    const listed = async () => (await ask(ann, "GET", "/terminals")).json.terminals as any[];
    const until = (what: string, check: () => boolean | Promise<boolean>) => given(what, check, station.err, 10000);

    // What a view asks is checked: a size out of bounds is refused.
    for (const bad of [{ cols: 0, rows: 24 }, { cols: 80, rows: 9999 }]) assert.equal((await open(ann, "new", bad)).head.status, 400, JSON.stringify(bad));

    // 1. Opened in its chat's folder, at its size, typed into by the one who opened it.
    const chat = await ask(ann, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "terminals" });
    assert.equal(chat.status, 200, chat.text);
    const av = await open(ann, "new", { cols: 80, rows: 24, chat: chat.json.key });
    assert.equal(av.head.status, 200, JSON.stringify(av.head));
    await until("ann types", () => av.state()?.types === true);
    const id = av.state().id as string;
    const row = (await listed()).find((t) => t.id === id);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const folder = (() => { try { const r = db.prepare("SELECT cwd, workspace FROM sessions WHERE key = ?").get(chat.json.key) as any; return r.cwd ?? r.workspace; } finally { db.close(); } })();
    assert.ok(typeof folder === "string" && folder !== "");
    assert.deepEqual([row.cwd, row.chat, row.by, row.typing], [folder, chat.json.key, "ann", "ann"]);
    let mark = 0;
    /// What `stty size` says as `who` asks it (only a typing view's input reaches the program).
    const size = async (who: TermView) => {
      const tag = `SZ${++mark}`;
      const from = who.frames.length;
      await who.send(TK.input, `echo ${tag}'' $(stty size)\r`);
      await until(`${tag} said`, () => new RegExp(`${tag} \\d+ \\d+`).test(av.text(0)) || new RegExp(`${tag} \\d+ \\d+`).test(who.text(from)));
      const m = new RegExp(`${tag} (\\d+) (\\d+)`).exec(av.text(0)) ?? new RegExp(`${tag} (\\d+) (\\d+)`).exec(who.text(from))!;
      return `${m[2]}x${m[1]}`;
    };
    assert.equal(await size(av), "80x24");

    // 2. Bob asks to type but does not take it: he looks, his size changes nothing, his typing reaches nothing.
    const bv = await open(bob, id, { cols: 60, rows: 20 });
    await until("bob looks", () => bv.state()?.types === false && bv.state()?.typing === "ann");
    await bv.send(TK.input, "echo BOB''_TYPED\r");
    assert.equal(await size(av), "80x24");
    // A read-only member taking it only looks, and what it types reaches nothing either.
    const vv = await open(vic, id, { cols: 80, rows: 24, taken: true });
    await until("vic looks", () => vv.state()?.types === false && vv.state()?.typing === "ann");
    await vv.send(TK.input, "echo VIC''_TYPED\r");

    // 3. 接管: Carol takes it; Ann is told she looks and who types now, and her typing reaches nothing; its size is Carol's.
    const cv = await open(carol, id, { cols: 70, rows: 22, taken: true });
    await until("carol types", () => cv.state()?.types === true);
    await until("ann told", () => av.state()?.types === false && av.state()?.typing === "carol");
    await av.send(TK.input, "echo ANN''_TYPED\r");
    assert.equal(await size(cv), "70x22");
    assert.deepEqual((await listed()).find((t) => t.id === id).looking.sort(), ["ann", "bob", "vic"]);
    for (const not of ["BOB_TYPED", "VIC_TYPED", "ANN_TYPED"]) assert.ok(!cv.text(0).includes(not) && !av.text(0).includes(not), `${not} reached the program`);

    // 4. Resizes only from the typing view: the watchers are given the screen again at its size, the typing view not;
    //    a size or control that is no size or control is let be.
    const [annScreens, carolScreens] = [av.screens(), cv.screens()];
    await cv.send(TK.resize, JSON.stringify({ cols: 100, rows: 30 }));
    await until("carol's state at 100x30", () => cv.state()?.cols === 100 && cv.state()?.rows === 30);
    await until("ann given the screen again", () => av.screens() > annScreens);
    assert.equal(await size(cv), "100x30");
    assert.equal(cv.screens(), carolScreens, "the typing view is not given its own resize's screen");
    await av.send(TK.resize, JSON.stringify({ cols: 50, rows: 10 }));
    await cv.send(TK.resize, "nope");
    await cv.send(TK.control, "nope");
    assert.equal(await size(cv), "100x30");
    assert.equal(cv.state().types, true);

    // 5. In-band: Bob takes it on his stream at his size; Carol is told and given the screen at it.
    const carolBefore = cv.screens();
    await bv.send(TK.control, JSON.stringify({ control: true, taken: true, cols: 90, rows: 28 }));
    await until("bob types", () => bv.state()?.types === true && bv.state()?.cols === 90 && bv.state()?.rows === 28);
    await until("carol told", () => cv.state()?.types === false && cv.state()?.typing === "bob" && cv.screens() > carolBefore);
    assert.equal(await size(bv), "90x28");

    // 6. The shell's folder (OSC 7, a sequence split across what it writes; OSC 9;9) kept live in the list and states.
    await bv.send(TK.input, "printf '\\033]7;file://host/tmp/osc'; sleep 0.3; printf '/split\\007'\r");
    await until("OSC 7 folder", async () => (await listed()).find((t) => t.id === id)?.cwd === "/tmp/osc/split" && av.state()?.cwd === "/tmp/osc/split");
    await bv.send(TK.input, "printf '\\033]7;file://mac.local/tmp/%%E6%%96%%87%%E6%%A1%%A3\\007'\r");
    await until("OSC 7 folder, percent-encoded", async () => (await listed()).find((t) => t.id === id)?.cwd === "/tmp/文档");
    await bv.send(TK.input, "printf '\\033]9;9;\"/tmp/nine\"\\033\\\\'\r");
    await until("OSC 9;9 folder", async () => (await listed()).find((t) => t.id === id)?.cwd === "/tmp/nine" && bv.state()?.cwd === "/tmp/nine");

    // 7. Ending one kills its program: the views still on it are told how it ended, and it stays listed (ended) until
    //    none is left on it.
    assert.equal((await ask(bob, "POST", `/terminals/${id}/end`, {})).status, 200);
    // (how: `{code, signal}` as its runner said the exit, or null where the runner, told it is done, went first)
    const told = (e: unknown) => e === null || (JSON.stringify(e) === JSON.stringify({ code: null, signal: "KILL" }));
    for (const v of [av, bv, cv, vv]) await until("told it ended", () => v.state() !== undefined && "ended" in v.state() && told(v.state().ended));
    for (const v of [av, bv, cv, vv]) assert.equal(v.ended, false, "a view stays on an ended terminal until it goes");
    const kept = (await listed()).find((t) => t.id === id);
    assert.ok(kept !== undefined && "ended" in kept && told(kept.ended), JSON.stringify(kept));
    assert.deepEqual(kept.ended, av.state().ended);
    for (const v of [av, bv, cv, vv]) await v.close();
    await until("gone from the list", async () => !(await listed()).some((t) => t.id === id));
  } finally {
    for (const v of views) await v.close();
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
