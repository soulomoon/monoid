import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGY_LENT_EXPIRE_MARGIN_MS,
  AGY_LENT_MIN_RUN_MS,
  AGY_LENT_RENEW_MS,
  AgyDriver,
  AgySession,
} from "../src/agents/agy.ts";
import {
  RUNTIME_KINDS,
  credentialLeaseExpired,
  credentialLeaseLentExpired,
  credentialLeaseNeedsEviction,
  driverCapabilities,
  externalCredentialLease,
  hotReloadableCredentialLease,
  isCredentialLeaseHotReloadable,
  processBoundCredentialLease,
  type AgentDriver,
  type AgentSession,
  type OpenOptions,
  type RuntimeKind,
} from "../src/agents/runtime.ts";

describe("CredentialLease contract", () => {
  test("derives hot-reloadability solely from kind across hot_reloadable, process_bound, and external leases", () => {
    const hot = hotReloadableCredentialLease("p-codex", 1_000_000, 100_000);
    assert.equal(hot.profileId, "p-codex");
    assert.equal(hot.kind, "hot_reloadable");
    assert.equal(isCredentialLeaseHotReloadable(hot), true);
    assert.equal(hot.expiresAtMs, 1_000_000);
    assert.equal(hot.openedAtMs, 100_000);

    const bound = processBoundCredentialLease("p-agy", 1_000_000, 100_000);
    assert.equal(bound.profileId, "p-agy");
    assert.equal(bound.kind, "process_bound");
    assert.equal(isCredentialLeaseHotReloadable(bound), false);
    assert.equal(bound.expiresAtMs, 1_000_000);
    assert.equal(bound.openedAtMs, 100_000);

    const ext = externalCredentialLease("p-own");
    assert.equal(ext.profileId, "p-own");
    assert.equal(ext.kind, "external");
    assert.equal(isCredentialLeaseHotReloadable(ext), true);
    assert.equal(ext.expiresAtMs, null);
    assert.equal(isCredentialLeaseHotReloadable(null), true);
    assert.equal(isCredentialLeaseHotReloadable(undefined), true);
  });

  test("process_bound triggers eviction before renew margin, while hot_reloadable and external never evict", () => {
    const now = 10_000_000;
    const soon = now + AGY_LENT_RENEW_MS - 1;
    const plenty = now + AGY_LENT_RENEW_MS;

    const agySoon = processBoundCredentialLease("p-agy-borrowed", soon, now - 60_000);
    const agyPlenty = processBoundCredentialLease("p-agy-borrowed", plenty, now - 60_000);
    const agyCrashUnknown = processBoundCredentialLease("p-agy-borrowed", 0, null);
    assert.equal(credentialLeaseNeedsEviction(agySoon, now, AGY_LENT_RENEW_MS), true);
    assert.equal(credentialLeaseNeedsEviction(agyPlenty, now, AGY_LENT_RENEW_MS), false);
    assert.equal(credentialLeaseNeedsEviction(agyCrashUnknown, now, AGY_LENT_RENEW_MS), true);

    // Hot-reloadable (Codex auth.json / Copilot local door) and external credentials never require process eviction.
    const codexSoon = hotReloadableCredentialLease("p-codex-borrowed", soon, now - 60_000);
    const ext = externalCredentialLease("p-own");
    assert.equal(credentialLeaseNeedsEviction(codexSoon, now, AGY_LENT_RENEW_MS), false);
    assert.equal(credentialLeaseNeedsEviction(ext, now, AGY_LENT_RENEW_MS), false);
    assert.equal(credentialLeaseNeedsEviction(null, now, AGY_LENT_RENEW_MS), false);
  });

  test("borrowed agy expiry and anti-loop lentExpired checks", () => {
    const now = 20_000_000;
    const atMargin = processBoundCredentialLease("p-agy", now + AGY_LENT_EXPIRE_MARGIN_MS, now - AGY_LENT_MIN_RUN_MS);
    const outsideMargin = processBoundCredentialLease("p-agy", now + AGY_LENT_EXPIRE_MARGIN_MS + 1, now - AGY_LENT_MIN_RUN_MS);
    const freshProcess = processBoundCredentialLease("p-agy", now + AGY_LENT_EXPIRE_MARGIN_MS, now - AGY_LENT_MIN_RUN_MS + 1);
    const unknownAfterCrash = processBoundCredentialLease("p-agy", 0, null);
    const hotExpired = hotReloadableCredentialLease("p-codex", now - 1000, now - AGY_LENT_MIN_RUN_MS);

    assert.equal(credentialLeaseExpired(atMargin, now, AGY_LENT_EXPIRE_MARGIN_MS), true);
    assert.equal(credentialLeaseExpired(outsideMargin, now, AGY_LENT_EXPIRE_MARGIN_MS), false);
    assert.equal(credentialLeaseExpired(unknownAfterCrash, now, AGY_LENT_EXPIRE_MARGIN_MS), true);
    assert.equal(credentialLeaseExpired(externalCredentialLease("p-own"), now, AGY_LENT_EXPIRE_MARGIN_MS), false);

    assert.equal(credentialLeaseLentExpired(atMargin, now, AGY_LENT_EXPIRE_MARGIN_MS, AGY_LENT_MIN_RUN_MS), true);
    assert.equal(credentialLeaseLentExpired(outsideMargin, now, AGY_LENT_EXPIRE_MARGIN_MS, AGY_LENT_MIN_RUN_MS), false);
    assert.equal(credentialLeaseLentExpired(freshProcess, now, AGY_LENT_EXPIRE_MARGIN_MS, AGY_LENT_MIN_RUN_MS), false);
    assert.equal(credentialLeaseLentExpired(unknownAfterCrash, now, AGY_LENT_EXPIRE_MARGIN_MS, AGY_LENT_MIN_RUN_MS), false);
    assert.equal(credentialLeaseLentExpired(hotExpired, now, AGY_LENT_EXPIRE_MARGIN_MS, AGY_LENT_MIN_RUN_MS), false);
  });

  test("AgySession exposes process_bound vs external CredentialLease matching outlived/signInExpired/lentExpired", () => {
    const driver = new AgyDriver({ data: "/tmp/stillfail-test-cred-lease" });
    const opts: OpenOptions = {
      key: "chat:c-lease",
      profile: { id: "p-agy-1", runtime: "agy", home: "/tmp/stillfail-test-cred-lease/home" },
      cwd: "/tmp/stillfail-test-cred-lease/ws",
      instructions: "",
      mcpToken: "tok",
      mcpUrl: "http://127.0.0.1:1/mcp",
      route: "r-1",
    };
    const session = new AgySession(driver, () => {}, opts, null);

    // Default (own subscription / API key): external lease, never outlived or expired.
    const ownLease = session.credentialLease();
    assert.deepEqual(ownLease, {
      profileId: "p-agy-1",
      kind: "external",
      expiresAtMs: null,
    });
    assert.equal(isCredentialLeaseHotReloadable(ownLease), true);
    assert.equal(session.outlived(), false);
    assert.equal(session.signInExpired(), false);
    assert.equal(session.lentExpired(), false);

    // Borrowed agy nearing expiry: process_bound, not hot-reloadable, outlived === true.
    session.signInUntil = Date.now() + AGY_LENT_RENEW_MS - 60_000;
    session.signInOpenedAt = Date.now() - AGY_LENT_MIN_RUN_MS - 10_000;
    const borrowedLease = session.credentialLease();
    assert.equal(borrowedLease.profileId, "p-agy-1");
    assert.equal(borrowedLease.kind, "process_bound");
    assert.equal(isCredentialLeaseHotReloadable(borrowedLease), false);
    assert.equal(borrowedLease.expiresAtMs, session.signInUntil);
    assert.equal(session.outlived(), true);
    assert.equal(session.signInExpired(), false);

    // Borrowed agy within expire margin after running >= AGY_LENT_MIN_RUN_MS: signInExpired + lentExpired both true.
    session.signInUntil = Date.now() + AGY_LENT_EXPIRE_MARGIN_MS - 1_000;
    assert.equal(session.outlived(), true);
    assert.equal(session.signInExpired(), true);
    assert.equal(session.lentExpired(), true);
  });
});

