import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runtimeList } from "./reference/runtime-view.ts";
import { Admin } from "../src/api/admin.ts";
import { runtimeCompatible, clientRuntimes } from "../src/api/runtime-compat.ts";
import { json, type Request } from "../src/api/request.ts";
import { RUNTIME_KINDS } from "../src/agents/runtime.ts";
import { SHAPES } from "../../client/core-ts/src/shapes/schema.ts";
import { conform } from "../../client/core-ts/src/conform.ts";
import { changedOf, digest } from "./reference/digest.ts";
const viewer = { sub: "u", email: "u@x", name: "", role: "owner", workspace: "w", device: "d" };
const request = (path: string, headers: Record<string,string> = {}, method = "GET", body: unknown = {}): Request => ({ path, headers, method, query: [], body: Buffer.from(JSON.stringify(body)), viewer, lang: "en" });
const modern = { "stillfail-runtimes": RUNTIME_KINDS.join(","), "stillfail-profile-services": "1" };
const data = JSON.parse(readFileSync(new URL("./fixtures/overview.json", import.meta.url), "utf8")).overview;
function overview() {
  const value = structuredClone(data);
  value.profiles.push({ ...structuredClone(value.profiles[0]), id: "hermes", runtime: "hermes", runtimes: ["hermes"] });
  return value;
}
const body = (a: ReturnType<typeof runtimeCompatible>) => JSON.parse(String(a.body));

test("an old runtime enum rejects Hermes, while the station's legacy view remains readable", () => {
  const before = SHAPES.RuntimeKind;
  assert.equal(before.kind, "enum");
  // (an old app's: a closed set, before RuntimeKind was open)
  SHAPES.RuntimeKind = { kind: "enum", values: [...clientRuntimes({})], default: null, client: before.client, doc: before.doc };
  try {
    const value = overview();
    assert.match((conform("Overview", value) as {error:string}).error, /profiles\[1\].runtime: unknown variant `hermes`/);
    const projected = body(runtimeCompatible(request("/overview"), json(200, JSON.stringify(value))));
    assert.ok("ok" in conform("Overview", projected));
    assert.equal(projected.profiles.length, 1);
    assert.equal(value.profiles.length, 2, "shared source remains intact");
    assert.equal(body(runtimeCompatible(request("/connects/cc", {}, "PUT"), json(200, JSON.stringify(value)))).profiles.length, 1);
    const sent = json(200, JSON.stringify(value));
    assert.equal(runtimeCompatible(request("/overview",modern), sent), sent, "negotiated reader gets the original answer");
  } finally { SHAPES.RuntimeKind = before; }
});

test("unsupported required sessions are omitted or give an update error; user payloads remain untouched", () => {
  const sessions = [{key:"cc",runtime:"claude"}, {key:"hm",runtime:"hermes"}];
  assert.deepEqual(body(runtimeCompatible(request("/sessions"),json(200,JSON.stringify(sessions)))),[sessions[0]]);
  assert.equal(runtimeCompatible(request("/sessions/hm"),json(200,JSON.stringify({session:sessions[1]}))).status,426);
  const transcript = json(200,JSON.stringify({runtime:"hermes",input:{runtime:"hermes"}}));
  assert.equal(runtimeCompatible(request("/sessions/hm/timeline"),transcript),transcript);
  assert.equal(runtimeCompatible(request("/modules/custom"),transcript),transcript);
  const messages = {entries:[{authorRuntime:"hermes",authorName:"Hermes",text:'{"runtime":"hermes"}',card:{runtime:"hermes"}}]};
  const projected = body(runtimeCompatible(request("/threads/1/entries"),json(200,JSON.stringify(messages))));
  assert.equal(projected.entries[0].authorRuntime,undefined);
  assert.equal(projected.entries[0].authorName,"Hermes");
  assert.equal(projected.entries[0].text,messages.entries[0].text);
  assert.deepEqual(projected.entries[0].card,messages.entries[0].card);
});

