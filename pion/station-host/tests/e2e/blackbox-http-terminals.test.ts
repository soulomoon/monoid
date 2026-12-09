// Black-box HTTP member-door parity tests (Batch 10): terminals list & end routes
// (corresponds to station/test/terminals.test.ts: GET /terminals, POST /terminals/:id/end
// RBAC viewer 403, unknown terminal 404 & cross-workspace scoping) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

    // 3a. Read-only viewer cannot open a new terminal (403).
    const vNew = await homeViewer.conn.openBi();
    await writeLine(vNew, { method: "POST", path: "/admin/api/terminals/new/view", headers: { "stillfail-lang": "en" }, terminal: { cols: 80, rows: 24 } });
    await vNew.finish();
    const vNewHead = await new LineReader(vNew).line();
    assert.equal(vNewHead.status, 403, JSON.stringify(vNewHead));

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
      const h17 = await new LineReader(s17).line();
      assert.equal(h17.status, 429, `17th terminal must be rejected 429, got ${JSON.stringify(h17)}`);
    } finally {
      for (const eid of extraIds) {
        await ask(homeOwner, "POST", `/terminals/${eid}/end`, {});
      }
      for (const es of extraStreams) {
        try { await es.finish(); } catch {}
      }
    }

    // 3i. POST /terminals/:id/end kills the PTY and removes it from GET /terminals.
    const ended = await ask(homeOwner, "POST", `/terminals/${termId}/end`, {});
    assert.equal(ended.status, 200, ended.text);
    await given("ended terminal removed from list", async () => {
      const g = await ask(homeOwner, "GET", "/terminals");
      return g.status === 200 && !g.json.terminals.some((x: any) => x.id === termId);
    }, station.err);
    await s1.finish();
    await s2.finish();
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
