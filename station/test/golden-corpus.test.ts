// G2 Oracle: 100% sanitized 11-runtime golden corpus verification test.
// Lives at top-level `station/test/golden-corpus.test.ts` so `scripts/station-slice.sh` and CI
// (`station-tests`) automatically collect and execute it.
//
// Runs standalone with `node --test station/test/golden-corpus.test.ts` and additionally exercises
// live `--sessions` authoritative parsers (`pion/station` `stillfail-pion` or `stillfail-reader`),
// `AgyDriver` `session/set_model`, `Pi` RPC parser, and `Rig` steer/unread/chat_post when native
// binaries are configured in env (as in CI `station-tests` and `scripts/native.ts run`).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgyDriver, agyOpening, noticeFailure as agyNoticeFailure } from "../src/agents/agy.ts";
import { hooksOf, SUBAGENT_HOOK, toolsLostIn } from "../src/agents/claude.ts";
import { AgentsHost, HostedProcess, type Heard } from "../src/agents/mb-agents.ts";
import { piProvider, piSetup } from "../src/agents/pi.ts";
import { blobId } from "../src/jobs/dirsync.ts";
import { chatPost, NOT_POSTED, unheld } from "../src/sessions/conversations.ts";
import { Store } from "../src/store/store.ts";
import { classifyCodexError, codexEvents, codexToolsLost, LiveFromCodex } from "./codex-reference.ts";
import { IGNORED, linkInside, submoduleUrl } from "./dirsync-reference.ts";
import { AcpReference, CursorReference, DshReference, LiveFromClaude, noticeFailure as refNoticeFailure, turnAfter } from "./reference/live.ts";
import { ALL_11_RUNTIMES, assertSanitized, loadCorpusJsonl, normalizeEvents, type GoldenCase, type Json } from "./golden-corpus/schema.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = join(TEST_DIR, "golden-corpus");
const SCALE_GATE_FILE = join(TEST_DIR, "..", "side", "pion-scale-gate.test.ts");
const THIS_TEST_FILE = fileURLToPath(import.meta.url);
const NOW = 1_700_000_000_000;

const hasSessionsProgram =
  Boolean(process.env.STILLFAIL_PION_READER) && existsSync(process.env.STILLFAIL_PION_READER!);

function listJsonlFiles(): string[] {
  return readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => join(CORPUS_DIR, f));
}

function loadAllCases(): GoldenCase[] {
  const all: GoldenCase[] = [];
  for (const file of listJsonlFiles()) {
    all.push(...loadCorpusJsonl(file));
  }
  return all;
}

function runAcpCase(c: GoldenCase): { events: Json[]; eventsAfterInject: Json[]; resendTriggered: boolean } {
  const { flavor, kept, session, steps } = c.input;
  const ref = new AcpReference(flavor, kept, () => NOW);
  ref.session = session;
  const events: Json[] = [];
  const eventsAfterInject: Json[] = [];
  let sawInject = false;
  let resendTriggered = false;
  const pushEvs = (evs: Json[]) => {
    events.push(...evs);
    if (sawInject) eventsAfterInject.push(...evs);
  };
  for (const step of steps) {
    if (step.$opened !== undefined) {
      ref.opened(step.$opened?.resumed === true);
    } else if (step.$prompt !== undefined) {
      pushEvs(ref.prompted(step.$prompt.owner, step.$prompt.text));
    } else if (step.$resend !== undefined) {
      pushEvs(ref.resent(step.$resend.owner));
    } else if (step.$inject !== undefined) {
      sawInject = true;
      pushEvs(ref.injected(step.$inject.id, step.$inject.takeOver, step.$inject.text));
    } else if (step.$aborting !== undefined) {
      ref.turn.aborting = true;
    } else {
      const said = ref.line(step);
      pushEvs(said.events);
      if (said.events.some((e) => e.type === "loadReplay")) resendTriggered = true;
    }
  }
  return {
    events: normalizeEvents(events),
    eventsAfterInject: normalizeEvents(eventsAfterInject),
    resendTriggered,
  };
}

