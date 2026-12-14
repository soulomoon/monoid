// Pool-borrowed subscription local run settings: viewer-specific ProfileShare capability & bounds,
// narrow PUT /profiles/:id entry, hubConfig overlay, and overview round cache isolation.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { overview, type OverviewRound } from "../src/api/overview.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { hubConfig, modelDisabled, runs } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";

const SHARE_ID = "sh-00112233445566778899";

const mkViewer = (email: string, role: string, workspace = "ws-home", home = true) => ({
  sub: `sub-${email}`,
  email,
  name: "",
  role,
  workspace,
  device: "dev-1",
  home,
});

const homeOwner = mkViewer("owner@example.com", "owner", "ws-home", true);
const homeAdmin = mkViewer("admin@example.com", "admin", "ws-home", true);
const homeMember = mkViewer("member@example.com", "member", "ws-home", true);
const joinedAdmin = mkViewer("jadmin@example.com", "admin", "ws-joined", false);

const poolRefusal = (status: number, reason: string, message: string, args?: { max: number }) => ({
  status,
  message,
  errorCode: { key: `station.refused.profile.pool${reason}`, ...(args && { args }) },
});

function makeAccountsRig(t: TestContext, rawConfig: any, opts: {
  workspaces?: string[];
  checks?: Record<string, string[]>;
  sharedView?: (p: any, ws: string | null) => any;
} = {}) {
  const data = mkdtempSync(join(tmpdir(), "stillfail-pool-local-"));
  writeFileSync(join(data, "config.json"), JSON.stringify(rawConfig));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const store = Store.open(":memory:", null);
  for (const [id, models] of Object.entries(opts.checks ?? {})) {
    store.setProfileCheck(id, { state: "ok", detail: "ok", models, checkedAt: 1000 });
  }
  const defaultShareView = (p: any) => {
    if (!p?.share?.id) return null;
    if (p.share.borrowed === true) {
      return {
        id: p.share.id,
        role: "user",
        host: p.share.host ?? "pool-st",
        allow: null,
        reachable: true,
        pausable: true,
        ...(p.share.origin === "pool" ? { origin: "pool" } : {}),
        ...(p.share.hostWorkspace ? { hostWorkspace: p.share.hostWorkspace } : {}),
      };
    }
    return { id: p.share.id, role: "host", host: "self", allow: null, reachable: null, users: [] };
  };
  const accounts = new Accounts({
    data,
    store,
    config,
    machine: null,
    checkOnStart: false,
    quota: null,
    workspaces: () => opts.workspaces ?? ["ws-home", "ws-joined"],
    shared: {
      status: async () => ({ check: null, quota: null }),
      view: opts.sharedView ?? defaultShareView,
    },
  });
  t.after(async () => {
    await accounts.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  });
  return { data, config, store, accounts };
}

function poolProfileRaw(overrides: Record<string, unknown> = {}) {
  return {
    id: "pool-sh-1",
    name: "Pool Claude",
    runtime: "claude",
    access: { kind: "subscription" },
    home: "homes/pool-sh-1",
    env: {},
    models: ["claude-opus-4", "claude-sonnet-4", "claude-haiku-4"],
    disabledModels: ["claude-haiku-4"],
    backgroundOnMessage: true,
    claudeArtifacts: true,
    contextDefault: 400_000,
    maxConcurrentSessions: 5,
    share: {
      id: SHARE_ID,
      borrowed: true,
      host: "pool-station-1",
      origin: "pool",
      hostWorkspace: "pool-ws",
      workspaces: ["ws-home"],
    },
    ...overrides,
  };
}

