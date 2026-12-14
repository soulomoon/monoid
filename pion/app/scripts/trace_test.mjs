// node --test pion/app/scripts/trace_test.mjs: trace.mjs's rules, one by one, and its privacy check.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bodyKept, calm, diffLines, holdsLocal, machineName, makeLines, markOf, maxBytesOf, parse, pathAliases, pathMappings, presentStalls, sameRun, stringify } from "./trace.mjs";

const HOST = 'CORETRACE {"host":{"localStation":null}}';

test("numbers keep the bytes they were written with", () => {
  const s = '{"settings":{"w":390.0,"h":844.0,"scale":2,"e":1.5e-7,"n":-0.0}}';
  assert.equal(stringify(parse(s)), s);
  assert.equal(stringify(parse('{"a":"中文\\n\\"x\\"","b":[true,false,null]}')), '{"a":"中文\\n\\"x\\"","b":[true,false,null]}');
});

test("rule 1: only CORETRACE and TEXTREC lines are kept, the text answers after the rest", () => {
  const log = [
    "some host chatter",
    'TEXTREC {"m":[15,400,0],"r":[14.5,3.1,21,14.5,3.1,0]}',
    'CORETRACE {"out":{"id":1,"call":"client.device"},"w":1.5}',
    "DRIVE ok until x",
    'CORETRACE {"in":{"id":1,"ok":null},"w":2.25}',
  ].join("\n");
  assert.deepEqual(makeLines(log), [
    '{"out":{"id":1,"call":"client.device"},"w":1.5}',
    '{"in":{"id":1,"ok":null},"w":2.25}',
    '{"textrec":{"m":[15,400,0],"r":[14.5,3.1,21,14.5,3.1,0]}}',
  ]);
});

test("rule 2: tokens at any depth, and the start's account and sign-in callback, are put as -", () => {
  const account = JSON.stringify({ sub: "alice", access: "eyJ.real", refresh: "r-1", accessExpires: 1 });
  const log = [
    `CORETRACE ${JSON.stringify({ env: { MBUI_CLOUD: "http://127.0.0.1:1", MBUI_CORE_ACCOUNT: account, MBUI_AUTH_COMPLETE: "code=abc" } })}`,
    'CORETRACE {"in":{"id":3,"value":{"accounts":[{"sub":"alice","Token":"t0","idToken":"i0","nested":{"password":"p","code_verifier":"v","secret":"s"}}]}}}',
    'CORETRACE {"in":{"id":4,"value":{"token":7}}}',
  ].join("\n");
  const [env, acc, num] = makeLines(log).map((l) => JSON.parse(l));
  assert.deepEqual(JSON.parse(env.env.MBUI_CORE_ACCOUNT), { sub: "alice", access: "-", refresh: "-", accessExpires: 1 });
  assert.equal(env.env.MBUI_AUTH_COMPLETE, "-");
  assert.equal(env.env.MBUI_CLOUD, "http://127.0.0.1:1");
  assert.deepEqual(acc.in.value.accounts[0], { sub: "alice", Token: "-", idToken: "-", nested: { password: "-", code_verifier: "-", secret: "-" } });
  // (only strings: a count named so is no token)
  assert.equal(num.in.value.token, 7);
  const bad = makeLines('CORETRACE {"env":{"MBUI_CORE_ACCOUNT":"not json"}}').map((l) => JSON.parse(l));
  assert.equal(bad[0].env.MBUI_CORE_ACCOUNT, "-");
});

test("rule 3: bytes over MAX_BYTES are kept as their length; a frame kept whole stays", () => {
  const big = "ab".repeat(20);
  const lines = makeLines([`CORETRACE {"in":{"id":1},"b":"${big}"}`, `CORETRACE {"in":{"id":2},"b":"abcd"}`, `CORETRACE {"still":{"id":1},"b":"${big}"}`].join("\n"), { maxBytes: 8 });
  assert.equal(lines[0], '{"in":{"id":1},"bn":20}');
  assert.equal(lines[1], '{"in":{"id":2},"b":"abcd"}');
  assert.equal(lines[2], `{"still":{"id":1},"b":"${big}"}`);
});