test("golden-corpus sanitization gate: zero real emails, tokens, or production IDs across corpus, test, and scale gate", () => {
  const corpusFiles = readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".jsonl") || f.endsWith(".md") || f.endsWith(".ts"))
    .map((f) => join(CORPUS_DIR, f));
  assert.ok(corpusFiles.length >= 10, `expected at least 10 corpus files, got ${corpusFiles.length}`);
  const targets = [...corpusFiles, THIS_TEST_FILE];
  if (existsSync(SCALE_GATE_FILE)) targets.push(SCALE_GATE_FILE);
  for (const filePath of targets) {
    const content = readFileSync(filePath, "utf8");
    assertSanitized(content, filePath);
  }
});

test("golden-corpus coverage gate: every one of the 11 runtimes has a dedicated parser case (no multi-runtime inflation)", () => {
  const cases = loadAllCases();
  const dedicated = new Set<string>();
  for (const c of cases) {
    if (c.runtime !== "multi") dedicated.add(c.runtime);
  }
  for (const rt of ALL_11_RUNTIMES) {
    assert.ok(dedicated.has(rt), `missing dedicated golden corpus case with runtime === ${rt}`);
  }
  assert.ok(dedicated.has("dirsync"), "missing dedicated golden corpus case for dirsync");
  assert.ok(cases.some((c) => c.kind === "steer-unread"), "missing steer-unread golden case");
});

test("golden-corpus normalization gate: coalesces adjacent deltas and zeroes volatile timestamps while preserving causal order", () => {
  const raw = [
    { type: "turnStarted", turn: 17 },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "hel" } },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "lo" } },
    { type: "kept", line: { kind: "tool", startedAt: 1795969008051 } },
    { type: "turnEnded", turn: 17, outcome: { kind: "completed" } },
  ];
  assert.deepEqual(normalizeEvents(raw), [
    { type: "turnStarted" },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "hello" } },
    { type: "kept", line: { kind: "tool", startedAt: 0 } },
    { type: "turnEnded", outcome: { kind: "completed" } },
  ]);
});

test("golden-corpus agy ACP: oauth2 token expired noticeFailure, opening _meta, session/load ghost replay, exact post-steer phases", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "agy-acp.jsonl"));
  for (const c of cases) {
    if (c.kind === "agy-open-meta") {
      // Production agyOpening() from station/src/agents/agy.ts
      assert.deepEqual(agyOpening(c.input.instructions), c.expected.openingMeta, c.id);
      assert.deepEqual(agyOpening(c.input.emptyInstructions), c.expected.emptyOpeningMeta, c.id);
      continue;
    }

    if (c.id.startsWith("agy-oauth2-token-expired")) {
      const chunkStep = c.input.steps.find((s: Json) => s?.params?.update?.sessionUpdate === "agent_message_chunk");
      const text = chunkStep.params.update.content.text as string;
      assert.equal(refNoticeFailure(text), "auth", `${c.id}: ref noticeFailure`);
      assert.equal(agyNoticeFailure(text), "auth", `${c.id}: agy.ts noticeFailure`);
    }

    const { events, eventsAfterInject, resendTriggered } = runAcpCase(c);
    const ended = events.filter((e) => e.type === "turnEnded").map((e) => e.outcome);

    if (c.expected.notCompleted) {
      assert.ok(ended.length > 0, `${c.id}: expected turnEnded`);
      const last = ended.at(-1)!;
      assert.notEqual(last.kind, "completed", `${c.id}: must not misclassify as completed`);
      assert.equal(last.kind, c.expected.turnEnded.kind, c.id);
      assert.equal(last.reason, c.expected.turnEnded.reason, c.id);
      assert.ok(String(last.message).includes(c.expected.turnEnded.messageIncludes), `${c.id}: message=${last.message}`);
    }
    if (c.expected.outcomes) {
      assert.deepEqual(
        ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
        c.expected.outcomes,
        c.id,
      );
    }
    if (c.expected.resendTriggered) {
      assert.equal(resendTriggered, true, `${c.id}: ghost replay must trigger loadReplay resend`);
      const keptUsers = events.filter((e) => e.type === "kept" && e.line?.type === "user");
      assert.equal(keptUsers.length, c.expected.keptUserCount, `${c.id}: no duplicate user line on resend`);
      const keptAssistant = events
        .filter((e) => e.type === "kept" && e.line?.type === "assistant")
        .map((e) => e.line.text);
      assert.deepEqual(keptAssistant, c.expected.keptAssistantTexts, c.id);
      assert.equal(ended.at(-1)?.kind, c.expected.turnEnded.kind, c.id);
    }
    if (c.expected.phasesAfterInject) {
      const actualPhases = eventsAfterInject
        .filter((e) => e.type === "live" && e.event?.kind === "phase")
        .map((e) => e.event.phase);
      assert.deepEqual(actualPhases, c.expected.phasesAfterInject, `${c.id}: exact phase sequence after $inject`);
      assert.equal(ended.at(-1)?.kind, c.expected.turnEnded.kind, c.id);
    }
  }
});