test("SSE replay and live frames are projected per reader, preserving IDs and split Unicode", async () => {
  const raw = `id: run.1\nevent: overview\ndata: ${JSON.stringify(overview())}\n\nid: run.2\nevent: session\ndata: {"key":"hm","runtime":"hermes"}\n\nid: run.3\nevent: thread\ndata: {"id":1,"entries":[{"authorRuntime":"hermes","text":"你好"}]}\n\n`;
  const bytes = Buffer.from(raw);
  async function* chunks() { for (let i=0;i<bytes.length;i+=7) yield bytes.subarray(i,i+7); }
  const result = runtimeCompatible(request("/events"),{status:200,headers:{"content-type":"text/event-stream"},body:chunks()});
  let text=""; for await (const chunk of result.body) text+=chunk.toString();
  assert.ok(text.includes("id: run.2\nevent: session-removed\ndata: {\"key\":\"hm\"}"));
  assert.ok(text.includes("你好"));
  assert.ok(!text.includes('"authorRuntime":"hermes"'));
  const first = JSON.parse(text.split("data: ")[1].split("\n")[0]);
  assert.equal(first.profiles.length,1);
});

test("relayed events are projected piece by piece, one text for every older stream told the same, and their end reaches the stream", async () => {
  const told = `id: run.7\nevent: session\ndata: {"key":"hm","runtime":"hermes"}\n\nid: run.8\nevent: thread\ndata: {"id":1,"entries":[{"authorRuntime":"hermes","text":"hi"}]}\n\n`;
  const stream = () => {
    const sends: ((text: string) => void)[] = [];
    let returned = false;
    const body: any = {
      [Symbol.asyncIterator]: () => body,
      next: async () => ({ done: true, value: undefined }),
      return: async () => { returned = true; return { done: true, value: undefined }; },
      relay: (send: (text: string) => void) => { sends.push(send); },
    };
    return { body, tell: (text: string) => sends.forEach((s) => s(text)), returned: () => returned };
  };
  const a = stream(), b = stream();
  const got: string[][] = [[], []];
  const ra = runtimeCompatible(request("/events"), { status: 200, headers: { "content-type": "text/event-stream" }, body: a.body }).body as any;
  const rb = runtimeCompatible(request("/events"), { status: 200, headers: { "content-type": "text/event-stream" }, body: b.body }).body as any;
  ra.relay((t: string) => got[0]!.push(t), () => {});
  rb.relay((t: string) => got[1]!.push(t), () => {});
  a.tell(told);
  b.tell(told);
  assert.equal(got[0]!.length, 1);
  assert.ok(got[0]![0]!.includes("id: run.7\nevent: session-removed\ndata: {\"key\":\"hm\"}\n\n"));
  assert.ok(!got[0]![0]!.includes('"authorRuntime":"hermes"'));
  assert.ok(got[0]![0]!.endsWith("\n\n"));
  assert.equal(got[1]![0], got[0]![0], "the same event told two older streams alike");
  const session = `id: run.9\nevent: session\ndata: {"key":"cc","runtime":"claude"}\n\n`;
  a.tell(session);
  b.tell(session);
  assert.ok(got[0]![1] === got[1]![1], "one event's piece is the one kept string");
  const live = `id: run.10\nevent: live\ndata: {"runtime":"hermes"}\n\n`;
  a.tell(live);
  assert.equal(got[0]![2], live, "what frame leaves as it is goes out as it came");
  await ra.return();
  assert.ok(a.returned(), "ending the projected stream ends the one it reads");
});

test("Admin applies compatibility to initial reads, account responses, batches and digest refreshes", async () => {
  const sessions = [{key:"cc",runtime:"claude"},{key:"hm",runtime:"hermes"}];
  let held: unknown;
  const readers = { data: "/tmp/runtime-compat", names:new Map(), read:async(op:string,args:any) => {
    if(op==="sessions") return JSON.stringify(sessions);
    if(op==="session") return JSON.stringify({session:sessions.find(s=>s.key===args.key)});
    if(op==="changed") {held=args.held;return JSON.stringify(changedOf(runtimeList(args.op,sessions,args.runtimes),"key",args.held));}
    return "[]";
  }};
  const admin = new Admin(readers as any, {agents:{overview:async()=>overview()} as any});
  const initial = await admin.handle(request("/overview")); assert.equal(body(initial).profiles.length,1);
  const current = await admin.handle(request("/overview",modern)); assert.equal(body(current).profiles.length,2);
  const batch = await admin.handle(request("/batch",{},"POST",{gets:["/sessions/cc","/sessions/hm"]}));
  assert.deepEqual(body(batch).answers[0].body,{session:sessions[0]}); assert.equal(body(batch).answers[1].status,426);
  let writes = 0;
  (admin as any).routes.push({ method:"POST", pattern:/^\/profiles\/compat-test$/, handle:async()=>{ writes++; return json(200,JSON.stringify({id:"new",overview:overview()})); } });
  const key = {"idempotency-key":"same-operation"};
  const oldWrite = await admin.handle(request("/profiles/compat-test",key,"POST"));
  const newWrite = await admin.handle(request("/profiles/compat-test",{...key,...modern},"POST"));
  assert.equal(writes,1);
  assert.equal(body(oldWrite).overview.profiles.length,1);
  assert.equal(body(newWrite).overview.profiles.length,2);
  const oldHeld = Object.fromEntries(sessions.map(s=>[s.key,digest(s)]));
  const changed = await admin.handle(request("/changed/sessions",{},"POST",{held:oldHeld}));
  assert.deepEqual(held,oldHeld); assert.deepEqual(body(changed),{order:["cc"],rows:[]});
  const newChanged = await admin.handle(request("/changed/sessions",modern,"POST",{held:oldHeld}));
  assert.deepEqual(body(newChanged),{order:["cc","hm"],rows:[]});
});