describe("pool local run settings: profilesView & overview cache", () => {
  test("exposes poolSettings and upper bounds only to eligible home managers and isolates overview round cache", async (t) => {
    const raw = {
      profiles: [
        poolProfileRaw({
          id: "pool-open",
          claudeArtifacts: false,
          contextDefault: 400_000,
          maxConcurrentSessions: 4,
        }),
        poolProfileRaw({
          id: "pool-upgrade",
          share: {
            id: "sh-11111111111111111111",
            borrowed: true,
            host: "pool-station-1",
            origin: "pool",
            hostWorkspace: "pool-ws",
            workspaces: ["ws-home"],
            policyUpgrade: true,
          },
          enabled: false,
        }),
        poolProfileRaw({
          id: "normal-borrowed",
          share: {
            id: "sh-22222222222222222222",
            borrowed: true,
            host: "peer-1",
            workspaces: ["ws-home"],
          },
        }),
        poolProfileRaw({
          id: "pool-joined-only",
          share: {
            id: "sh-33333333333333333333",
            borrowed: true,
            host: "pool-station-1",
            origin: "pool",
            hostWorkspace: "pool-ws",
            workspaces: ["ws-joined"],
          },
        }),
      ],
      connects: [],
    };
    const { accounts, config, store } = makeAccountsRig(t, raw, {
      checks: {
        "pool-open": ["claude-opus-4", "claude-sonnet-4", "claude-haiku-4"],
      },
    });
    const adminViews = accounts.profilesView(homeAdmin);
    const openAdmin = adminViews.find((p) => p.id === "pool-open")!;
    assert.equal(openAdmin.share.origin, "pool");
    assert.equal(openAdmin.share.poolSettings, true);
    assert.equal(openAdmin.claudeArtifacts, false);
    assert.equal(openAdmin.share.poolContextMax, 400_000);
    assert.equal(openAdmin.share.poolSessionMax, 4);
    // Upstream-disabled model must not leak in named or disabledModels.
    assert.deepEqual(openAdmin.models, ["claude-opus-4", "claude-sonnet-4"]);
    assert.deepEqual(openAdmin.named, ["claude-opus-4", "claude-sonnet-4"]);
    assert.equal(openAdmin.disabledModels, undefined);

    const upgradeAdmin = adminViews.find((p) => p.id === "pool-upgrade")!;
    assert.equal(upgradeAdmin.share.poolSettings, undefined);

    const normAdmin = adminViews.find((p) => p.id === "normal-borrowed")!;
    assert.equal(normAdmin.share.poolSettings, undefined);

    // Member in home workspace sees the profile but NOT poolSettings or bounds.
    const memberViews = accounts.profilesView(homeMember);
    const openMember = memberViews.find((p) => p.id === "pool-open")!;
    assert.equal(openMember.share.origin, "pool");
    assert.equal(openMember.share.poolSettings, undefined);
    assert.equal(openMember.claudeArtifacts, false);
    assert.equal(openMember.share.poolContextMax, undefined);
    assert.equal(openMember.share.poolSessionMax, undefined);

    // Joined-workspace admin does not manage home station -> no poolSettings.
    const joinedViews = accounts.profilesView(joinedAdmin);
    const joinedPool = joinedViews.find((p) => p.id === "pool-joined-only")!;
    assert.equal(joinedPool.share.origin, "pool");
    assert.equal(joinedPool.share.poolSettings, undefined);

    // Overview round cache: same OverviewRound shared between admin and member must not leak poolSettings.
    const deps: any = {
      config: () => config.raw(),
      store,
      cloud: { state: null },
      hub: {
        config: () => hubConfig(config.raw(), ""),
        processes: () => new Map(),
      },
      accounts,
    };
    const round1: OverviewRound = new Map();
    const ovAdmin: any = await overview(deps, homeAdmin, "en", round1);
    const ovMember: any = await overview(deps, homeMember, "en", round1);
    assert.equal(ovAdmin.profiles.find((p: any) => p.id === "pool-open").share.poolSettings, true);
    assert.equal(ovMember.profiles.find((p: any) => p.id === "pool-open").share.poolSettings, undefined);

    // Reverse order: member first, admin second in same round.
    const round2: OverviewRound = new Map();
    const ovMember2: any = await overview(deps, homeMember, "en", round2);
    const ovAdmin2: any = await overview(deps, homeAdmin, "en", round2);
    assert.equal(ovMember2.profiles.find((p: any) => p.id === "pool-open").share.poolSettings, undefined);
    assert.equal(ovAdmin2.profiles.find((p: any) => p.id === "pool-open").share.poolSettings, true);
  });
});