describe("DriverCapabilities contract", () => {
  test("structurally matches actual driver implementations across all runtimes", () => {
    const driverFiles: Record<RuntimeKind, string> = {
      claude: "claude.ts",
      codex: "codex.ts",
      dsh: "dsh.ts",
      grok: "grok.ts",
      cursor: "cursor.ts",
      devin: "devin.ts",
      hermes: "hermes.ts",
      agy: "agy.ts",
      pi: "pi.ts",
      copilot: "copilot.ts",
      kiro: "kiro.ts",
      fx: "fx.ts",
      acp: "generic-acp.ts",
      mar: "mar.ts",
      codebuddy: "codebuddy.ts",
    };

    for (const kind of RUNTIME_KINDS) {
      const src = readFileSync(fileURLToPath(new URL(`../src/agents/${driverFiles[kind]}`, import.meta.url)), "utf8");
      const caps = driverCapabilities(kind);

      const hasOutlived = /^\s*outlived\s*\(\s*\)/m.test(src);
      const hasSignInExpired = /^\s*signInExpired\s*\(\s*\)/m.test(src);
      const hasSetModel = /^\s*retune\s*\(/m.test(src);
      // ACP protocol `_meta` attached on session open/load: scoped strictly to `starting(...)`'s return object.
      const startingBlock = /^\s*protected\s+async\s+starting\s*\([\s\S]*?^\s{2}\}/m.exec(src)?.[0] ?? "";
      const hasOpenMeta = /return\s*\{[^\n]*(?:\bmeta\s*:|\bopening\s*:\s*agyOpening\b)/.test(startingBlock);
      const hasNoticeFailure = /^export\s+function\s+noticeFailure\s*\(/m.test(src);

      assert.equal(caps.outlived, hasOutlived, `${kind}: outlived capability drifted from ${driverFiles[kind]}`);
      assert.equal(caps.signInExpired, hasSignInExpired, `${kind}: signInExpired capability drifted from ${driverFiles[kind]}`);
      assert.equal(caps.setModel, hasSetModel, `${kind}: setModel capability drifted from ${driverFiles[kind]}`);
      assert.equal(caps.openMeta, hasOpenMeta, `${kind}: openMeta capability drifted from ${driverFiles[kind]}`);
      assert.equal(caps.noticeFailure, hasNoticeFailure, `${kind}: noticeFailure capability drifted from ${driverFiles[kind]}`);
    }

    // Spot-check key runtimes & AgyDriver.capabilities() wiring.
    const agyDriver = new AgyDriver({ data: "/tmp/stillfail-test-caps" });
    assert.deepEqual(agyDriver.capabilities(), {
      outlived: true,
      signInExpired: true,
      setModel: true,
      openMeta: true,
      noticeFailure: true,
    });
    assert.equal(driverCapabilities("grok").openMeta, true);
    assert.equal(driverCapabilities("pi").openMeta, false);
  });

  test("remains backward compatible with drivers/sessions omitting optional capability methods", () => {
    const minimalSession: AgentSession = {
      id: () => "s-1",
      busy: () => false,
      prompt: async () => {},
      steer: async () => false,
      backgroundTools: async () => {},
      abort: async () => {},
      dispose: async () => {},
      snapshot: () => ({}),
      detach: () => {},
    };
    assert.equal(minimalSession.outlived?.() ?? false, false);
    assert.equal(minimalSession.signInExpired?.() ?? false, false);
    assert.equal(minimalSession.credentialLease?.() ?? null, null);

    const minimalDriver: AgentDriver = {
      runtime: () => "pi",
      open: async () => minimalSession,
      adopt: async () => minimalSession,
      shutdown: async () => {},
      detach: () => {},
    };
    assert.equal(minimalDriver.capabilities?.() ?? undefined, undefined);
  });
});