test("an agentIdentity naming a runtime an older core does not know is left out wherever it stands, nothing else touched", () => {
  const old = { "stillfail-runtimes": "claude,codex" };
  // the entries of a thread: its author and text kept, the identity gone
  const entries = { entries: [{ author: "k", authorKind: "agent", text: '{"agentIdentity":{"runtime":"copilot"}}', agentIdentity: { runtime: "copilot", model: "gpt-6" } }, { author: "c", agentIdentity: { runtime: "claude" } }] };
  const seen = body(runtimeCompatible(request("/threads/1/entries", old), json(200, JSON.stringify(entries))));
  assert.equal(seen.entries[0].agentIdentity, undefined);
  assert.equal(seen.entries[0].text, entries.entries[0].text, "what was written stays as written");
  assert.deepEqual(seen.entries[1].agentIdentity, { runtime: "claude" });
  // a search's hits and a list's rows: paths no shape names, walked because they say agentIdentity
  const hits = { hits: [{ author: "k", agentIdentity: { runtime: "copilot" } }] };
  assert.equal(body(runtimeCompatible(request("/search", old), json(200, JSON.stringify(hits)))).hits[0].agentIdentity, undefined);
  const rows = { rows: [{ thread: 1, last: { agentIdentity: { runtime: "copilot" }, text: "x" } }] };
  const changed = body(runtimeCompatible(request("/changed/shared", old, "POST"), json(200, JSON.stringify(rows))));
  assert.deepEqual(changed.rows[0].last, { text: "x" });
  // a core that knows it gets the answer as it was
  const sent = json(200, JSON.stringify(hits));
  assert.equal(runtimeCompatible(request("/search", modern), sent), sent);
});