test(
  "golden-corpus agy live driver: real AgyDriver emits session/new _meta.antigravity.systemPrompt.append and session/set_model",
  { skip: !hasSessionsProgram || process.platform === "win32" ? "STILLFAIL_PION_READER not configured in env" : false },
  async () => {
    const c = loadCorpusJsonl(join(CORPUS_DIR, "agy-acp.jsonl")).find((x) => x.kind === "agy-open-meta")!;
    const data = mkdtempSync(join(tmpdir(), "gc-agy-"));
    const home = join(data, "home");
    mkdirSync(home, { recursive: true });
    const dump = join(data, "dump");
    const fakeDir = join(TEST_DIR, "fake");
    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${fakeDir}${delimiter}${prevPath}`;
    const driver = new AgyDriver({ data });
    try {
      const opts = {
        key: "chat:gc-agy-set-model",
        profile: {
          id: "prof-agy-01",
          runtime: "agy" as const,
          home,
          access: { kind: "gemini-key", key: "synthetic-gemini-key" },
          env: { FAKE_DUMP: dump },
        },
        cwd: data,
        model: c.input.targetModelId,
        instructions: c.input.instructions,
        mcpToken: "tok_synthetic_01",
        mcpUrl: "http://127.0.0.1:4750/mcp",
        route: "route-gc-01",
      };
      const session = await driver.open(opts, () => {});
      try {
        const readRpc = () =>
          readFileSync(`${dump}.rpc`, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l));
        const opened = readRpc().find((m) => m.method === "session/new")?.params;
        assert.equal(opened?._meta?.antigravity?.systemPrompt?.append, c.input.instructions, "session/new must pass _meta.antigravity.systemPrompt.append");
        const initialSetModels = readRpc().filter((m) => m.method === "session/set_model");
        assert.deepEqual(
          initialSetModels.map((m) => m.params?.modelId),
          [c.expected.setModelInitial],
          "AgyDriver.open must emit session/set_model when target differs from currentModelId",
        );
        // Same-model retune must not emit a redundant session/set_model
        assert.equal(session.retune?.({ ...opts, model: c.input.sameModelId }), true);
        assert.equal(readRpc().filter((m) => m.method === "session/set_model").length, 1, "same-model retune must not resend session/set_model");
      } finally {
        await session.dispose();
      }
    } finally {
      process.env.PATH = prevPath;
      await driver.shutdown();
      rmSync(data, { recursive: true, force: true });
    }
  },
);

test("golden-corpus other ACP runtimes (grok, devin, hermes)", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "acp-other.jsonl"));
  for (const c of cases) {
    const { events } = runAcpCase(c);
    const ended = events.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    if (c.expected.outcomes) {
      assert.deepEqual(
        ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
        c.expected.outcomes,
        c.id,
      );
    }
    if (c.expected.turnEnded) {
      assert.equal(ended.at(-1)?.kind, c.expected.turnEnded.kind, c.id);
    }
    if (c.expected.hasSubagentEvent) {
      assert.ok(events.some((e) => e.type === "live" && e.event?.subagent === true), `${c.id}: expected subagent event`);
    }
    if (c.expected.toolsLost) {
      assert.ok(events.some((e) => e.type === "toolsLost"), `${c.id}: expected toolsLost event`);
    }
    if (c.expected.hasPlan) {
      assert.ok(events.some((e) => e.type === "live" && e.event?.kind === "plan"), `${c.id}: expected plan event`);
    }
  }
});

test("golden-corpus codex: gpt-6.2-astra model rejection, full turn lifecycle, and error classification matrix", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "codex.jsonl"));
  for (const c of cases) {
    if (c.kind === "codex-errors") {
      const actual = c.input.cases.map(([info, msg]: [Json, string]) => classifyCodexError(info, msg));
      assert.deepEqual(actual, c.expected.reasons, c.id);
      continue;
    }
    const live = new LiveFromCodex();
    const events: Json[] = [];
    for (const [method, params] of c.input.notices) {
      events.push(...codexEvents(live, method, params));
    }
    const norm = normalizeEvents(events);
    const ended = norm.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    assert.ok(ended.length > 0, `${c.id}: expected turnEnded`);
    const last = ended.at(-1)!;
    assert.equal(last.kind, c.expected.turnEnded.kind, c.id);
    if (c.expected.turnEnded.reason) assert.equal(last.reason, c.expected.turnEnded.reason, c.id);
    if (c.expected.turnEnded.message) assert.equal(last.message, c.expected.turnEnded.message, c.id);
    if (c.expected.toolsLost) {
      assert.ok(norm.some((e) => e.type === "toolsLost"), `${c.id}: expected toolsLost`);
      const lostNotice = c.input.notices.find(([m, p]: [string, Json]) => codexToolsLost(m, p) !== null);
      assert.ok(lostNotice !== undefined, `${c.id}: expected codexToolsLost match`);
    }
    if (c.expected.compacted) {
      assert.ok(norm.some((e) => e.type === "compacted"), `${c.id}: expected compacted`);
    }
    if (c.expected.stepTools) {
      const tools = norm
        .filter((e) => e.type === "live" && e.event?.kind === "start" && e.event?.step === "tool")
        .map((e) => e.event.tool);
      assert.deepEqual(tools, c.expected.stepTools, c.id);
    }
  }
});

test("golden-corpus claude & claude-tui: stream-json lifecycle, real hooksOf composition, turnAfter, and toolsLostIn", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "claude.jsonl"));
  for (const c of cases) {
    if (c.kind === "claude-stream") {
      const live = new LiveFromClaude();
      const events: Json[] = [];
      for (const frame of c.input.frames) {
        for (const ev of live.feed(frame)) events.push({ type: "live", event: ev });
      }
      const norm = normalizeEvents(events);
      const phases = norm.filter((e) => e.event?.kind === "phase").map((e) => e.event.phase);
      assert.deepEqual(phases, c.expected.phases, c.id);
      const tokDelta = norm.find((e) => e.event?.kind === "delta" && typeof e.event?.tokens === "number");
      assert.equal(tokDelta?.event?.tokens, c.expected.thinkingTokens, c.id);
      assert.ok(norm.some((e) => e.event?.kind === "end" && e.event?.id === c.expected.toolEnded), c.id);
      assert.equal(
        norm.some((e) => e.event?.kind === "start" && e.event?.subagent === true),
        c.expected.hasSubagentStep,
        c.id,
      );
    } else if (c.kind === "claude-tui-lifecycle") {
      // Exercise real production hooksOf() + SUBAGENT_HOOK + toolsLostIn() + turnAfter()
      assert.ok(existsSync(SUBAGENT_HOOK), "SUBAGENT_HOOK script must exist");
      const mergedHooks = hooksOf(...c.input.hookSets);
      assert.deepEqual(Object.keys(mergedHooks).sort(), [...c.expected.hookKeys].sort(), `${c.id}: hooksOf keys`);
      const turn = { busy: true, aborting: false, authFailure: null, closed: false };
      const calls = new Set<string>();
      const live = new LiveFromClaude();
      let sawToolsLost = false;
      for (const frame of c.input.frames) {
        live.feed(frame);
        if (toolsLostIn(frame, calls) !== null) sawToolsLost = true;
        turnAfter(frame, turn, () => NOW);
      }
      assert.equal(sawToolsLost, c.expected.toolsLost, `${c.id}: toolsLostIn`);
      assert.equal(turn.busy, c.expected.turnBusyAfterResult, `${c.id}: turnAfter busy`);
    }
  }
});

test("golden-corpus cursor & copilot: bridge lifecycle, toolsLost, and outcomes", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "cursor-copilot.jsonl"));
  for (const c of cases) {
    const ref = new CursorReference();
    const events: Json[] = [];
    for (const step of c.input.steps) {
      if (step.$prompt !== undefined) events.push(...ref.prompted());
      else if (step.$aborting !== undefined) ref.turn.aborting = true;
      else events.push(...ref.line(step).events);
    }
    const norm = normalizeEvents(events);
    const ended = norm.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    assert.deepEqual(
      ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
      c.expected.outcomes,
      c.id,
    );
    assert.equal(norm.some((e) => e.type === "toolsLost"), c.expected.toolsLost, c.id);
  }
});

test("golden-corpus dsh: stream attempts, toolsLost, and failure classifications", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "dsh.jsonl"));
  for (const c of cases) {
    const ref = new DshReference();
    const events: Json[] = [];
    for (const step of c.input.steps) {
      if (step.$prompt !== undefined) events.push(...ref.prompted());
      else events.push(...ref.line(step).events);
    }
    const norm = normalizeEvents(events);
    const ended = norm.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    assert.deepEqual(
      ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
      c.expected.outcomes,
      c.id,
    );
    assert.equal(norm.some((e) => e.type === "toolsLost"), c.expected.toolsLost, c.id);
  }
});

test("golden-corpus pi: production piSetup/piProvider contract", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "pi.jsonl")).filter((c) => c.kind === "pi-setup");
  for (const c of cases) {
    const provider = piProvider(c.input.route, c.input.model, c.input.effort, c.input.sessionRoute);
    assert.equal(provider.compat?.supportsDeveloperRole, c.expected.supportsDeveloperRole, c.id);
    const setup = piSetup(
      c.input.route,
      c.input.model,
      {
        key: "s-pi-01",
        profile: { id: "prof-pi-01", home: "/tmp/synthetic-pi" },
        cwd: "/tmp/synthetic-ws",
        effort: c.input.effort,
        instructions: "synthetic",
        mcpToken: "tok_synthetic_01",
        mcpUrl: c.input.mcpUrl,
        route: c.input.sessionRoute,
      },
      c.input.sessionFile,
      c.input.instructions,
      "/tmp/synthetic-pi/pi-bridge.mjs",
    );
    assert.equal(setup.args.includes("--offline"), c.expected.hasOfflineFlag, c.id);
    assert.equal(setup.args.includes("--no-approve"), c.expected.hasNoApproveFlag, c.id);
    assert.equal(setup.args[setup.args.indexOf("--model") + 1], c.expected.modelArg, c.id);
    assert.equal(setup.args[setup.args.indexOf("--thinking") + 1], c.expected.thinkingArg, c.id);
  }
});

test("golden-corpus steer -> unread cleanup -> real conversations.ts chatPost hold & release", async () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "steer-unread.jsonl"));
  for (const c of cases) {
    assert.equal(NOT_POSTED, c.expected.heldPrefix, c.id);
    const store = Store.open(":memory:");
    try {
      const key = "sl:CH01:1700000000.000001";
      const threadTs = "1700000000.000001";
      const to = `CH01/${threadTs}`;
      store.insertSession({
        key,
        connect: "sl",
        scope: "thread",
        title: "Steer Test",
        createdBy: c.input.user,
        runtime: "claude",
        profile: "synthetic-prof",
        workspace: "/tmp/synthetic-ws",
        cwd: "/tmp/synthetic-ws",
        token: "tok_synthetic_01",
        createdAt: NOW,
        lastActiveAt: NOW,
        ws: c.input.workspace,
      });
      const thread = store.openThread("slack:test", "CH01", threadTs, "Steer Test", c.input.user);
      store.joinThread(thread.id, key, "sl");
      // Simulate steered unread message that arrived before chat_post
      let unread: Array<{ message: { thread: number; n: number; ts: string } }> = [
        { message: { thread: thread.id, n: 2, ts: "1700000000.000002" } },
      ];
      let declared: Json = null;
      const posted: string[] = [];
      const fakeActor = {
        unreadIn: (tid: number) => unread.filter((u) => u.message.thread === tid),
        hasUnread: () => unread.length > 0,
        about: async () => {},
        declare: async (k: Json) => {
          declared = k;
          return true;
        },
        waitFor: async () => {},
        need: async () => {},
        currentTurnId: () => 1,
        messageIdentity: () => null,
        postedNow: () => {},
      };
      const fakeChat = {
        post: async (_target: Json, text: string) => {
          posted.push(text);
          return "1700000000.000003";
        },
        cards: true,
        loginCards: false,
      };
      const fakeHub: Json = {
        store,
        actors: new Map([[key, fakeActor]]),
        heldPosts: new Map(),
        heldCount: 0,
        openings: new Map(),
        chat: () => fakeChat,
        surface: () => "slack:test",
        config: () => ({ dataDir: "/tmp/synthetic-data" }),
        events: { emit: () => {} },
        cloud: { home: () => c.input.workspace },
        shared: () => {},
        suggestArchive: () => {},
        archive: { suggest: () => {} },
      };

      // 1. Before unread clears, real conversations.ts chatPost MUST hold the post back
      const heldResp = await chatPost(fakeHub, key, {
        to,
        text: c.input.postText,
        kind: c.expected.settledState,
        done: c.input.done,
      });
      assert.ok(heldResp.startsWith(c.expected.heldPrefix), `${c.id}: expected held response, got ${heldResp}`);
      const m = /Held as (held-\d+)/.exec(heldResp);
      assert.ok(m, `${c.id}: expected Held as held-N in ${heldResp}`);
      const heldId = m[1]!;
      assert.equal(posted.length, 0, `${c.id}: held post must not be posted yet`);

      // 2. Steer read completes -> unread clears
      unread = [];

      // 3. Re-sending with send=<heldId> via production unheld() + chatPost() posts and settles all_done
      const resolved = unheld(fakeHub, key, {
        to,
        send: heldId,
        kind: c.expected.settledState,
        done: c.input.done,
      });
      assert.equal(resolved.id, heldId, c.id);
      const releasedResp = await chatPost(fakeHub, key, resolved.args, resolved);
      assert.ok(releasedResp.startsWith(c.expected.releasedPrefix), `${c.id}: expected Posted response, got ${releasedResp}`);
      assert.equal(posted.length, c.expected.finalPostCount, c.id);
      assert.equal(posted[0], c.input.postText, c.id);
      assert.equal(declared?.kind, c.expected.settledState, `${c.id}: declared state must settle as all_done`);
    } finally {
      store.close();
    }
  }
});

test("golden-corpus dirsync: linkInside escape guard, submoduleUrl resolution, IGNORED set, and blobId", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "dirsync.jsonl"));
  for (const c of cases) {
    for (const [path, target, expected] of c.input.links) {
      assert.equal(linkInside(path, target), expected, `${c.id}: linkInside(${path}, ${target})`);
    }
    for (const [url, base, expected] of c.input.submodules) {
      assert.equal(submoduleUrl(url, base), expected, `${c.id}: submoduleUrl(${url}, ${base})`);
    }
    for (const dir of c.input.mustIgnore) {
      assert.ok(IGNORED.has(dir), `${c.id}: IGNORED must include ${dir}`);
    }
    assert.equal(blobId(Buffer.from(c.input.blob.text, "utf8")), c.input.blob.sha1, `${c.id}: blobId`);
  }
});

test(
  "golden-corpus live --sessions parser parity (pion/station or mb) on agy ACP, cursor, dsh, and pi streams",
  { skip: !hasSessionsProgram || process.platform === "win32" ? "STILLFAIL_PION_READER not configured in env" : false },
  async () => {
    const { throughProgram } = await import("./runtime-program.ts");
    const agyCases = loadCorpusJsonl(join(CORPUS_DIR, "agy-acp.jsonl")).filter((c) => c.kind === "acp-stream");
    const acpFlat: Json[] = [];
    for (const c of agyCases) {
      acpFlat.push({ $new: { flavor: c.input.flavor, kept: c.input.kept } });
      acpFlat.push({ $session: c.input.session });
      acpFlat.push(...c.input.steps);
    }
    await throughProgram("acp", acpFlat);

    const dshCases = loadCorpusJsonl(join(CORPUS_DIR, "dsh.jsonl"));
    const dshFlat: Json[] = [];
    for (const c of dshCases) {
      dshFlat.push({ $new: {} });
      dshFlat.push(...c.input.steps);
    }
    await throughProgram("dsh", dshFlat);

    const cursorCases = loadCorpusJsonl(join(CORPUS_DIR, "cursor-copilot.jsonl"));
    const cursorFlat: Json[] = [];
    for (const c of cursorCases) {
      cursorFlat.push({ $new: {} });
      cursorFlat.push(...c.input.steps);
    }
    await throughProgram("cursor", cursorFlat);

    // Feed pi.jsonl directly through real `stillfail-pion --sessions` (`parse_pi`) / `stillfail-reader --sessions`
    const piCase = loadCorpusJsonl(join(CORPUS_DIR, "pi.jsonl")).find((c) => c.kind === "pi-stream")!;
    const data = mkdtempSync(join(tmpdir(), "gc-pi-"));
    const host = AgentsHost.where(data);
    const owner = {};
    host.use(owner);
    try {
      const mark = JSON.stringify({ type: "response", id: "gc-pi-mark", command: "get_state", success: true, data: {} });
      const lines = [...piCase.input.frames.map((f: Json) => JSON.stringify(f)), mark].join("\n") + "\n";
      const linesFile = join(data, "pi-lines.jsonl");
      writeFileSync(linesFile, lines);
      const gotEvents: Json[] = [];
      let resolveMark!: () => void;
      const doneMark = new Promise<void>((r) => (resolveMark = r));
      const heard = (h: Heard) => {
        gotEvents.push(...h.events);
        for (const l of h.lines ?? []) {
          if (l.text === mark) resolveMark();
        }
      };
      const writer = `const fs=require("node:fs");process.stdin.once("data",()=>{process.stdout.write(fs.readFileSync(process.argv[1],"utf8"));});`;
      const proc = await HostedProcess.start(
        host,
        data,
        "gc-pi-01",
        process.execPath,
        ["-e", writer, linesFile],
        process.env as Record<string, string>,
        data,
        { label: "gc-pi", kind: "pi", heard, exit: () => {} },
        { busy: false, prompted: false, aborting: false },
      );
      try {
        proc.tell("begin");
        proc.write("go\n");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            doneMark,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("timeout waiting for pi HostedProcess sentinel mark")), 10_000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } finally {
        await proc.kill(1000);
      }
      const norm = normalizeEvents(gotEvents);
      const phases = norm.filter((e) => e.type === "live" && e.event?.kind === "phase").map((e) => e.event.phase);
      assert.deepEqual(phases, piCase.expected.phases, `${piCase.id}: real parse_pi phases`);
      const toolIds = norm
        .filter((e) => e.type === "live" && e.event?.kind === "start" && e.event?.step === "tool")
        .map((e) => e.event.id);
      assert.deepEqual(toolIds, piCase.expected.toolIds, `${piCase.id}: real parse_pi toolIds`);
      assert.ok(norm.some((e) => e.type === "turnEnded" && e.outcome?.kind === "completed"), `${piCase.id}: real parse_pi turnEnded`);
    } finally {
      await host.close(owner);
      rmSync(data, { recursive: true, force: true });
    }
  },
);