describe("pool local run settings: PUT validation & effective hubConfig", () => {
  test("pool Claude disables Artifacts for every upstream setting", () => {
    const base = poolProfileRaw();
    for (const upstream of [true, undefined, false]) {
      const profile = { ...base, claudeArtifacts: upstream };
      const { origin, ...ordinaryShare } = profile.share;
      const profiles = hubConfig({ profiles: [
        profile,
        { ...profile, id: "ordinary-shared", share: ordinaryShare },
        { ...profile, id: "owned", share: { ...profile.share, borrowed: false } },
        { ...profile, id: "pool-upgrade", share: { ...profile.share, policyUpgrade: true } },
      ] }, "").profiles;
      assert.deepEqual(profiles.map((p) => p.claudeArtifacts), [false, upstream !== false, upstream !== false, false]);
      assert.equal(profile.claudeArtifacts, upstream);
    }
  });

  test("blocklist pool account validates all four settings and refuses Artifacts edits", async (t) => {
    const raw = {
      profiles: [
        poolProfileRaw(),
        poolProfileRaw({
          id: "pool-codex",
          name: "Pool Codex",
          runtime: "codex",
          models: ["gpt-5"],
          disabledModels: undefined,
          claudeArtifacts: undefined,
          backgroundOnMessage: undefined,
          contextDefault: 300_000,
          maxConcurrentSessions: 3,
          share: { id: "sh-44444444444444444444", borrowed: true, host: "pool-station-1", origin: "pool", hostWorkspace: "pool-ws", workspaces: ["ws-home"] },
        }),
        poolProfileRaw({
          id: "pool-cursor",
          name: "Pool Cursor",
          runtime: "cursor",
          models: ["cursor-fast"],
          disabledModels: undefined,
          claudeArtifacts: undefined,
          backgroundOnMessage: undefined,
          contextDefault: undefined,
          maxConcurrentSessions: 2,
          share: { id: "sh-55555555555555555555", borrowed: true, host: "pool-station-1", origin: "pool", hostWorkspace: "pool-ws", workspaces: ["ws-home"] },
        }),
        poolProfileRaw({
          id: "normal-borrowed",
          share: { id: "sh-66666666666666666666", borrowed: true, host: "peer-1", workspaces: ["ws-home"] },
        }),
      ],
      connects: [],
    };
    const { accounts, config } = makeAccountsRig(t, raw, {
      checks: {
        "pool-sh-1": ["claude-opus-4", "claude-sonnet-4", "claude-haiku-4"],
        "pool-codex": ["gpt-5"],
        "pool-cursor": ["cursor-fast"],
      },
    });
    // Non-manager and joined admin refused with 403.
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { maxConcurrentSessions: 2 }, homeMember, "zh"),
      poolRefusal(403, "HomeManagersOnly", "只有此 station 主工作区的所有者和管理员可以修改这些设置，请联系他们。"));
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { maxConcurrentSessions: 2 }, joinedAdmin, "zh"),
      poolRefusal(403, "HomeManagersOnly", "只有此 station 主工作区的所有者和管理员可以修改这些设置，请联系他们。"));

    // Normal borrowed profile still refused with 409.
    await assert.rejects(() => accounts.putProfile("normal-borrowed", { maxConcurrentSessions: 2 }, homeOwner, "en"), { status: 409 });

    // Disallowed / mixed fields refused with 400.
    const invalid = poolRefusal(400, "SettingsInvalid", "此号池账号仅支持保存模型、后台运行、默认上下文和并发上限，请刷新页面、检查输入后重试。");
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { name: "Renamed" }, homeOwner, "zh"), invalid);
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { disableModels: "claude-opus-4" }, homeOwner, "zh"), invalid);
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { expectedPolicy: "unknown" }, homeOwner, "zh"), invalid);
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { backgroundOnMessage: "false" }, homeOwner, "zh"), invalid);
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { modelPolicy: "allowlist" }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { addModel: "custom-1" }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { enabled: false, maxConcurrentSessions: 2 }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-sh-1", {}, homeOwner, "en"), { status: 400 });

    // Bounds, runtime-specific checks, and the fixed Artifacts setting.
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { contextDefault: 500_000 }, homeOwner, "zh"),
      poolRefusal(400, "ContextLimit", "号池的默认上下文上限为 400000 个 token，请调低设置值或恢复跟随号池。", { max: 400_000 }));
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { contextDefault: 50_000 }, homeOwner, "zh"), invalid);
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { maxConcurrentSessions: 6 }, homeOwner, "zh"),
      poolRefusal(400, "ConcurrencyLimit", "号池最多允许 5 个并发会话，请调低设置值或恢复跟随号池。", { max: 5 }));
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { maxConcurrentSessions: 0 }, homeOwner, "zh"), invalid);
    await assert.rejects(() => accounts.putProfile("pool-codex", { claudeArtifacts: false }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-codex", { backgroundOnMessage: false }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-cursor", { contextDefault: 200_000 }, homeOwner, "en"), { status: 400 });
    for (const claudeArtifacts of [true, false, null, undefined]) {
      await assert.rejects(() => accounts.putProfile("pool-sh-1", { claudeArtifacts, maxConcurrentSessions: 2 }, homeOwner, "zh"),
        poolRefusal(400, "ArtifactsUnavailable", "号池账号不支持 Claude Code Artifacts，请使用自己的 Claude 账号启用此功能。"));
    }
    assert.equal(config.raw().profiles[0].share.poolLocal, undefined, "a mixed edit is refused in full");

    // Model validation: expectedPolicy mismatch -> 409, upstream-disabled or unlisted/arbitrary suffix -> 400.
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { expectedPolicy: "allowlist", disableModels: ["claude-sonnet-4"] }, homeOwner, "zh"),
      poolRefusal(409, "SettingsChanged", "号池副本或其设置已变化，请刷新账号详情后重试。"));
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { enableModels: ["claude-haiku-4"] }, homeOwner, "zh"),
      poolRefusal(400, "ModelUnavailable", "此模型在号池账号上不可用，请刷新账号详情并从可用模型中重新选择。"));
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { disableModels: ["claude-haiku-4"] }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { disableModels: ["nonexistent-model"] }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { disableModels: ["claude-opus-4[999m]"] }, homeOwner, "en"), { status: 400 });
    await assert.rejects(() => accounts.putProfile("pool-sh-1", { enableModels: ["claude-opus-4"], disableModels: ["claude-opus-4"] }, homeOwner, "en"), { status: 400 });

    // Apply all four local settings.
    await accounts.putProfile("pool-sh-1", {
      expectedPolicy: "blocklist",
      disableModels: ["claude-sonnet-4"],
      backgroundOnMessage: false,
      contextDefault: 200_000,
      maxConcurrentSessions: 2,
    }, homeOwner, "en");

    // Upstream fields in config.json remain untouched; preferences live only in raw.share.poolLocal.
    const savedRaw = config.raw().profiles.find((p: any) => p.id === "pool-sh-1");
    assert.deepEqual(savedRaw.disabledModels, ["claude-haiku-4"]);
    assert.equal(savedRaw.backgroundOnMessage, true);
    assert.equal(savedRaw.claudeArtifacts, true);
    assert.equal(savedRaw.contextDefault, 400_000);
    assert.equal(savedRaw.maxConcurrentSessions, 5);
    assert.deepEqual(savedRaw.share.poolLocal, {
      disabledModels: ["claude-sonnet-4"],
      backgroundOnMessage: false,
      contextDefault: 200_000,
      maxConcurrentSessions: 2,
    });

    // Effective hubConfig overlays local restrictions onto upstream.
    const effective = accounts.profiles().find((p) => p.id === "pool-sh-1")!;
    assert.deepEqual(effective.models, ["claude-opus-4"]);
    assert.equal(modelDisabled(effective, "claude-haiku-4"), true);
    assert.equal(modelDisabled(effective, "claude-sonnet-4"), true);
    assert.equal(modelDisabled(effective, "claude-sonnet-4[1m]"), true);
    assert.equal(modelDisabled(effective, "claude-opus-4"), false);
    assert.equal(effective.backgroundOnMessage, false);
    assert.equal(effective.claudeArtifacts, false);
    assert.equal(effective.contextDefault, 200_000);
    assert.equal(effective.maxConcurrentSessions, 2);

    // profilesView shows ONLY locally disabled models, never upstream-disabled claude-haiku-4.
    const view = accounts.profilesView(homeOwner).find((p) => p.id === "pool-sh-1")!;
    assert.deepEqual(view.models, ["claude-opus-4"]);
    assert.deepEqual(view.disabledModels, ["claude-sonnet-4"]);
    assert.deepEqual(view.named, ["claude-opus-4", "claude-sonnet-4"]);
    assert.equal(view.backgroundOnMessage, false);
    assert.equal(view.claudeArtifacts, false);
    assert.equal(view.contextDefault, 200_000);
    assert.equal(view.maxConcurrentSessions, 2);

    // Existing pause/unpause path still works.
    await accounts.putProfile("pool-sh-1", { enabled: false }, homeOwner, "en");
    assert.equal(accounts.profiles().find((p) => p.id === "pool-sh-1")!.enabled, false);
    await accounts.putProfile("pool-sh-1", { enabled: true }, homeOwner, "en");
    assert.equal(accounts.profiles().find((p) => p.id === "pool-sh-1")!.enabled, true);

    // Submitting boolean matching upstream cancels local override; null restores pool values.
    await accounts.putProfile("pool-sh-1", {
      expectedPolicy: "blocklist",
      enableModels: ["claude-sonnet-4"],
      backgroundOnMessage: true,
      contextDefault: null,
      maxConcurrentSessions: null,
    }, homeOwner, "en");
    const restoredRaw = config.raw().profiles.find((p: any) => p.id === "pool-sh-1");
    assert.equal(restoredRaw.share.poolLocal, undefined);
    const restored = accounts.profiles().find((p) => p.id === "pool-sh-1")!;
    assert.deepEqual(restored.models, ["claude-opus-4", "claude-sonnet-4"]);
    assert.equal(restored.backgroundOnMessage, true);
    assert.equal(restored.claudeArtifacts, false);
    assert.equal(restored.contextDefault, 400_000);
    assert.equal(restored.maxConcurrentSessions, 5);
  });

  test("allowlist pool account: intersection, base-derived [1m] variant disable, and upstream tightening", async (t) => {
    const raw = {
      profiles: [
        poolProfileRaw({
          id: "pool-al",
          modelPolicy: "allowlist",
          allowedModels: ["claude-opus-4", "claude-sonnet-4"],
          models: ["claude-opus-4", "claude-opus-4[1m]", "claude-sonnet-4", "claude-haiku-4"],
          disabledModels: undefined,
          claudeArtifacts: false,
          contextDefault: 400_000,
          maxConcurrentSessions: 4,
        }),
      ],
      connects: [],
    };
    const { accounts, config } = makeAccountsRig(t, raw, {
      checks: {
        "pool-al": ["claude-opus-4", "claude-opus-4[1m]", "claude-sonnet-4", "claude-haiku-4"],
      },
    });
    // Cannot enable model outside upstream allowlist.
    await assert.rejects(() => accounts.putProfile("pool-al", { expectedPolicy: "allowlist", enableModels: ["claude-haiku-4"] }, homeOwner, "en"), { status: 400 });

    // Base claude-opus-4 is allowed by upstream; locally disabling ONLY the derived claude-opus-4[1m] variant must actually block it.
    await accounts.putProfile("pool-al", {
      expectedPolicy: "allowlist",
      disableModels: ["claude-opus-4[1m]", "claude-sonnet-4"],
      contextDefault: 300_000,
      maxConcurrentSessions: 3,
    }, homeOwner, "en");

    const eff = accounts.profiles().find((p) => p.id === "pool-al")!;
    assert.deepEqual(eff.models, ["claude-opus-4"]);
    assert.deepEqual(eff.allowedModels, ["claude-opus-4"]);
    assert.deepEqual(eff.upstreamAllowedModels, ["claude-opus-4", "claude-sonnet-4"]);
    assert.equal(runs(eff, "claude-opus-4"), true);
    assert.equal(modelDisabled(eff, "claude-opus-4"), false);
    assert.equal(runs(eff, "claude-opus-4[1m]"), false);
    assert.equal(modelDisabled(eff, "claude-opus-4[1m]"), true);
    assert.equal(runs(eff, "claude-sonnet-4"), false);
    assert.equal(runs(eff, "claude-haiku-4"), false);

    // profilesView must only show locally disabled models, never upstream-excluded claude-haiku-4.
    const view = accounts.profilesView(homeOwner).find((p) => p.id === "pool-al")!;
    assert.deepEqual(view.models, ["claude-opus-4"]);
    assert.deepEqual(view.disabledModels, ["claude-opus-4[1m]", "claude-sonnet-4"]);
    assert.deepEqual(view.named, ["claude-opus-4", "claude-opus-4[1m]", "claude-sonnet-4"]);

    // Re-enabling claude-opus-4[1m] restores it cleanly.
    await accounts.putProfile("pool-al", {
      expectedPolicy: "allowlist",
      enableModels: ["claude-opus-4[1m]"],
    }, homeOwner, "en");
    const restoredVariant = accounts.profiles().find((p) => p.id === "pool-al")!;
    assert.equal(runs(restoredVariant, "claude-opus-4[1m]"), true);
    assert.equal(modelDisabled(restoredVariant, "claude-opus-4[1m]"), false);

    // Upstream tightens: contextDefault -> 200_000, maxConcurrentSessions -> 2, allowedModels -> ["claude-opus-4"].
    await config.updateDurable((r) => {
      const p = r.profiles.find((x: any) => x.id === "pool-al");
      p.contextDefault = 200_000;
      p.maxConcurrentSessions = 2;
      p.allowedModels = ["claude-opus-4"];
    });
    await assert.rejects(() => accounts.putProfile("pool-al", { contextDefault: 300_000 }, homeOwner, "zh"),
      poolRefusal(400, "ContextLimit", "号池的默认上下文上限为 200000 个 token，请调低设置值或恢复跟随号池。", { max: 200_000 }));
    await assert.rejects(() => accounts.putProfile("pool-al", { maxConcurrentSessions: 3 }, homeOwner, "zh"),
      poolRefusal(400, "ConcurrencyLimit", "号池最多允许 2 个并发会话，请调低设置值或恢复跟随号池。", { max: 2 }));
    const tightened = accounts.profiles().find((p) => p.id === "pool-al")!;
    assert.equal(tightened.contextDefault, 200_000);
    assert.equal(tightened.maxConcurrentSessions, 2);
    assert.equal(tightened.claudeArtifacts, false);
    assert.deepEqual(tightened.models, ["claude-opus-4", "claude-opus-4[1m]"]);
    const tightenedView = accounts.profilesView(homeOwner).find((p) => p.id === "pool-al")!;
    assert.equal(tightenedView.disabledModels, undefined);
    assert.deepEqual(tightenedView.named, ["claude-opus-4", "claude-opus-4[1m]"]);
  });

  test("a queued edit is refused when the pool copy changes runtime or known email", async (t) => {
    const base = poolProfileRaw();
    const { accounts, config } = makeAccountsRig(t, { profiles: [
      { ...base, id: "runtime-changes" },
      { ...base, id: "email-changes", share: { ...base.share, email: "first@example.com" } },
    ] });
    const replaced = config.updateDurable((raw) => {
      raw.profiles[0].runtime = "codex";
      raw.profiles[1].share.email = "second@example.com";
    });
    const edits = ["runtime-changes", "email-changes"].map((id) => assert.rejects(
      accounts.putProfile(id, { maxConcurrentSessions: 2 }, homeOwner, "zh"),
      poolRefusal(409, "SettingsChanged", "号池副本或其设置已变化，请刷新账号详情后重试。"),
    ));
    await Promise.all([replaced, ...edits]);
    assert.ok(config.raw().profiles.every((p: any) => p.share.poolLocal === undefined));
  });
});