test("runtime-compat projects overview-patch identically to full overview for pre-Kiro and pre-profile-services clients", async () => {
  const { Events } = await import("../src/api/events.ts");
  const { settle, testClock } = await import("./hub-fakes.ts");
  const preKiroKinds = RUNTIME_KINDS.filter((k) => k !== "kiro");
  const preKiroHeaders = { "stillfail-runtimes": preKiroKinds.join(","), "stillfail-profile-services": "1" };
  const noServicesHeaders = { "stillfail-runtimes": preKiroKinds.join(",") };

  const baseOverview = () => {
    const v = structuredClone(data);
    v.disabledRuntimes = ["claude", "kiro"];
    v.profiles.push(
      { ...structuredClone(v.profiles[0]), id: "kiro-1", runtime: "kiro", runtimes: ["kiro"] },
      { ...structuredClone(v.profiles[0]), id: "svc-1", runtime: null, runtimes: [], access: { kind: "service", key: "", service: "colab" }, service: "colab" },
      { ...structuredClone(v.profiles[0]), id: "jev-1", runtime: null, runtimes: [] },
    );
    v.logins = [
      { id: "l-claude", runtime: "claude" },
      { id: "l-kiro", runtime: "kiro" },
      { id: "l-svc", runtime: null, service: "colab" },
    ];
    v.move = { state: "idle" };
    return v;
  };

  const applyPatch = (base: Record<string, unknown>, patch: { set?: Record<string, unknown>; del?: string[] }) => {
    const next: Record<string, unknown> = { ...base };
    if (patch.set) for (const [k, v] of Object.entries(patch.set)) next[k] = v;
    if (patch.del) for (const k of patch.del) delete next[k];
    return next;
  };

  const readFrames = (body: AsyncIterable<Buffer>) => {
    const it = body[Symbol.asyncIterator]();
    const got: { id?: string; event: string; data: any }[] = [];
    let buf = "";
    const done = (async () => {
      for (;;) {
        const next = await it.next();
        if (next.done) break;
        buf += next.value.toString("utf8");
        for (let at; (at = buf.indexOf("\n\n")) >= 0; ) {
          const raw = buf.slice(0, at);
          buf = buf.slice(at + 2);
          let id: string | undefined;
          let event = "";
          let payload = "";
          for (const line of raw.split("\n")) {
            if (line.startsWith("id: ")) id = line.slice(4);
            else if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) payload = line.slice(6);
          }
          if (event) got.push({ id, event, data: JSON.parse(payload) });
        }
      }
    })();
    return { got, stop: async () => { await it.return?.(); await done; } };
  };

  for (const [label, headers] of [["pre-kiro", preKiroHeaders], ["no-profile-services", noServicesHeaders]] as const) {
    let current = baseOverview();
    const time = testClock();
    const events = new Events({
      readers: { read: async (op: string) => (op === "sharedOf" ? JSON.stringify({ rows: [], scope: null }) : "[]") } as any,
      said: () => [],
      subscribe: () => () => {},
      host: async () => ({ cpu: 1 }),
      jobLog: () => null,
      logNow: async () => null,
      sessionExists: () => true,
      clock: time.clock,
    });
    events.follow({ overview: async () => structuredClone(current) });
    const vPatch = { ...viewer, device: `dev-patch-${label}` };
    const vFull = { ...viewer, device: `dev-full-${label}` };

    const rawPatch = await events.open(vPatch, "en", false, [], [], null, false, [], false, null, true);
    const rawFull = await events.open(vFull, "en", false, [], [], null, false, [], false, null, false);
    const compatPatch = runtimeCompatible(request("/events", headers), rawPatch);
    const compatFull = runtimeCompatible(request("/events", headers), rawFull);
    const rPatch = readFrames(compatPatch.body as AsyncIterable<Buffer>);
    const rFull = readFrames(compatFull.body as AsyncIterable<Buffer>);

    // 1. Baseline full overview
    events.overviewChanged();
    await settle();
    const baseFromPatch = rPatch.got.find((e) => e.event === "overview")?.data;
    const baseFromFull = rFull.got.find((e) => e.event === "overview")?.data;
    assert.ok(baseFromPatch && baseFromFull, `${label}: baseline overviews delivered`);
    assert.equal(JSON.stringify(baseFromPatch), JSON.stringify(baseFromFull), `${label}: baseline byte-identical`);

    // 2. Mutate profiles (add another kiro + claude profile), logins, disabledRuntimes, counts, and delete `move`
    const updated = baseOverview();
    updated.counts = { sessions: 42, running: 3, warm: 5 };
    updated.disabledRuntimes = ["codex", "kiro"];
    updated.profiles.push(
      { ...structuredClone(data.profiles[0]), id: "kiro-2", runtime: "kiro", runtimes: ["kiro"] },
      { ...structuredClone(data.profiles[0]), id: "claude-2", runtime: "claude", runtimes: ["claude"] },
    );
    updated.logins.push({ id: "l-kiro-2", runtime: "kiro" });
    delete updated.move;
    current = updated;
    events.overviewChanged();
    await settle();

    const patches = rPatch.got.filter((e) => e.event === "overview-patch");
    const fulls = rFull.got.filter((e) => e.event === "overview");
    assert.equal(patches.length, 1, `${label}: opted-in client received overview-patch`);
    assert.equal(fulls.length, 2, `${label}: legacy full client received second full overview`);

    const applied = applyPatch(baseFromPatch, patches[0]!.data);
    const fullAfter = fulls[1]!.data;
    assert.equal(JSON.stringify(applied), JSON.stringify(fullAfter), `${label}: patched overview is byte-for-byte identical to full projected overview`);
    assert.ok(!JSON.stringify(applied).includes('"kiro"'), `${label}: kiro runtime is completely filtered out`);

    const beforeShape = SHAPES.RuntimeKind;
    SHAPES.RuntimeKind = { kind: "enum", values: [...preKiroKinds], default: null, client: beforeShape.client, doc: beforeShape.doc };
    try {
      const checked = conform("Overview", applied);
      assert.ok("ok" in checked, `${label}: patched overview conforms to pre-Kiro schema (${"error" in checked ? checked.error : ""})`);
    } finally {
      SHAPES.RuntimeKind = beforeShape;
    }

    await Promise.all([rPatch.stop(), rFull.stop()]);
  }
});