test("rule 4: a step naming the run's own log names {LOG}", () => {
  const lines = makeLines('CORETRACE {"step":"log do: peer send /w/out/07-x.log done"}', { logPath: "/w/out/07-x.log" });
  assert.equal(lines[0], '{"step":"log do: peer send {LOG} done"}');
});

test("rule 5: this machine's paths, through every symlink spelling, become placeholders; text answers holding one are left out", () => {
  const root = mkdtempSync(join(tmpdir(), "trace-test-"));
  try {
    const home = join(root, "home"), session = join(home, "sessions/c-1"), checkout = join(session, "w"), work = join(session, "e2e-local");
    const station = join(root, "tmp/mbui-e2e-1000");
    for (const d of [checkout, work, station]) mkdirSync(d, { recursive: true });
    symlinkSync(work, join(root, "work-link"));
    const mappings = pathMappings({ checkout, work: join(root, "work-link"), station, home });
    const ev = {
      env: { MBUI_DOWNLOADS_DIR: `${checkout}/pion/app/out/e2e/linux/07/downloads` },
      in: {
        id: 1,
        value: {
          root: `${station}/home`,
          files: [`${work}/files/e2e-photo.jpg`, `${root}/work-link/run/x`],
          tool: `${session}/invar/x`,
          other: `${home}/.cache/y`,
          [`${station}/home`]: "a key",
        },
      },
    };
    const [line, text] = makeLines([`CORETRACE ${JSON.stringify(ev)}`, `TEXTREC ${JSON.stringify({ s: [15, 400, 0, `${home}/x`], r: [0, 1] })}`, `TEXTREC {"m":[15,400,0],"r":[1]}`].join("\n"), { mappings });
    const got = JSON.parse(line);
    assert.equal(got.env.MBUI_DOWNLOADS_DIR, "/test-worktree/pion/app/out/e2e/linux/07/downloads");
    assert.equal(got.in.value.root, "/test-station/home");
    assert.deepEqual(got.in.value.files, ["/test-e2e/files/e2e-photo.jpg", "/test-e2e/run/x"]);
    assert.equal(got.in.value.tool, "/test-workspace/invar/x");
    assert.equal(got.in.value.other, "/test-home/.cache/y");
    // (a key is not changed (a replay looks it up as written): the privacy check refuses it instead)
    assert.ok(Object.hasOwn(got.in.value, `${station}/home`));
    assert.equal(text, '{"textrec":{"m":[15,400,0],"r":[1]}}');
    assert.ok(holdsLocal([line, '{"host":{"localStation":null}}'].join("\n"), { mappings }));
    assert.ok(pathAliases(join(root, "work-link")).includes(work));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rule 6: a forwarded site request keeps no credential header, query field or body field", () => {
  const body = Buffer.from(JSON.stringify({ user: "a", apiKey: "k", deep: { sessionId: "s" } })).toString("hex");
  const ev = { out: { id: 9, call: "station.preview", params: { path: "/x?a=1&token=abc&sig=z", headers: [["Authorization", "Bearer x"], ["Accept", "text/html"], ["Cookie", "c=1"]] } }, b: body };
  const [line] = makeLines(`CORETRACE ${JSON.stringify(ev)}`);
  const got = JSON.parse(line);
  assert.equal(got.out.params.path, "/x?a=1&token=-&sig=-");
  assert.deepEqual(got.out.params.headers, [["Authorization", "-"], ["Accept", "text/html"], ["Cookie", "-"]]);
  assert.deepEqual(JSON.parse(Buffer.from(got.b, "hex").toString("latin1")), { user: "a", apiKey: "-", deep: { sessionId: "-" } });
  assert.equal(Buffer.from(bodyKept(Buffer.from("a=1&password=2"))).toString(), "a=1&password=-");
  assert.equal(Buffer.from(bodyKept(Buffer.from("plain words"))).toString(), "plain words");
  // (a body that names a credential and is neither JSON nor a form: all of it)
  assert.equal(Buffer.from(bodyKept(Buffer.from("my secret words"))).toString(), "-");
  // (another call's params are its own)
  assert.equal(makeLines('CORETRACE {"out":{"call":"x","params":{"path":"/?token=1"}}}')[0], '{"out":{"call":"x","params":{"path":"/?token=1"}}}');
});

test("privacy: a path left, the machine's name, a private term, hex bytes or a local station refuse the trace", () => {
  const mappings = [["/home/me/w", "/test-worktree"], ["/home/me", "/test-home"]];
  const ok = ['{"host":{"localStation":null}}', '{"in":{"id":1,"value":"/test-home/x"}}'].join("\n");
  assert.equal(holdsLocal(ok, { mappings, hostname: "box-7" }), false);
  assert.ok(holdsLocal(ok + '\n{"in":{"v":"/home/me/w/y"}}', { mappings }));
  assert.ok(holdsLocal(ok + '\n{"in":{"v":"on box-7 now"}}', { mappings, hostname: "box-7" }));
  assert.ok(holdsLocal(ok + '\n{"in":{"v":"Acme Corp"}}', { mappings, privateTerms: ["acme"] }));
  assert.ok(holdsLocal(ok + `\n{"in":{"id":2},"b":"${Buffer.from("x /home/me/z").toString("hex")}"}`, { mappings }));
  // (/home/me/w put under /test-home by a partial scrub is still this machine's)
  assert.ok(holdsLocal(ok + '\n{"in":{"v":"/test-home/w/a"}}', { mappings }));
  assert.ok(holdsLocal('{"host":{"localStation":{"id":"s"}}}', { mappings }));
  // (no word of the machine's station at all: not a run's trace)
  assert.ok(holdsLocal('{"in":{"id":1}}', { mappings }));
});

test("same: two runs apart only in wall clocks, ids, times and the mark are the same run", () => {
  const run = (ws, st, t, mark) => [
    `{"out":{"id":1,"call":"chat.send","params":{"text":"hi ${mark}","station":"${ws}/${st}"}},"w":${t}}`,
    `{"in":{"id":1,"value":{"ok":true,"at":${t + 3},"chat":"chat:c-0123456789"}},"w":${t + 5}}`,
    `{"frame":${t + 9},"w":${t}}`,
  ].join("\n");
  const a = run("01M6W8GSGQRC5Y90S4HKG51NXP", "a".repeat(64), 100, "134501");
  const b = run("01M7AAAAAAAAAAAAAAAAAAAAAA", "b".repeat(64), 9000, "134501");
  assert.deepEqual(sameRun(a, b), { same: true, n: 2 });
  const c = a.replace('"hi', '"bye');
  assert.equal(sameRun(a, c).same, false);
  assert.deepEqual(calm(parse('{"w":1,"b":{"id":2,"x":"127.0.0.1:18787"}}')), { b: { id: "…", x: "127.0.0.1:<port>" }, w: "…" });
});

test("diff, mark and maxbytes", () => {
  const a = '{"out":{"id":1,"subscribe":{"topic":"prefs"}}}\n{"in":{"id":1}}';
  const b = '{"out":{"id":1,"subscribe":{"topic":"usage"}}}\n{"in":{"id":1}}\n{"in":{"id":1}}';
  assert.deepEqual(diffLines(a, b), ["asks 1 → 1, messages in 1 → 2", "  + 1× subscribe usage", "  - 1× subscribe prefs"]);
  assert.deepEqual(diffLines(a, a).slice(1), ["  the same asks"]);
  assert.equal(markOf('send("hi 134501") 999999', '{"t":"hi 134501 134501 1234567"}'), "134501");
  assert.equal(maxBytesOf(['{"b":"' + "00".repeat(20000) + '"}']), 20000);
  assert.equal(maxBytesOf(['{"b":"00"}']), 16384);
});

test("make refuses no host line", () => {
  // (the check needs the app's own word of its station; a log with it passes)
  const lines = makeLines(HOST);
  assert.equal(holdsLocal(lines.join("\n"), {}), false);
});

test("privacy: a machine whose name is a word of still.fail's own is not looked for by it", () => {
  assert.equal(machineName("station", ['"x": "station 上的数据"']), "");
  assert.equal(machineName("box-7", ['"x": "station"']), "box-7");
  // (a part of a longer word is not the word)
  assert.equal(machineName("tat", ['"x": "station"']), "tat");
});

test("rule 1: where it was recorded goes first, with the window as the app last had it", () => {
  const log = ['CORETRACE {"settings":{"w":390,"h":844,"scale":1,"platform":2,"inset":1}}', 'CORETRACE {"settings":{"w":390,"h":844,"scale":1,"platform":2,"inset":0}}'].join("\n");
  const lines = makeLines(log, { recorded: { host: "linux", load: 0.4, cores: 16 } });
  assert.equal(lines[0], '{"recorded":{"host":"linux","load":0.4,"cores":16,"window":{"w":390,"h":844,"scale":1,"inset":0}}}');
  assert.equal(makeLines(log).length, 2);
});

test("stalls: a frame whose present held the app over the bar is found; one held by its own work, or under the bar, is not", () => {
  const log = [
    "CORETRACE {\"frame\":1,\"w\":2}",
    "HANG trigger=stall sealed=presented phase=steady page=Home arranged=Small window=390x844 active=2106.8ms stall=2099.1ms work=2103.7ms busy=100% pieces=3 small=1/0ms lost=0 by: present 2099.1ms on present/host 2099.1ms, cpu 2093ms",
    "HANG trigger=stall sealed=presented phase=steady page=Home arranged=Small window=390x844 active=361.9ms stall=352.4ms work=355ms busy=97% pieces=2 small=1/0ms lost=0 by: present 352.4ms on present/host 352.4ms, cpu 340ms",
    "HANG trigger=stall sealed=presented phase=steady page=Home arranged=Small window=390x844 active=951.6ms stall=950.2ms work=951.2ms busy=99% pieces=2 small=2/0.5ms lost=0 by: frame 950.2ms (tree=0.1 layout=941.9) on tree layout 923.2ms, cpu 946.5ms",
    "HANG trigger=late_frame sealed=presented phase=steady page=Chat arranged=Small window=390x844 active=35.8ms stall=23.2ms work=31.3ms busy=87% pieces=3 small=1/1",
  ].join("\n");
  assert.deepEqual(presentStalls(log, 500), [{ page: "Home", phase: "steady", ms: 2099.1 }]);
  assert.deepEqual(presentStalls(log, 300).map((s) => s.ms), [2099.1, 352.4]);
  assert.deepEqual(presentStalls("", 500), []);
});

test("stalls: multi-contributor `by:` checks each `|` segment's own duration for `present`", () => {
  const over = "HANG trigger=stall sealed=presented phase=steady page=Chat arranged=Small window=390x844 active=3050.0ms stall=3049.3ms work=950.2ms busy=31% pieces=2 small=0/0ms lost=0 by: frame 950.2ms (tree=0.1 layout=941.9) | present 2099.1ms on present/host 2099.1ms";
  const under = "HANG trigger=stall sealed=presented phase=steady page=Chat arranged=Small window=390x844 active=1100.0ms stall=1070.7ms work=950.2ms busy=86% pieces=2 small=0/0ms lost=0 by: frame 950.2ms (tree=0.1 layout=941.9) | present 120.5ms on present/host 120.5ms";
  assert.deepEqual(presentStalls(over, 500), [{ page: "Chat", phase: "steady", ms: 2099.1 }]);
  assert.deepEqual(presentStalls(under, 500), []);
});
