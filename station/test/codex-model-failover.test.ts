// Codex `model_unsupported` classification + same-turn account failover & async model refresh.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock } from "effect";
import { Accounts, MODEL_UNSUPPORTED_FOR_MS, MODEL_UNSUPPORTED_TRIED_MOST } from "../src/sessions/accounts.ts";
import { failureNotice, failureNoticeCoded, retryable } from "../src/sessions/actor.ts";
import { codeProblems } from "./notice-code-check.ts";
import type { HubConfig, Profile } from "../src/sessions/config.ts";
import type { ProfileHealth } from "../src/sessions/pool.ts";
import { classifyCodexError } from "./codex-reference.ts";

function fakeClock(initial = 1_700_000_000_000) {
  let now = initial;
  const clock = {
    currentTimeMillisUnsafe: () => now,
  } as unknown as Clock.Clock;
  return { clock, advance: (ms: number) => { now += ms; }, now: () => now };
}

function makeProfile(id: string, name: string, models: string[], extra: Partial<Profile> = {}): Profile {
  return {
    id,
    name,
    runtimes: ["codex"],
    home: `/tmp/${id}`,
    model: models[0],
    models,
    named: models,
    backgroundOnMessage: false,
    enabled: true,
    ...extra,
  };
}

function makeHarness(profiles: Profile[], initialProfile: string, model: string | null = "gpt-6.2-astra", pinned = false) {
  const clk = fakeClock();
  const row: any = {
    key: "s-codex-failover",
    runtime: "codex",
    profile: initialProfile,
    profilePinned: pinned,
    profiles: null,
    model,
    effort: null,
    fast: null,
    speed: null,
    context: null,
    ws: "ws-main",
    runtimeSessionId: "th-1",
    createdBy: "lin@example.com",
  };
  const healthMap = new Map<string, ProfileHealth>();
  for (const p of profiles) {
    healthMap.set(p.id, { check: { state: "ok", checkedAt: clk.now() - 10_000 }, quota: { state: "ok", windows: [{ usedPercent: 10 }] } });
  }
  const refreshed: string[] = [];
  const movedEvents: string[] = [];
  const store: any = {
    getSession: (k: string) => (k === row.key ? row : null),
    setSessionProfile: (k: string, nextId: string, isPinned: boolean, kept: string[] | null) => {
      if (k !== row.key) return;
      row.profile = nextId;
      row.profilePinned = isPinned;
      row.profiles = kept;
    },
    ranIn: () => {},
    setSessionRuntime: (k: string, rt: string, nextId: string, isPinned: boolean, m: string | null) => {
      if (k !== row.key) return;
      row.runtime = rt;
      row.profile = nextId;
      row.profilePinned = isPinned;
      row.model = m;
    },
    setSessionContextBefore: () => {},
    lastTurn: () => null,
    capAdmitted: () => null,
  };
  const config = { profiles, disabledRuntimes: [] } as unknown as HubConfig;
  const accounts = new Accounts({
    config: () => config,
    store,
    running: () => [],
    clock: clk.clock,
    moved: (_k, was) => movedEvents.push(`${was.profile}->${row.profile}`),
  });
  accounts.setHealth((id) => healthMap.get(id) ?? {});
  accounts.setRefreshModels((id) => {
    refreshed.push(id);
  });
  return { accounts, row, healthMap, refreshed, movedEvents, clk };
}