test("runtimeCompatible /events frameOnce caches by (vocabulary, event, data) without id: and preserves each frame's id", async () => {
  const preKiroKinds = RUNTIME_KINDS.filter((k) => k !== "kiro");
  const req = {
    method: "GET",
    path: "/events",
    query: {},
    headers: {
      "stillfail-runtimes": preKiroKinds.join(","),
      "stillfail-profile-services": "1",
    },
    body: Buffer.alloc(0),
    lang: "zh" as const,
    viewer: { email: "a@example.com", workspace: "ws-1", sub: "u1", role: "owner", home: true, device: "dev-1" } as any,
  };

  type Relayed = AsyncIterableIterator<Buffer> & { relay?: (send: (text: string) => void, ended: () => void) => void };
  const makeStream = () => {
    let emit: ((text: string) => void) | null = null;
    const body: Relayed = {
      [Symbol.asyncIterator]: () => body,
      next: async () => ({ done: true, value: undefined }),
      return: async () => ({ done: true, value: undefined }),
      relay: (send) => { emit = send; },
    };
    const compat = runtimeCompatible(req as any, { status: 200, headers: { "content-type": "text/event-stream" }, body });
    const received: string[] = [];
    (compat.body as Relayed).relay!((text) => received.push(text), () => {});
    return { send: (text: string) => emit!(text), received };
  };

  const s1 = makeStream();
  const s2 = makeStream();

  // Unique payload per test run so no prior cache entry interferes.
  const patchData = JSON.stringify({
    set: {
      profiles: [
        { id: "p-claude-cache", runtime: "claude", runtimes: ["claude"] },
        { id: "p-kiro-cache", runtime: "kiro", runtimes: ["kiro"] },
      ],
    },
  });
  const sessData = JSON.stringify({ key: "k-kiro-cache", runtime: "kiro" });

  let parses = 0;
  const origParse = JSON.parse;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parses++;
    return origParse(...args);
  }) as typeof JSON.parse;
  try {
    s1.send(`id: run.101\nevent: overview-patch\ndata: ${patchData}\n\n`);
    s2.send(`id: run.102\nevent: overview-patch\ndata: ${patchData}\n\n`);
    s2.send(`id: run.101\nevent: overview-patch\ndata: ${patchData}\n\n`);
    assert.equal(parses, 1, "identical overview-patch data across differing ids parses only once");
    assert.ok(s1.received[0]!.startsWith("id: run.101\nevent: overview-patch\ndata: "));
    assert.ok(s2.received[0]!.startsWith("id: run.102\nevent: overview-patch\ndata: "));
    assert.ok(!s1.received[0]!.includes('"kiro"') && !s2.received[0]!.includes('"kiro"'));
    assert.equal(s1.received[0], s2.received[1], "matching id reuses cached string output");

    s1.send(`id: run.201\nevent: session\ndata: ${sessData}\n\n`);
    s2.send(`id: run.202\nevent: session\ndata: ${sessData}\n\n`);
    assert.equal(parses, 2, "omitted session across differing ids parses only once");
    assert.equal(s1.received[1], 'id: run.201\nevent: session-removed\ndata: {"key":"k-kiro-cache"}\n\n');
    assert.equal(s2.received[2], 'id: run.202\nevent: session-removed\ndata: {"key":"k-kiro-cache"}\n\n');
  } finally {
    JSON.parse = origParse;
  }
});