test("classifyCodexError classifies Codex model-unsupported messages without misclassifying transient or limit errors", () => {
  assert.equal(
    classifyCodexError(null, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."),
    "model_unsupported",
  );
  assert.equal(
    classifyCodexError({ badRequest: null }, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."),
    "model_unsupported",
  );
  assert.equal(
    classifyCodexError({ other: { httpStatusCode: 400 } }, "The model `gpt-6.2-astra` does not exist or you do not have access to it."),
    "model_unsupported",
  );
  assert.equal(classifyCodexError({ other: { httpStatusCode: 404 } }, "error code: model_not_found"), "model_unsupported");
  assert.equal(classifyCodexError({ other: { httpStatusCode: 400 } }, "Unsupported model: gpt-6.2-astra"), "model_unsupported");
  assert.equal(
    classifyCodexError({ other: { httpStatusCode: 403 } }, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."),
    "model_unsupported",
  );

  // Must never misclassify transient network, rate-limit, auth, region, parameter, or old-CLI errors
  assert.equal(
    classifyCodexError({ responseStreamDisconnected: { httpStatusCode: null } }, "stream disconnected before completion: model not supported"),
    "network",
  );
  assert.equal(
    classifyCodexError({ rateLimitExceeded: { httpStatusCode: 429 } }, "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."),
    "rate_limit",
  );
  assert.equal(classifyCodexError("unauthorized", "model not supported"), "auth");
  assert.equal(classifyCodexError({ other: { httpStatusCode: 403 } }, "region is not supported"), "refused");
  assert.equal(classifyCodexError(null, "Parameter 'temperature' is not supported by this model"), "model");
  assert.equal(classifyCodexError(null, "The model tried to call tool x: not found"), "model");
  assert.equal(classifyCodexError(null, '{"detail":"Unsupported parameter"}'), "model");
  assert.equal(
    classifyCodexError(null, "This model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."),
    "model",
  );
});

test("modelUnsupported fails over in-turn to another profile supporting the model and triggers async model refresh", () => {
  const freeStale = makeProfile("prof-free", "Free Stale", ["gpt-6.2-astra", "gpt-5.4"]);
  const freeFiltered = makeProfile("prof-free-2", "Free Filtered", ["gpt-5.4"]);
  const pro = makeProfile("prof-pro", "Pro Account", ["gpt-6.2-astra", "gpt-5.4"]);
  const { accounts, row, refreshed, healthMap, clk } = makeHarness([freeStale, freeFiltered, pro], "prof-free", "gpt-6.2-astra");

  const moved = accounts.modelUnsupported(row.key, "prof-free", []);
  assert.deepEqual(moved, ["Free Stale", "Pro Account"]);
  assert.equal(row.profile, "prof-pro", "switches directly to Pro account, skipping Free Filtered that lacks the model");
  assert.deepEqual(refreshed, ["prof-free"], "triggers background model refresh for the failed profile");

  // While background refresh is still pending, prof-free is excluded for gpt-6.2-astra but still usable for gpt-5.4
  assert.equal(accounts.isModelUnsupported("prof-free", "gpt-6.2-astra"), true);
  assert.equal(accounts.isModelUnsupported("prof-free", "gpt-5.4"), false);

  // P1-2: if a newer profile check completes 2s later and STILL lists gpt-6.2-astra (stale upstream list),
  // the negative cache MUST remain active for the 10m window so new sessions do not re-hit the failing account.
  clk.advance(2_000);
  healthMap.set("prof-free", {
    check: { state: "ok", checkedAt: clk.now(), models: ["gpt-6.2-astra", "gpt-5.4"] },
    quota: { state: "ok", windows: [{ usedPercent: 10 }] },
  });
  assert.equal(accounts.isModelUnsupported("prof-free", "gpt-6.2-astra"), true);

  // Once a newer profile check stops listing gpt-6.2-astra (cache converged), the temporary mark clears automatically.
  clk.advance(5_000);
  healthMap.set("prof-free", {
    check: { state: "ok", checkedAt: clk.now(), models: ["gpt-5.4"] },
    quota: { state: "ok", windows: [{ usedPercent: 10 }] },
  });
  assert.equal(accounts.isModelUnsupported("prof-free", "gpt-6.2-astra"), false);
});

test("modelUnsupported keys negative cache by accountKey (P2-1) and handles unlisted custom models (P2-2)", () => {
  // P2-1: two profiles sharing the same underlying account share the negative cache
  const a1 = makeProfile("p-a1", "Account A (1)", ["gpt-6.2-astra"]);
  const a2 = makeProfile("p-a2", "Account A (2)", ["gpt-6.2-astra"]);
  const b1 = makeProfile("p-b1", "Account B", ["gpt-6.2-astra"]);
  const h = makeHarness([a1, a2, b1], "p-a1", "gpt-6.2-astra");
  h.healthMap.set("p-a1", { account: "acct-shared-a", check: { state: "ok", checkedAt: h.clk.now() - 1000 }, quota: { state: "ok", windows: [{ usedPercent: 10 }] } });
  h.healthMap.set("p-a2", { account: "acct-shared-a", check: { state: "ok", checkedAt: h.clk.now() - 1000 }, quota: { state: "ok", windows: [{ usedPercent: 10 }] } });
  h.healthMap.set("p-b1", { account: "acct-b", check: { state: "ok", checkedAt: h.clk.now() - 1000 }, quota: { state: "ok", windows: [{ usedPercent: 10 }] } });

  const moved = h.accounts.modelUnsupported(h.row.key, "p-a1", []);
  assert.deepEqual(moved, ["Account A (1)", "Account B"], "skips p-a2 sharing the same account and fails over directly to Account B");
  assert.equal(h.accounts.isModelUnsupported("p-a2", "gpt-6.2-astra"), true);

  // P2-2: custom model not listed on any profile still fails over to another eligible profile (strict = all.some(serves) = false)
  const c1 = makeProfile("c1", "Custom 1", ["gpt-5.4"]);
  const c2 = makeProfile("c2", "Custom 2", ["gpt-5.4"]);
  const hCustom = makeHarness([c1, c2], "c1", "gpt-custom-preview");
  assert.deepEqual(hCustom.accounts.modelUnsupported(hCustom.row.key, "c1", []), ["Custom 1", "Custom 2"]);

  // FB-121: when every other profile already has a live provider check.models catalog omitting the model, fail fast
  // instead of spawning doomed processes on every account.
  const agy1 = { ...makeProfile("agy-1", "Agy 1", ["gemini-4-neon"]), runtime: "agy" as const, runtimes: ["agy" as const] };
  const agy2 = { ...makeProfile("agy-2", "Agy 2", ["gemini-4-neon"]), runtime: "agy" as const, runtimes: ["agy" as const] };
  const hAgy = makeHarness([agy1, agy2], "agy-1", "gemini-4-argon");
  hAgy.row.runtime = "agy";
  hAgy.healthMap.set("agy-1", { account: "acct-a1", check: { state: "ok", checkedAt: hAgy.clk.now() - 1000, models: ["gemini-4-neon"] }, quota: { state: "ok", windows: [{ usedPercent: 10 }] } });
  hAgy.healthMap.set("agy-2", { account: "acct-a2", check: { state: "ok", checkedAt: hAgy.clk.now() - 1000, models: ["gemini-4-neon"] }, quota: { state: "ok", windows: [{ usedPercent: 10 }] } });
  assert.equal(hAgy.accounts.modelUnsupported(hAgy.row.key, "agy-1", []), null, "skips account whose live check.models omits requested model");
});

test("modelUnsupported never loops back to already-tried profiles and fails fast when exhausted or capped", () => {
  const p1 = makeProfile("p1", "Acc 1", ["gpt-6.2-astra"]);
  const p2 = makeProfile("p2", "Acc 2", ["gpt-6.2-astra"]);
  const { accounts, row, refreshed } = makeHarness([p1, p2], "p1", "gpt-6.2-astra");

  // Hop 1: p1 -> p2
  assert.deepEqual(accounts.modelUnsupported(row.key, "p1", []), ["Acc 1", "Acc 2"]);
  assert.equal(row.profile, "p2");

  // Hop 2: p2 also fails with p1 already in tried -> returns null immediately (no loop back to p1!)
  assert.equal(accounts.modelUnsupported(row.key, "p2", ["p1"]), null);
  assert.equal(row.profile, "p2");
  assert.deepEqual(refreshed, ["p1", "p2"]);

  // Hard cap: when tried already has MODEL_UNSUPPORTED_TRIED_MOST distinct profiles, fails fast even if another exists
  const p3 = makeProfile("p3", "Acc 3", ["gpt-6.2-astra"]);
  const h2 = makeHarness([p1, p2, p3], "p1", "gpt-6.2-astra");
  const manyTried = Array.from({ length: MODEL_UNSUPPORTED_TRIED_MOST }, (_, i) => `old-${i}`);
  assert.equal(h2.accounts.modelUnsupported(h2.row.key, "p1", manyTried), null);
});

test("modelUnsupported fails fast for pinned profiles and expires fail-open after MODEL_UNSUPPORTED_FOR_MS", () => {
  const p1 = makeProfile("p1", "Pinned Free", ["gpt-6.2-astra"]);
  const p2 = makeProfile("p2", "Pro Backup", ["gpt-6.2-astra"]);
  const { accounts, row, refreshed, clk } = makeHarness([p1, p2], "p1", "gpt-6.2-astra", true);

  assert.equal(accounts.modelUnsupported(row.key, "p1", []), null);
  assert.equal(row.profile, "p1", "pinned session stays on its profile");
  assert.deepEqual(refreshed, ["p1"], "still refreshes stale model cache in background");
  assert.equal(accounts.isModelUnsupported("p1", "gpt-6.2-astra"), true);

  // Fail-open after TTL expires even if background check never completed
  clk.advance(MODEL_UNSUPPORTED_FOR_MS + 1);
  assert.equal(accounts.isModelUnsupported("p1", "gpt-6.2-astra"), false);
});

test("failureNotice formats model_unsupported with the provider message instead of auth expired", () => {
  const msg = "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.";
  const notice = failureNotice({ kind: "failed", reason: "model_unsupported" as any, message: msg });
  assert.ok(notice.includes(msg), notice);
  assert.ok(!/登录|sign in|expired|auth/i.test(notice), `must not report auth expired: ${notice}`);
  // (its code: the model's words, the provider's first line quoted in it, never the sign-in's)
  const coded = failureNoticeCoded({ kind: "failed", reason: "model_unsupported" as any, message: msg });
  assert.equal(coded.text, notice);
  assert.deepEqual(coded.code, { key: "station.notice.modelWhy", args: { why: msg }, failed: true });
  assert.deepEqual(codeProblems(coded.code, coded.text), []);
  assert.equal(retryable({ outcome: "failed", declared: null, detail: `model_unsupported: ${msg}` }), true);
});

test("agy closed-catalog live check.models filters out google-vertex profiles omitting the model in runOn, spend, takeAcross, and refillsAt", () => {
  const cc = {
    ...makeProfile("cc-sub", "Claude Sub", ["claude-opus-5-5"]),
    runtime: "claude" as const,
    runtimes: ["claude" as const],
    access: { kind: "subscription" as const },
  };
  const agySub = {
    ...makeProfile("agy-sub", "Agy Sub", ["claude-opus-5-5", "gemini-4-neon"]),
    runtime: "agy" as const,
    runtimes: ["agy" as const],
    access: { kind: "subscription" as const },
  };
  const vertex = {
    ...makeProfile("agy-vx", "Google Vertex AI", ["claude-opus-5-5", "gemini-4-neon"]),
    runtime: "agy" as const,
    runtimes: ["agy" as const],
    access: { kind: "api-provider" as const, provider: "google-vertex", key: "{}" },
  };

  // 1) Cross-runtime takeAcross (from spent Claude session) must NOT route claude-opus-5-5 onto Google Vertex AI
  //    whose ok check.models only lists Gemini models, and refillsAt must wait for Claude's reset instead of `now`.
  const hAcross = makeHarness([cc, vertex], "cc-sub", "claude-opus-5-5");
  hAcross.row.runtime = "claude";
  const resetAt = hAcross.clk.now() + 60 * 60 * 1000;
  hAcross.healthMap.set("cc-sub", {
    account: "acct-cc",
    check: { state: "ok", checkedAt: hAcross.clk.now() - 1000, models: ["claude-opus-5-5"] },
    quota: { state: "ok", windows: [{ usedPercent: 100, resetsAt: resetAt, minutes: 300 }] },
  });
  hAcross.healthMap.set("agy-vx", {
    account: "acct-vx",
    check: { state: "ok", checkedAt: hAcross.clk.now() - 1000, models: ["gemini-4-neon", "gemini-4-hydrogen"] },
    quota: null,
  });
  const pickedAcross = hAcross.accounts.runOn(hAcross.row.key, false, false, true);
  assert.equal(pickedAcross.id, "cc-sub", "runOn(across=true) must not jump to agy Vertex AI whose live check omits claude-opus-5-5");
  assert.equal(hAcross.row.runtime, "claude");
  assert.equal(hAcross.accounts.spend(hAcross.row.key, "cc-sub"), null, "spend() must not takeAcross onto agy Vertex AI omitting model");
  assert.equal(hAcross.row.profile, "cc-sub");
  assert.equal(hAcross.accounts.refillsAt(hAcross.row.key), resetAt, "refillsAt must not treat model-omitting Vertex AI as runnable now");

  // 2) Same-runtime agy spend() and runOn() must also skip Vertex AI omitting claude-opus-5-5 and stay on agy-sub.
  const hSame = makeHarness([agySub, vertex], "agy-sub", "claude-opus-5-5");
  hSame.row.runtime = "agy";
  hSame.healthMap.set("agy-sub", {
    account: "acct-agy-sub",
    check: { state: "ok", checkedAt: hSame.clk.now() - 1000, models: ["claude-opus-5-5", "gemini-4-neon"] },
    quota: { state: "ok", windows: [{ usedPercent: 100, resetsAt: resetAt, minutes: 300 }] },
  });
  hSame.healthMap.set("agy-vx", {
    account: "acct-vx",
    check: { state: "ok", checkedAt: hSame.clk.now() - 1000, models: ["gemini-4-neon", "gemini-4-hydrogen"] },
    quota: null,
  });
  assert.equal(hSame.accounts.runOn(hSame.row.key, false, false, true).id, "agy-sub", "runOn must not move spent agy-sub onto Vertex AI omitting model");
  assert.equal(hSame.accounts.spend(hSame.row.key, "agy-sub"), null, "spend must not move spent agy-sub onto Vertex AI omitting model");

  // 3) When another healthy agy profile's live check DOES include claude-opus-5-5, takeAcross still picks it.
  const agyHealthy = {
    ...makeProfile("agy-ok", "Agy Healthy", ["claude-opus-5-5", "gemini-4-neon"]),
    runtime: "agy" as const,
    runtimes: ["agy" as const],
    access: { kind: "subscription" as const },
  };
  const hValid = makeHarness([cc, vertex, agyHealthy], "cc-sub", "claude-opus-5-5");
  hValid.row.runtime = "claude";
  hValid.healthMap.set("cc-sub", {
    account: "acct-cc",
    check: { state: "ok", checkedAt: hValid.clk.now() - 1000, models: ["claude-opus-5-5"] },
    quota: { state: "ok", windows: [{ usedPercent: 100, resetsAt: resetAt, minutes: 300 }] },
  });
  hValid.healthMap.set("agy-vx", {
    account: "acct-vx",
    check: { state: "ok", checkedAt: hValid.clk.now() - 1000, models: ["gemini-4-neon"] },
    quota: null,
  });
  hValid.healthMap.set("agy-ok", {
    account: "acct-agy-ok",
    check: { state: "ok", checkedAt: hValid.clk.now() - 1000, models: ["claude-opus-5-5", "gemini-4-neon"] },
    quota: { state: "ok", windows: [{ usedPercent: 10 }] },
  });
  const pickedValid = hValid.accounts.runOn(hValid.row.key, false, false, true);
  assert.equal(pickedValid.id, "agy-ok", "takeAcross skips Vertex AI and selects healthy agy profile that offers claude-opus-5-5");
});