test("invariant: an older client advertising a subset of RUNTIME_KINDS on GET /events?overviewPatch=1 still receives overview-patch", async () => {
  const { Events } = await import("../src/api/events.ts");
  const { routes } = await import("../src/api/routes/events.ts");
  const { settle, testClock } = await import("./hub-fakes.ts");
  // Drop the newest runtime (and omit profile-services) so any future RUNTIME_KINDS addition or capability gate
  // regression immediately fails CI instead of silently degrading older clients to full overview pushes.
  const olderRuntimes = RUNTIME_KINDS.slice(0, -1);
  const newestRuntime = RUNTIME_KINDS.at(-1)!;
  let count = 1;
  const time = testClock();
  const events = new Events({
    readers: { read: async (op: string) => (op === "sharedOf" ? JSON.stringify({ rows: [], scope: null }) : "[]") } as any,
    said: () => [],
    subscribe: () => () => {},
    host: async () => ({ cpu: 1 }),
    jobLog: () => null,
    logNow: async () => null,
    sessionExists: () => true,
    clock: time.clock,
  });
  events.follow({
    overview: async () => ({
      counts: { running: count },
      disabledRuntimes: [olderRuntimes[0], newestRuntime],
      profiles: [
        { id: "p-old", runtime: olderRuntimes[0] },
        { id: "p-new", runtime: newestRuntime },
      ],
    }),
  });
  const handler = routes({ events, sessionExists: () => true } as any)[0]!.handle;
  const req = {
    method: "GET",
    path: "/events",
    query: [["overviewPatch", "1"]],
    headers: { "stillfail-runtimes": olderRuntimes.join(",") },
    body: Buffer.alloc(0),
    lang: "zh" as const,
    viewer: { email: "a@example.com", workspace: "ws-1", sub: "u1", role: "owner", home: true, device: "dev-old" } as any,
  };
  const answer = runtimeCompatible(req as any, await handler(req as any, [] as any));
  assert.equal(answer.status, 200);
  const it = (answer.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const got: { event: string; data: any }[] = [];
  let buf = "";
  const reading = (async () => {
    for (;;) {
      const next = await it.next();
      if (next.done) break;
      buf += next.value.toString("utf8");
      for (let at; (at = buf.indexOf("\n\n")) >= 0; ) {
        const raw = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let event = "";
        let payload = "";
        for (const line of raw.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) payload = line.slice(6);
        }
        if (event) got.push({ event, data: JSON.parse(payload) });
      }
    }
  })();

  events.overviewChanged();
  await settle();
  count = 2;
  events.overviewChanged();
  await settle();

  assert.equal(got.filter((e) => e.event === "overview").length, 1, "baseline only; older client must not fall back to full overview");
  const patches = got.filter((e) => e.event === "overview-patch");
  assert.equal(patches.length, 1, "older client must receive overview-patch on subsequent update");
  assert.equal(patches[0]!.data.set.counts.running, 2);
  assert.ok(!JSON.stringify(got).includes(`"${newestRuntime}"`), "newest unknown runtime stays projected out");

  await it.return?.();
  await reading;
});

test("runtime-compat projects profilesPatch items (including frames without set and omitting profilesPatch when all filtered)", async () => {
  const { Events } = await import("../src/api/events.ts");
  const { routes } = await import("../src/api/routes/events.ts");
  const { settle, testClock } = await import("./hub-fakes.ts");
  const olderRuntimes = RUNTIME_KINDS.slice(0, -1);
  const newestRuntime = RUNTIME_KINDS.at(-1)!;
  let oldPercent = 10;
  let newPercent = 20;
  const time = testClock();
  const events = new Events({
    readers: { read: async (op: string) => (op === "sharedOf" ? JSON.stringify({ rows: [], scope: null }) : "[]") } as any,
    said: () => [],
    subscribe: () => () => {},
    host: async () => ({ cpu: 1 }),
    jobLog: () => null,
    logNow: async () => null,
    sessionExists: () => true,
    clock: time.clock,
  });
  events.follow({
    overview: async () => ({
      counts: { running: 1 },
      profiles: [
        { id: "p-old", runtime: olderRuntimes[0], quota: { state: "ok", windows: [{ usedPercent: oldPercent }] } },
        { id: "p-new", runtime: newestRuntime, quota: { state: "ok", windows: [{ usedPercent: newPercent }] } },
      ],
    }),
  });
  const handler = routes({ events, sessionExists: () => true } as any)[0]!.handle;
  const req = {
    method: "GET",
    path: "/events",
    query: [["overviewPatch", "1"], ["profilePatch", "1"]],
    headers: { "stillfail-runtimes": olderRuntimes.join(",") },
    body: Buffer.alloc(0),
    lang: "zh" as const,
    viewer: { email: "lin@example.com", workspace: "ws-1", sub: "u1", role: "owner", home: true, device: "dev-old" } as any,
  };
  const answer = runtimeCompatible(req as any, await handler(req as any, [] as any));
  assert.equal(answer.status, 200);
  const it = (answer.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const got: { event: string; data: any }[] = [];
  let buf = "";
  const reading = (async () => {
    for (;;) {
      const next = await it.next();
      if (next.done) break;
      buf += next.value.toString("utf8");
      for (let at; (at = buf.indexOf("\n\n")) >= 0; ) {
        const raw = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let event = "";
        let payload = "";
        for (const line of raw.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) payload = line.slice(6);
        }
        if (event) got.push({ event, data: JSON.parse(payload) });
      }
    }
  })();

  events.overviewChanged();
  await settle();

  // 1. Supported profile changes -> frame has profilesPatch.set with p-old (no set.profiles).
  oldPercent = 35;
  events.overviewChanged();
  await settle();

  // 2. Unsupported profile changes -> runtime-compat strips p-new and omits profilesPatch.
  newPercent = 55;
  events.overviewChanged();
  await settle();

  const patches = got.filter((e) => e.event === "overview-patch");
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[0]!.data.profilesPatch.set.map((p: any) => p.id), ["p-old"]);
  assert.equal(patches[0]!.data.profilesPatch.set[0].quota.windows[0].usedPercent, 35);
  assert.equal(patches[1]!.data.profilesPatch, undefined, "unsupported-only profilesPatch must be omitted after projection");
  assert.ok(!JSON.stringify(got).includes(`"${newestRuntime}"`), "newest unknown runtime stays projected out");

  await it.return?.();
  await reading;
});

test("runtime-compat same-ID runtime change to unsupported falls back to set.profiles so older clients remove the profile", async () => {
  const { Events } = await import("../src/api/events.ts");
  const { routes } = await import("../src/api/routes/events.ts");
  const { settle, testClock } = await import("./hub-fakes.ts");
  const olderRuntimes = RUNTIME_KINDS.slice(0, -1);
  const newestRuntime = RUNTIME_KINDS.at(-1)!;
  let p1Runtime = olderRuntimes[0]!;
  const time = testClock();
  const events = new Events({
    readers: { read: async (op: string) => (op === "sharedOf" ? JSON.stringify({ rows: [], scope: null }) : "[]") } as any,
    said: () => [],
    subscribe: () => () => {},
    host: async () => ({ cpu: 1 }),
    jobLog: () => null,
    logNow: async () => null,
    sessionExists: () => true,
    clock: time.clock,
  });
  events.follow({
    overview: async () => ({
      counts: { running: 1 },
      profiles: [
        { id: "p1", runtime: p1Runtime },
        { id: "p2", runtime: olderRuntimes[0] },
      ],
    }),
  });
  const handler = routes({ events, sessionExists: () => true } as any)[0]!.handle;
  const req = {
    method: "GET",
    path: "/events",
    query: [["overviewPatch", "1"], ["profilePatch", "1"]],
    headers: { "stillfail-runtimes": olderRuntimes.join(",") },
    body: Buffer.alloc(0),
    lang: "zh" as const,
    viewer: { email: "lin@example.com", workspace: "ws-1", sub: "u1", role: "owner", home: true, device: "dev-old" } as any,
  };
  const answer = runtimeCompatible(req as any, await handler(req as any, [] as any));
  const it = (answer.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const got: { event: string; data: any }[] = [];
  let buf = "";
  const reading = (async () => {
    for (;;) {
      const next = await it.next();
      if (next.done) break;
      buf += next.value.toString("utf8");
      for (let at; (at = buf.indexOf("\n\n")) >= 0; ) {
        const raw = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let event = "";
        let payload = "";
        for (const line of raw.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) payload = line.slice(6);
        }
        if (event) got.push({ event, data: JSON.parse(payload) });
      }
    }
  })();

  events.overviewChanged();
  await settle();
  const baseline = got.find((e) => e.event === "overview")!.data;
  assert.deepEqual(baseline.profiles.map((p: any) => p.id), ["p1", "p2"]);

  // Same ID p1 changes runtime from supported -> unsupported: must fall back to set.profiles projected to [p2].
  p1Runtime = newestRuntime;
  events.overviewChanged();
  await settle();

  const patch = got.find((e) => e.event === "overview-patch")!.data;
  assert.equal(patch.profilesPatch, undefined, "must fall back to set.profiles instead of profilesPatch");
  assert.deepEqual(patch.set.profiles.map((p: any) => p.id), ["p2"], "older client cleanly drops p1");
  assert.ok(!JSON.stringify(got).includes(`"${newestRuntime}"`));

  await it.return?.();
  await reading;
});
