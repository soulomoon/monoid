// The workspace's profiles in one list (src/views/profiles.ts): a shared one once, from its host while that one is read;
// one on a station only with that station; a shared subscription whose host is away, unusable and first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conform } from "../src/conform.ts";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { apiCredits, profile as shownProfile, times } from "../src/present.ts";
import { choices, models, runtimes, runnableOn, servingIn } from "../src/views/models.ts";
import { stationProfileSummary, workspaceProfiles } from "../src/views/profiles.ts";
import { profilesOverview } from "../src/views/profiles-overview.ts";
import { topicKey } from "../src/protocol.ts";
import { largeModelCatalog, overviewOf } from "./real-size.ts";
import { setup, ui } from "./views-rig.ts";

holdLanguage();

const A = "a".repeat(64);
const B = "b".repeat(64);
const profile = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, access: { kind: "subscription" }, checkTone: "green", ...extra });
const station = (id: string, name: string, online: boolean, profiles: unknown[] | null) => ({ id, station: `w/${id}`, name, online, overview: profiles === null ? undefined : { sharing: true, profiles } });

test("a disabled key remains in the account list but is absent from model and account choices", () => {
  const off = shownProfile(profile("off", { access: { kind: "anthropic-api", key: "sk-1…2345" }, enabled: false, runtimes: ["claude"], models: ["opus", "sonnet"], check: { state: "ok", detail: "Works" } }));
  const on = shownProfile(profile("on", { runtimes: ["claude"], models: ["sonnet"], check: { state: "ok", detail: "Works" } }));
  const overview = { profiles: [off, on] };
  const row = workspaceProfiles([station(A, "office", true, [off])]).items[0];
  assert.deepEqual([row.state.text, row.look, row.where, row.usable], ["已停用", false, "", false]);
  assert.deepEqual(runtimes(overview), [{ runtime: "claude", models: ["sonnet"] }]);
  assert.deepEqual(models(overview, 0).map((m: any) => m.model), ["sonnet"]);
  assert.deepEqual(choices(overview, { runtime: "claude" }, 0).map((m: any) => m.model), ["sonnet"]);
  assert.deepEqual(runnableOn(overview, { runtime: "claude", model: "sonnet" }, 0).map((p: any) => p.id), ["on"]);
  assert.deepEqual(servingIn(overview, "w", false).profiles.map((p: any) => p.id), ["on"]);
  assert.equal(off.trouble, null);
  assert.equal(off.checkLine, "");
});

test("a station's profile count uses the profile list's needs-a-look rule", () => {
  const shown = (id: string, extra: Record<string, unknown>) => shownProfile(profile(id, { runtime: "claude", ...extra }));
  const profiles = [
    shown("ok", { check: { state: "ok" }, quota: { state: "ok", windows: [] } }),
    shown("new", {}),
    shown("quota", { check: { state: "ok" }, quota: { state: "unavailable", detail: "No quota returned" } }),
    shown("login", { check: { state: "login" } }),
  ];
  const current = station(A, "office", true, profiles);
  const byId = new Map([[A, current]]);
  const summary = stationProfileSummary(current.overview, current, byId);
  assert.deepEqual(summary.profileGroups, [{ group: "claude", title: "Claude 订阅", profiles: ["quota", "login", "ok", "new"], attention: 2 }]);
  assert.deepEqual(summary.profileStates.quota, { text: "额度查询失败", tone: "amber" });
  assert.deepEqual(summary.profileStates.login, { text: "需要登录", tone: "amber" });
  assert.deepEqual(stationProfileSummary(null, current, byId), { profileGroups: [], profileStates: {} });
  assert.equal(workspaceProfiles([current]).attention, 2);
});

test("a station's borrowed subscription needs a look when its host is away or unreachable", () => {
  const shared = { id: "sh-1", host: A, role: "user", reachable: true };
  const borrowed = profile("borrowed", { checkText: "", share: shared });
  const key = profile("key", { access: { kind: "env" }, share: { id: "sh-2", host: A, role: "user", reachable: true } });
  const host = station(A, "office", false, null);
  const current = station(B, "mini", true, [borrowed, key]);
  const byId = new Map([[A, host], [B, current]]);
  assert.deepEqual(stationProfileSummary(current.overview, current, byId), {
    profileGroups: [
      { group: "claude", title: "Claude 订阅", profiles: ["borrowed"], attention: 1 },
      { group: "key", title: "API Key", profiles: ["key"], attention: 0 },
    ],
    profileStates: { borrowed: { text: "office 离线", tone: "red" } },
  });
  host.online = true;
  shared.reachable = false;
  assert.deepEqual(stationProfileSummary(current.overview, current, byId).profileStates.borrowed, { text: "office 离线", tone: "red" });
  shared.reachable = true;
  assert.deepEqual(stationProfileSummary(current.overview, current, byId).profileGroups.map((g) => g.attention), [0, 0]);
  current.online = false;
  assert.deepEqual(stationProfileSummary(current.overview, current, byId).profileStates, {
    borrowed: { text: "mini 离线", tone: "red" }, key: { text: "mini 离线", tone: "red" },
  });
  assert.deepEqual(stationProfileSummary(current.overview, current, byId).profileGroups.map((g) => g.attention), [1, 1]);
});

test("a shared profile is listed once, from its host, with where it is signed in and who borrows it", () => {
  const share = { id: "sh-1", host: A, allow: [A, B] };
  const view = workspaceProfiles([
    station(A, "office", true, [profile("max", { share: { ...share, role: "host" } }), profile("local", { access: { kind: "env" } })]),
    station(B, "mini", true, [profile("sh-1", { share: { ...share, role: "user", reachable: true } })]),
  ]);
  assert.equal(view.items.length, 2);
  const shared = view.items.find((e: any) => e.shared);
  assert.equal(shared.key, "share:sh-1");
  assert.deepEqual(shared.members.map((m: any) => [m.stationName, m.role]), [["office", "host"], ["mini", "user"]]);
  assert.equal(shared.station, `w/${A}`, "its page is on its host");
  assert.equal(shared.profile.id, "max");
  assert.equal(shared.where, "office、mini 可用");
  assert.equal(shared.usable, true);
  assert.deepEqual(shared.stations.map((s: any) => [s.name, s.allowed]), [["office", true], ["mini", true]]);
  const local = view.items.find((e: any) => !e.shared);
  assert.equal(local.where, "office 可用");
  assert.equal(local.canShare, true);
});

test("a shared subscription stays one row when older copies have no account identity", () => {
  const C = "c".repeat(64);
  const share = { id: "sh-1", host: A, allow: [A, B, C] };
  const host = station(A, "host", true, [profile("max", { name: "same name", runtime: "claude", email: "a@x.test", share: { ...share, role: "host" } })]);
  const copy = (id: string) => profile(id, { name: "same name", runtime: "claude", share: { ...share, role: "user", reachable: true } });
  const b = station(B, "mini", true, [copy("b")]);
  const c = station(C, "laptop", true, [copy("c")]);
  for (const stations of [[b, c, host], [host, b, c]]) {
    const view = workspaceProfiles(stations);
    assert.equal(view.items.length, 1);
    assert.equal(view.items[0].profile.id, "max");
    assert.equal(view.items[0].members.length, 3);
    assert.deepEqual(new Set(view.items[0].places.map((p: any) => p.stationName)), new Set(["host", "mini", "laptop"]));
  }
  const offline = workspaceProfiles([station(A, "host", false, null), b, c]);
  assert.equal(offline.items.length, 1, "copies still group by share while their host is offline");
  assert.equal(offline.items[0].usable, false);
});

test("a shared account uses its host's identity when a copy has an old email", () => {
  const C = "c".repeat(64);
  const share = { id: "sh-1", host: A, allow: null };
  const view = workspaceProfiles([
    station(B, "mini", true, [profile("copy", { name: "same name", runtime: "claude", email: "old@x.test", share: { ...share, role: "user" } })]),
    station(A, "host", true, [profile("max", { runtime: "claude", email: "new@x.test", share: { ...share, role: "host" } })]),
    station(C, "other", true, [profile("other", { name: "same name", runtime: "claude", email: "old@x.test" })]),
  ]);
  assert.equal(view.items.length, 2);
  assert.deepEqual(view.items.find((e: any) => e.key === "sub:claude:new@x.test").members.map((m: any) => m.stationName), ["mini", "host"]);
  assert.deepEqual(view.items.find((e: any) => e.key === "sub:claude:old@x.test").members.map((m: any) => m.stationName), ["other"]);
});

test("a shared subscription whose host is away comes from a copy, unusable, first", () => {
  const share = { id: "sh-1", host: A, allow: null };
  const view = workspaceProfiles([
    station(A, "office", false, null),
    station(B, "mini", true, [profile("b-own", { access: { kind: "env" } }), profile("sh-1", { name: "Max", share: { ...share, role: "user", reachable: true } })]),
  ]);
  assert.equal(view.items[0].key, "share:sh-1");
  assert.equal(view.items[0].usable, false);
  assert.deepEqual([view.items[0].look, view.items[0].state], [true, { text: "office 离线", tone: "red" }]);
  assert.equal(view.attention, 1);
  assert.equal(view.items[0].editable, false);
  assert.deepEqual(view.items[0].places.map((p: any) => [p.stationName, p.usable, p.sourceName]), [["office", false, ""], ["mini", false, "office"]]);
  // Still listed as up by the cloud, but not answering the station borrowing it: away all the same.
  const late = workspaceProfiles([
    station(A, "office", true, null),
    station(B, "mini", true, [profile("sh-1", { share: { ...share, role: "user", reachable: false } })]),
  ]);
  assert.equal(late.items[0].usable, false);
  assert.equal(late.wait.reading, true, "office is up and not read yet");
});

test("a copy whose up host no longer has its share is listed nowhere; one on an away station names that station", () => {
  const C = "c".repeat(64);
  const share = { id: "sh-1", host: A, allow: null };
  const copy = profile("sh-1", { name: "Pro", email: "pro@example.com", share: { ...share, role: "user", reachable: true } });
  const hosted = profile("sh-1", { name: "Pro", email: "pro@example.com", share: { ...share, role: "host" } });
  // Its host up and still sharing it: one row, usable from the host's own copy.
  const view = workspaceProfiles([station(A, "tokyo", true, [hosted]), station(C, "prover", false, [copy])]);
  assert.deepEqual(view.items.map((i: any) => [i.usable, i.members.length]), [[true, 2]]);
  // Deleted on its up host: the copies' row is gone.
  const gone = workspaceProfiles([station(A, "tokyo", true, [profile("other", { access: { kind: "env" } })]), station(C, "prover", false, [copy])]);
  assert.deepEqual(gone.items.map((i: any) => i.key), [`w/${A}/other`]);
  // No longer shared but still signed in on its host: the host's login alone, the dead copy no member nor place of it.
  const kept = workspaceProfiles([station(A, "tokyo", true, [profile("own", { name: "Pro", email: "pro@example.com" })]), station(B, "mini", true, []), station(C, "prover", false, [copy])]);
  assert.equal(kept.items.length, 1);
  assert.deepEqual(kept.items[0].members.map((m: any) => m.stationName), ["tokyo"]);
  assert.deepEqual(kept.items[0].places.map((p: any) => p.stationName), ["tokyo"]);
  assert.equal(kept.items[0].where, "tokyo 可用");
  // Its host up but not read yet: the copy stays, unusable, the station away rather than the host; the row names that
  // station already, so its state does not again.
  const unread = workspaceProfiles([station(A, "tokyo", true, null), station(C, "prover", false, [copy])]);
  assert.deepEqual([unread.items[0].stationName, unread.items[0].state], ["prover", { text: "离线", tone: "red" }]);
  // A copy on an up station that cannot reach the host beside one away: the host is what is missing.
  const unreachable = profile("sh-1", { name: "Pro", email: "pro@example.com", share: { ...share, role: "user", reachable: false } });
  const both = workspaceProfiles([station(A, "tokyo", true, null), station(B, "mini", true, [unreachable]), station(C, "prover", false, [copy])]);
  assert.deepEqual(both.items[0].state, { text: "tokyo 离线", tone: "red" });
  // Its host away: the host is named, as before.
  const hostAway = workspaceProfiles([station(A, "tokyo", false, null), station(C, "prover", false, [copy])]);
  assert.deepEqual(hostAway.items[0].state, { text: "tokyo 离线", tone: "red" });
});

test("a row's state does not name again the station its row names, where that is the only one away or in trouble", () => {
  const C = "c".repeat(64);
  const sub = { email: "z@x.test", runtime: "claude" };
  // Signed in on one station, that station away: 离线 after its name, not its name again.
  const own = workspaceProfiles([station(A, "tokyo-mac-studio-0", false, [profile("max", sub)])]).items[0];
  assert.deepEqual([own.stationName, own.state, own.look], ["tokyo-mac-studio-0", { text: "离线", tone: "red" }, true]);
  // A copy on an up station that cannot reach its host away: the host named, not the row's station.
  const share = { id: "sh-1", host: A, allow: null };
  const lent = workspaceProfiles([station(A, "tokyo", false, null), station(B, "mini", true, [profile("sh-1", { ...sub, share: { ...share, role: "user", reachable: true } })])]).items[0];
  assert.deepEqual([lent.stationName, lent.state], ["mini", { text: "tokyo 离线", tone: "red" }]);
  // Its host up, copies on two stations away: both named, the row's own not being the only one.
  const copy = profile("sh-1", { ...sub, share: { ...share, role: "user", reachable: true } });
  const two = workspaceProfiles([station(A, "tokyo", true, null), station(B, "mini", false, [copy]), station(C, "lab", false, [copy])]).items[0];
  assert.deepEqual([two.stationName, two.state], ["mini", { text: "mini、lab 离线", tone: "red" }]);
  // In trouble on another station than the row's: that one named; on the row's alone: the trouble's words; on both: both.
  const trouble = { checkText: "需要登录", checkTone: "red", trouble: { title: "需要登录" } };
  const there = workspaceProfiles([station(A, "tokyo", true, [profile("max", { ...sub, ...trouble })]), station(B, "mini", true, [profile("max", sub)])]).items[0];
  assert.deepEqual([there.stationName, there.state], ["mini", { text: "tokyo：需要登录", tone: "red" }]);
  const here = workspaceProfiles([station(A, "tokyo", true, [profile("max", { ...sub, ...trouble })]), station(B, "mini", false, [profile("max", sub)])]).items[0];
  assert.deepEqual([here.stationName, here.state], ["tokyo", { text: "需要登录", tone: "red" }]);
  const both = workspaceProfiles([station(A, "tokyo", true, [profile("max", { ...sub, ...trouble })]), station(B, "mini", true, [profile("max", { ...sub, ...trouble })])]).items[0];
  assert.deepEqual([both.stationName, both.state], ["tokyo", { text: "tokyo、mini：需要登录", tone: "red" }]);
});

test("what needs a look says so in its row, is counted and comes first in its kind: its allowance not read as much as a sign-in wanted", () => {
  const shown = (id: string, extra: Record<string, unknown>) => shownProfile(profile(id, { email: `${id}@x.test`, runtime: "claude", ...extra }));
  const view = workspaceProfiles([
    station(A, "office", true, [
      shown("a-fine", { check: { state: "ok" }, quota: { state: "ok", windows: [] } }),
      shown("b-new", {}),
      shown("c-quota", { check: { state: "ok" }, quota: { state: "unavailable", detail: "Kimi Code 没有返回额度信息" } }),
      shown("d-login", { check: { state: "login" } }),
    ]),
  ]);
  assert.deepEqual(view.items.map((e: any) => [e.profile.id, e.look, e.state]), [
    ["c-quota", true, { text: "额度查询失败", tone: "amber" }],
    ["d-login", true, { text: "需要登录", tone: "amber" }],
    ["a-fine", false, null],
    // (not checked yet: said, but nothing to look at)
    ["b-new", false, { text: "未检查", tone: "neutral" }],
  ]);
  assert.equal(view.attention, 2);
});

test("the same account signed in on two stations each is one row, each station a member", () => {
  const view = workspaceProfiles([
    station(A, "office", true, [profile("max", { email: "Z@x.test", runtime: "claude" })]),
    station(B, "mini", true, [profile("max-2", { email: "z@x.test", runtime: "claude", checkTone: "red" })]),
  ]);
  assert.equal(view.items.length, 1);
  const row = view.items[0];
  assert.equal(row.where, "office、mini 可用");
  assert.equal(row.title, "Z@x.test", "a subscription called by its account");
  assert.equal(row.profile.id, "max", "the row shows the first one that is up and has its login");
  assert.deepEqual(row.members.map((m: any) => [m.stationName, m.role, m.about]), [["office", "own", "在此 station 单独登录"], ["mini", "own", "在此 station 单独登录"]]);
  // Two different accounts stay two rows.
  const two = workspaceProfiles([
    station(A, "office", true, [profile("a", { email: "a@x.test", runtime: "claude" })]),
    station(B, "mini", true, [profile("b", { email: "b@x.test", runtime: "claude" })]),
  ]);
  assert.equal(two.items.length, 2);
});

test("the same OpenCode Go account signed in on two stations is one row, though each sign-in has its own token", () => {
  const go = (id: string, email: string, key: string) => profile(id, { name: email, email, runtime: "claude", access: { kind: "opencode-go", key, login: true } });
  const view = workspaceProfiles([
    station(A, "office", true, [go("opencode-go", "Z@x.test", "eyJhb…1111")]),
    station(B, "mini", true, [go("opencode-go", "z@x.test", "eyJhb…2222")]),
  ]);
  assert.equal(view.items.length, 1);
  const row = view.items[0];
  assert.equal(row.group, "opencode");
  assert.equal(row.title, "Z@x.test");
  assert.equal(row.where, "office、mini 可用");
  assert.deepEqual(row.members.map((m: any) => [m.stationName, m.about]), [["office", "在此 station 单独登录"], ["mini", "在此 station 单独登录"]]);
  // Two accounts, or the same key given by hand (not signed in), stay apart by what tells them apart.
  const two = workspaceProfiles([
    station(A, "office", true, [go("opencode-go", "a@x.test", "eyJhb…1111")]),
    station(B, "mini", true, [go("opencode-go", "b@x.test", "eyJhb…1111"), profile("go-key", { access: { kind: "opencode-go", key: "sk-1…2345" } })]),
  ]);
  assert.equal(two.items.length, 3);
});

test("an account is called by what it is signed in to, and said usable where any station has it: no one copy's share limit or name", () => {
  const C = "c".repeat(64);
  const share = { id: "sh-1", host: A, allow: [C] };
  const view = workspaceProfiles([
    station(A, "Office", true, [profile("codex-example", { email: "z@x.test", runtime: "codex", share: { ...share, role: "host", users: [C] } })]),
    station(B, "TestStation", true, [profile("codex", { email: "z@x.test", runtime: "codex" })]),
    station(C, "lab-node", true, [profile("sh-1", { email: "z@x.test", runtime: "codex", share: { ...share, role: "user", reachable: true } })]),
  ]);
  assert.equal(view.items.length, 1);
  assert.deepEqual([view.items[0].title, view.items[0].where], ["z@x.test", "Office、TestStation、lab-node 可用"]);
  assert.deepEqual(view.items[0].places.map((p: any) => p.stationName), ["Office", "TestStation", "lab-node"], "a separate login is available even outside the host's share limit");
  // A key: by its profile's name.
  const key = workspaceProfiles([station(A, "Office", true, [profile("备用 key", { access: { kind: "anthropic-api", key: "sk-1…2345" } })])]);
  assert.deepEqual([key.items[0].title, key.items[0].where], ["备用 key", "Office 可用"]);
});

test("each station appears once for an account it can use, even when it has its own login and a borrowed one", () => {
  const C = "c".repeat(64);
  const D = "d".repeat(64);
  const share = { id: "sh-1", host: A, allow: null };
  const sub = { email: "z@x.test", runtime: "codex" };
  const row = workspaceProfiles([
    station(A, "Office", true, [profile("codex-example", { ...sub, share: { ...share, role: "host", users: [B, C, D] } })]),
    station(B, "Laptop", true, [profile("sh-1", { ...sub, share: { ...share, role: "user" } })]),
    station(C, "TestStation", true, [profile("local", sub), profile("sh-1", { ...sub, share: { ...share, role: "user" } })]),
    station(D, "lab-node", true, [profile("local", sub), profile("sh-1", { ...sub, share: { ...share, role: "user" } })]),
  ]).items[0];
  // Fall back to the old presentation to make the repeated stations visible in the failure on main.
  const places = row.places ?? row.members;
  assert.deepEqual(places.map((p: any) => p.stationName), ["Office", "Laptop", "TestStation", "lab-node"]);
  assert.equal(row.members.length, 6, "the underlying profiles remain available individually");
});

test("a station with several copies uses one that works, and retains offline places", () => {
  const C = "c".repeat(64);
  const D = "d".repeat(64);
  const sub = { email: "z@x.test", runtime: "codex" };
  const share = { id: "sh-1", host: A, allow: null };
  const row = workspaceProfiles([
    station(A, "Office", true, [profile("host", { ...sub, share: { ...share, role: "host" } })]),
    station(B, "Laptop", true, [
      profile("needs-login", { ...sub, checkText: "需要登录", checkTone: "red", trouble: { title: "需要登录" } }),
      profile("borrowed", { ...sub, share: { ...share, role: "user", reachable: true } }),
    ]),
    station(C, "TestStation", true, [
      profile("unreachable", { ...sub, share: { id: "other", host: D, role: "user", reachable: false } }),
      profile("available", { ...sub, share: { ...share, role: "user", reachable: true } }),
    ]),
    station(D, "lab-node", false, [profile("offline", sub)]),
  ]).items[0];
  const places = row.places ?? row.members;
  assert.deepEqual(places.map((p: any) => [p.stationName, p.profileId, p.online, p.usable]), [
    ["Office", "host", true, true], ["Laptop", "borrowed", true, true],
    ["TestStation", "available", true, true], ["lab-node", "offline", false, false],
  ]);
  const broken = workspaceProfiles([station(A, "Office", true, [profile("blocked", { ...sub, trouble: { title: "额度查询失败" } })])]).items[0].places[0];
  assert.deepEqual(broken.state, { text: "额度查询失败", tone: "amber" }, "trouble remains visible even when the last login check passed");
});

test("a shared account lists all allowed stations while their copies or overviews are still pending", () => {
  const C = "c".repeat(64);
  const D = "d".repeat(64);
  const sub = { email: "z@x.test", runtime: "codex" };
  const row = workspaceProfiles([
    station(A, "Office", true, [profile("host", { ...sub, share: { id: "sh-1", role: "host", host: A, allow: [B, C] } })]),
    station(B, "Laptop", true, []),
    station(C, "TestStation", false, null),
    // The host has revoked lab-node; its old copy has not heard that yet.
    station(D, "lab-node", true, [profile("stale", { ...sub, share: { id: "sh-1", role: "user", host: A, allow: null } })]),
  ]).items[0];
  const places = row.places ?? row.members;
  assert.deepEqual(places.map((p: any) => [p.stationName, p.profileId, p.online, p.state?.text ?? null]), [
    ["Office", "host", true, null], ["Laptop", "", true, "等待同步"], ["TestStation", "", false, null],
  ]);
  const reading = workspaceProfiles([
    station(A, "Office", true, [profile("host", { ...sub, share: { id: "sh-1", role: "host", host: A, allow: [B] } })]),
    station(B, "Laptop", true, null),
  ]).items[0].places[1];
  assert.equal(reading.state.text, "正在读取");
});

test("a share following the workspace's whitelist reaches the stations on it as the viewer knows them, and its page's stations say who is", () => {
  const C = "c".repeat(64);
  const sub = { email: "z@x.test", runtime: "codex" };
  const on = (s: any, accept: boolean) => ({ ...s, overview: { ...s.overview, autoChats: { enabled: accept, canEdit: false } } });
  const host = station(A, "Office", true, [profile("host", { ...sub, share: { id: "sh-1", role: "host", host: A, allow: [A], allowAuto: true } })]);
  const row = workspaceProfiles([on(host, false), on(station(B, "Laptop", true, []), true), on(station(C, "Lab", true, []), false)]).items[0];
  // (Laptop is on the whitelist though its host has not heard yet: a copy on its way; Lab is not)
  assert.deepEqual(row.places.map((p: any) => [p.stationName, p.state?.text ?? null]), [["Office", null], ["Laptop", "等待同步"]]);
  assert.deepEqual(row.stations.map((x: any) => [x.name, x.allowed, x.acceptAutoChats, x.tasksOnly]), [
    ["Office", true, false, false], ["Laptop", true, true, false], ["Lab", false, false, false],
  ]);
  assert.equal(row.shareAuto, true);
});

test("the list's 多选 takes an account its station has alone and is up, sharing, else says why not", () => {
  const C = "c".repeat(64);
  const sub = (id: string, email: string, extra: Record<string, unknown> = {}) => profile(id, { email, runtime: "claude", ...extra });
  const rows = workspaceProfiles([
    { ...station(A, "Office", true, [
      sub("mine", "a@x.test"),
      sub("lent", "b@x.test", { share: { id: "sh-1", role: "host", host: A, allow: null } }),
      sub("both", "c@x.test"),
      profile("grok", { email: "d@x.test", runtime: "grok", shareable: false }),
    ]), overview: { sharing: true, shareAllowAuto: true, profiles: [
      sub("mine", "a@x.test"),
      sub("lent", "b@x.test", { share: { id: "sh-1", role: "host", host: A, allow: null } }),
      sub("both", "c@x.test"),
      profile("grok", { email: "d@x.test", runtime: "grok", shareable: false }),
    ] } },
    station(B, "Laptop", true, [sub("both", "c@x.test"), sub("theirs", "e@x.test", { share: { id: "sh-2", role: "user", host: C, allow: null } })]),
    station(C, "Lab", false, [sub("away", "f@x.test")]),
  ]).items;
  const of = (title: string) => rows.find((r: any) => r.title === title);
  const said = (r: any) => [r.canBatchShare, r.batchShareWhy ?? null, r.batchShareAllowAuto === true, r.shared === true];
  assert.deepEqual(said(of("a@x.test")), [true, null, true, false]);
  assert.deepEqual(said(of("b@x.test")), [true, null, true, true]);
  assert.deepEqual(said(of("c@x.test")).slice(0, 2), [false, "several"]);
  assert.deepEqual(said(of("d@x.test")).slice(0, 2), [false, "unshareable"]);
  assert.deepEqual(said(of("f@x.test")).slice(0, 2), [false, "offline"]);
  // (a copy of Lab's, Lab away: the row is the copy's, not this station's to share)
  assert.deepEqual(said(of("e@x.test")).slice(0, 2), [false, "borrowed"]);
});

test("host share is authoritative over a stale copy listed first, and shareStationCount counts host + allowed workspace stations", () => {
  const C = "c".repeat(64);
  const sub = { email: "host@x.test", runtime: "claude" };
  // Copy appears before host with a stale allow list and allowAuto: true; host restricts to [A, B] manually.
  const view = workspaceProfiles([
    station(B, "Laptop", true, [profile("copy", { ...sub, share: { id: "sh-1", role: "user", host: A, allow: [A, B, C], allowAuto: true, reachable: true } })]),
    station(A, "Office", true, [profile("host", { ...sub, share: { id: "sh-1", role: "host", host: A, allow: [B] } })]),
    station(C, "Lab", true, []),
  ]);
  assert.equal(view.items.length, 1);
  const row = view.items[0];
  assert.equal(row.shared, true);
  assert.equal(row.shareAuto, undefined);
  assert.equal(row.shareStationCount, 2, "includes host A plus allowed station B");
  assert.deepEqual(row.allow, [B]);

  // All-stations share (allow: null) and whitelist share (allowAuto: true) omit shareStationCount.
  const allShare = workspaceProfiles([
    station(A, "Office", true, [profile("host", { ...sub, share: { id: "sh-2", role: "host", host: A, allow: null } })]),
    station(B, "Laptop", true, []),
  ]).items[0];
  assert.equal(allShare.shared, true);
  assert.equal(allShare.shareAuto, undefined);
  assert.equal(allShare.shareStationCount, undefined);

  const autoShare = workspaceProfiles([
    station(A, "Office", true, [profile("host", { ...sub, share: { id: "sh-3", role: "host", host: A, allow: [A, B], allowAuto: true } })]),
    station(B, "Laptop", true, []),
  ]).items[0];
  assert.equal(autoShare.shared, true);
  assert.equal(autoShare.shareAuto, true);
  assert.equal(autoShare.shareStationCount, undefined);
});

test("separate logins of the same account on two stations never borrow each other's share policy", () => {
  const C = "c".repeat(64);
  const sub = { email: "dual@x.test", runtime: "codex" };
  // Office is unshared (chosen as representative `p`), Laptop is independently signed in and shared with allowAuto.
  const unsharedFirst = workspaceProfiles([
    station(A, "Office", true, [profile("own-a", sub)]),
    station(B, "Laptop", true, [profile("own-b", { ...sub, share: { id: "sh-b", role: "host", host: B, allow: [B, C], allowAuto: true } })]),
    station(C, "Lab", true, []),
  ]).items[0];
  assert.equal(unsharedFirst.several, true);
  assert.equal(unsharedFirst.canBatchShare, false);
  assert.equal(unsharedFirst.batchShareWhy, "several");
  assert.equal(unsharedFirst.shared, undefined, "must not borrow Laptop's share");
  assert.equal(unsharedFirst.shareAuto, undefined);
  assert.equal(unsharedFirst.shareStationCount, undefined);

  // Office is manually shared, Laptop is allowAuto: representative reflects Office only and omits shareStationCount.
  const manualFirst = workspaceProfiles([
    station(A, "Office", true, [profile("own-a", { ...sub, share: { id: "sh-a", role: "host", host: A, allow: [A, C] } })]),
    station(B, "Laptop", true, [profile("own-b", { ...sub, share: { id: "sh-b", role: "host", host: B, allowAuto: true } })]),
    station(C, "Lab", true, []),
  ]).items[0];
  assert.equal(manualFirst.several, true);
  assert.equal(manualFirst.shared, true);
  assert.equal(manualFirst.shareAuto, undefined, "must not borrow Laptop's allowAuto");
  assert.equal(manualFirst.shareStationCount, undefined, "several rows omit shareStationCount");
});

test("a pending copy names the station cut off from still.fail cloud instead of waiting on", () => {
  const sub = { email: "z@x.test", runtime: "codex" };
  const host = station(A, "Studio", true, [profile("host", { ...sub, share: { id: "sh-1", role: "host", host: A, allow: [B] } })]);
  const mba = station(B, "MBA", true, []);
  const cut = (s: any) => ({ ...s, overview: { ...s.overview, mesh: { state: "running", reached: false } } });
  const placeOf = (stations: any[]) => workspaceProfiles(stations).items[0].places[1].state;
  assert.deepEqual(placeOf([host, cut(mba)]), { text: "无法连接 still.fail cloud", tone: "amber" });
  assert.deepEqual(placeOf([cut(host), mba]), { text: "Studio 无法连接 still.fail cloud", tone: "amber" });
  assert.deepEqual(placeOf([host, mba]), { text: "等待同步", tone: "neutral" });
});

test("an older station's copy of an account lent to another workspace is not listed here", () => {
  const C = "c".repeat(64);
  const own = profile("own", { runtime: "claude", serves: true });
  const lent = profile("sh-cue", { runtime: "claude", email: "cue@example.com", serves: false, share: { id: "sh-cue", host: C, role: "user", reachable: true } });
  const current = { ...station(A, "mine", true, [own, lent]), joined: true };
  const listed = workspaceProfiles([current]);
  assert.deepEqual(listed.items.flatMap((e: any) => e.members.map((m: any) => m.profileId)), ["own"]);
  assert.equal(listed.attention, 0);
  // The station page names its station by `address`.
  const page = { id: A, address: current.station, name: "mine", online: true, joined: true };
  const summary = stationProfileSummary(current.overview, page, new Map([[A, page]]));
  assert.deepEqual(summary.profileGroups, [{ group: "claude", title: "Claude 订阅", profiles: ["own"], attention: 0 }]);
  assert.deepEqual(summary.profileStates, {});
});

test("a share withheld from this workspace does not make its stations usable here", () => {
  const C = "c".repeat(64);
  const D = "d".repeat(64);
  const sub = { email: "z@x.test", runtime: "codex" };
  const share = { id: "sh-1", host: A, allow: null };
  const row = workspaceProfiles([
    // The host's newer overview says the share is withheld here; an old copy has not heard it yet.
    station(A, "Office", true, [profile("host", { ...sub, serves: false, share: { ...share, role: "host" } })]),
    station(B, "Laptop", true, [profile("stale", { ...sub, serves: true, share: { ...share, role: "user" } })]),
    station(C, "TestStation", true, [profile("local", { ...sub, serves: true })]),
    station(D, "lab-node", true, []),
  ]).items[0];
  assert.deepEqual((row.places ?? row.members).map((p: any) => p.stationName), ["TestStation"]);
  assert.equal(row.members.length, 3, "the page can still find the profiles for managing them");

  // An older joined station says the same thing in workspaces instead of serves.
  const older = workspaceProfiles([
    { ...station(A, "Office", true, [profile("host", { ...sub, workspaces: ["other"], share: { ...share, role: "host" } })]), joined: true },
    station(B, "Laptop", true, [profile("local", { ...sub, serves: true })]),
  ]).items[0];
  assert.deepEqual((older.places ?? older.members).map((p: any) => p.stationName), ["Laptop"]);

  const open = workspaceProfiles([
    { ...station(A, "Office", true, [profile("host", { ...sub, serves: true, share: { ...share, role: "host" } })]), joined: true },
    station(B, "Laptop", true, []),
  ]).items[0];
  assert.deepEqual(open.places.map((p: any) => p.stationName), ["Office", "Laptop"], "a joined station may share when this workspace is allowed");
});

test("a profile withheld from this workspace on its home station shows neutral disabledHere state without attention", () => {
  const C = "c".repeat(64);
  const withheldHome = profile("cc", { email: "a@x.test", runtime: "claude", serves: false, withheld: ["ws"] });
  const withheldCopy = profile("sh-1", {
    email: "b@x.test",
    runtime: "codex",
    serves: false,
    withheld: ["ws"],
    share: { id: "sh-1", role: "user", host: C, reachable: true, pausable: true, workspaces: ["ws", "ws2"] },
  });
  const base = station(A, "Office", true, [withheldHome, withheldCopy]);
  const st = { ...base, overview: { ...base.overview!, profileWithheld: true } };
  const view = workspaceProfiles([st]);
  assert.equal(view.items.length, 1, "only the owned profile remains listed");
  assert.equal(view.attention, 0, "withheld profiles do not raise attention");
  for (const item of view.items) {
    assert.equal(item.usable, false);
    assert.equal(item.look, false);
    assert.deepEqual(item.state, { text: "对此 workspace 停用", tone: "neutral" });
    assert.equal(item.where, "");
  }
  const page = { id: A, address: st.station, name: "Office", online: true, joined: false };
  const summary = stationProfileSummary(st.overview, page, new Map([[A, page]]));
  assert.deepEqual(summary.profileStates["cc"], { text: "对此 workspace 停用", tone: "neutral" });
  assert.equal(summary.profileStates["sh-1"], undefined);
});

test("a locally withheld borrowed copy is still omitted from places when the host does not serve this workspace", () => {
  const share = { id: "sh-1", host: A, allow: [B] };
  const hostBase = station(A, "Host", true, [
    profile("cc", { email: "b@x.test", runtime: "codex", serves: false, withheld: ["ws"], share: { ...share, role: "host" } }),
  ]);
  const hostStation = { ...hostBase, overview: { ...hostBase.overview!, profileWithheld: true } };
  const borrowerBase = station(B, "Borrower", true, [
    profile("sh-1", {
      email: "b@x.test",
      runtime: "codex",
      serves: false,
      withheld: ["ws"],
      share: { ...share, role: "user", reachable: true, workspaces: ["ws", "ws2"] },
    }),
  ]);
  const borrowerStation = { ...borrowerBase, overview: { ...borrowerBase.overview!, profileWithheld: true } };
  const view = workspaceProfiles([hostStation, borrowerStation]);
  assert.equal(view.items.length, 1);
  assert.deepEqual(view.items[0].places, [], "host not serving ws blocks stale locally withheld borrowed copy");
});

test("a station with two profiles signed in to the same account: its rows named by their profiles too", () => {
  const view = workspaceProfiles([
    station(A, "default", true, [profile("工作", { email: "z@x.test", runtime: "codex" }), profile("备用", { email: "z@x.test", runtime: "codex" })]),
    station(B, "mini", true, [profile("max", { email: "z@x.test", runtime: "codex" })]),
  ]);
  assert.equal(view.items.length, 1);
  assert.deepEqual(view.items[0].members.map((m: any) => m.title), ["default · 工作", "default · 备用", "mini"]);
});

test("an account signed in on two stations, signed out on one: the row shows the one that works and names where the other needs a look", () => {
  const signedOut = shownProfile(profile("machine-claude", { email: "z@x.test", runtime: "claude", machine: true, check: { state: "login" } }));
  const fine = shownProfile(profile("machine-claude", { email: "z@x.test", runtime: "claude", machine: true, check: { state: "ok" },
    quota: { state: "ok", windows: [{ label: "每周", minutes: 10080, usedPercent: 5 }] } }));
  const view = workspaceProfiles([station(A, "macbook", true, [signedOut]), station(B, "mini", true, [fine])]);
  assert.equal(view.items.length, 1);
  const row = view.items[0];
  assert.equal(row.stationName, "mini", "the copy that works");
  assert.deepEqual([row.look, row.state], [true, { text: "macbook：需要登录", tone: "amber" }]);
  const pool = profilesOverview(view.items, () => undefined, 0, 0).pools[0]!;
  assert.deepEqual([pool.ready, pool.total, pool.nowPct], [1, 1, 95]);
  const unavailable = workspaceProfiles([station(A, "macbook", true, [signedOut]), station(B, "mini", true, [signedOut])]);
  assert.equal(profilesOverview(unavailable.items, () => undefined, 0, 0).pools[0]!.ready, 0);
  // Both fine: nothing said.
  const both = workspaceProfiles([station(A, "macbook", true, [fine]), station(B, "mini", true, [fine])]);
  assert.deepEqual([both.items[0].look, both.items[0].state, both.items[0].stationName], [false, null, "macbook"]);
});

test("the list is grouped by kind of account: Claude's subscriptions, ChatGPT's, SuperGrok's, Kimi Code's and OpenCode Go's signed in, Cursor's, Devin's, then keys", () => {
  const view = workspaceProfiles([
    station(A, "office", true, [
      profile("key", { access: { kind: "api-provider" } }),
      profile("go-key", { access: { kind: "opencode-go", key: "sk-1…2345" } }),
      profile("go", { access: { kind: "opencode-go", key: "st_1…2345", login: true } }),
      profile("kimi", { access: { kind: "env", provider: "kimi-code", login: true } }),
      profile("dev", { email: "d@x.test", runtime: "devin" }),
      profile("cur", { email: "c@x.test", runtime: "cursor" }),
      profile("super", { email: "s@x.test", runtime: "grok" }),
      profile("gpt", { email: "g@x.test", runtime: "codex" }),
      profile("b-claude", { email: "b@x.test", runtime: "claude" }),
      profile("a-claude", { email: "a@x.test", runtime: "claude", checkTone: "red" }),
    ]),
  ]);
  assert.deepEqual(view.items.map((e: any) => [e.group, e.groupTitle, e.profile.id]), [
    ["claude", "Claude 订阅", "a-claude"],
    ["claude", "Claude 订阅", "b-claude"],
    ["chatgpt", "ChatGPT 订阅", "gpt"],
    ["grok", "SuperGrok 订阅", "super"],
    ["kimi", "Kimi Code 订阅", "kimi"],
    ["opencode", "OpenCode Go 订阅", "go"],
    ["cursor", "Cursor 订阅", "cur"],
    ["devin", "Devin 订阅", "dev"],
    ["key", "API Key", "go-key"],
    ["key", "API Key", "key"],
  ]);
});

test("two profiles of one station signed in to the same account: the station said once where it is signed in", () => {
  const view = workspaceProfiles([
    station(A, "office", true, [profile("codex", { email: "z@x.test", runtime: "codex" }), profile("codex-2", { email: "z@x.test", runtime: "codex" })]),
    station(B, "mini", true, [profile("codex-3", { email: "z@x.test", runtime: "codex" })]),
  ]);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].members.length, 3, "each profile still a member");
  assert.equal(view.items[0].where, "office、mini 可用");
});

test("Hermes profiles can name models and expose a selected model to new chats", () => {
  const base = { id: "hm", name: "Hermes", runtime: "hermes", runtimes: ["hermes"], access: {kind:"env"}, models: [], env: [] };
  assert.equal(shownProfile(base).canAddModel, true);
  const listed = shownProfile({...base, models:["openrouter:model-a"], check: {state:"ok",models:["openrouter:model-a"],detail:""}});
  assert.ok(listed.available.includes("openrouter:model-a"));
  const selected = {...base,models:["openrouter:model-a"]};
  assert.deepEqual(runtimes({profiles:[selected]}),[{runtime:"hermes",models:["openrouter:model-a"]}]);
});

test("service profiles decorate without agent runtime, dedup by (service, email), and stay out of model pickers", () => {
  const raw = {
    id: "gpu-1",
    name: "GPU 1",
    email: "alice@example.com",
    runtime: null,
    service: "fake-gpu",
    runtimes: [],
    access: { kind: "service", key: "", service: "fake-gpu" },
    models: [],
    env: [],
  };
  const decorated = shownProfile(raw);
  assert.equal(decorated.group, "service");
  assert.equal(decorated.modelsReading, false);
  assert.equal(decorated.canAddModel, false);
  assert.equal(decorated.signInProvider, "");
  assert.deepEqual(decorated.uses, []);
  assert.deepEqual(runtimes({ profiles: [decorated] }), []);

  // Same service + same email across two stations merge into one account row;
  // an agy subscription with the same email stays separate; service without email never merges.
  const svcA = shownProfile({ ...raw, id: "gpu-a" });
  const svcB = shownProfile({ ...raw, id: "gpu-b" });
  const agySameEmail = shownProfile({
    id: "agy-1",
    name: "AGY",
    email: "alice@example.com",
    runtime: "agy",
    runtimes: ["agy"],
    access: { kind: "subscription", key: "" },
    models: [],
    env: [],
  });
  const anonA = shownProfile({ ...raw, id: "gpu-anon-a", email: null });
  const anonB = shownProfile({ ...raw, id: "gpu-anon-b", email: null });
  const view = workspaceProfiles([
    station(A, "office", true, [svcA, agySameEmail, anonA]),
    station(B, "mini", true, [svcB, anonB]),
  ]);
  assert.equal(view.items.length, 4);
  const merged = view.items.find((i: any) => i.group === "service" && i.members.length === 2);
  assert.ok(merged, "same (service, email) across stations should merge");
  assert.equal(merged.title, "alice@example.com");
  const anon = view.items.find((i: any) => i.group === "service" && i.members.length === 1);
  assert.ok(anon);
  assert.equal(anon.title, "GPU 1");
  assert.ok(view.items.some((i: any) => i.group === "agy" && i.members.length === 1), "agy subscription must not merge with service profile");
});

test("colab service profile is its own group apart from Google, without merging with Antigravity CLI or entering Gemini overview pool", () => {
  const colab = shownProfile({
    id: "colab-1",
    name: "lin@example.com",
    email: "lin@example.com",
    runtime: null,
    service: "colab",
    runtimes: [],
    access: { kind: "service", key: "", service: "colab" },
    models: [],
    env: [],
    check: { state: "ok", detail: "已登录，lin@example.com", models: null, checkedAt: 1000 },
    quota: {
      state: "ok",
      windows: [],
      credits: { hasCredits: true, unlimited: false, balance: "2500.00 CU" },
      detail: "1 台运行中 · 10.05 CU/h",
      checkedAt: 1000,
    },
  });
  const agy = shownProfile({
    id: "agy-1",
    name: "lin@example.com",
    email: "lin@example.com",
    runtime: "agy",
    runtimes: ["agy"],
    access: { kind: "subscription", key: "" },
    models: [],
    env: [],
    check: { state: "ok", detail: "已登录", models: [], checkedAt: 1000 },
    quota: { state: "ok", windows: [], checkedAt: 1000 },
  });
  assert.equal(colab.group, "colab");
  assert.equal(colab.groupTitle, "Google Colab");
  assert.equal(agy.group, "agy");
  assert.equal(agy.groupTitle, "Google");
  assert.equal(colab.providerName, "Google Colab");
  assert.equal(colab.providerMark, "colab");
  assert.equal(colab.signInProvider, "Google Colab");
  assert.equal(colab.usesText, "Google Colab GPU 算力");

  const expired = shownProfile({
    id: "colab-2",
    name: "expired@example.com",
    email: "expired@example.com",
    runtime: null,
    service: "colab",
    runtimes: [],
    access: { kind: "service", key: "", service: "colab" },
    models: [],
    env: [],
    check: { state: "login", detail: "未登录", models: null, checkedAt: 1000 },
  });
  assert.equal(expired.trouble?.action, "login");

  // Same email for Antigravity CLI and Colab: separate rows, Antigravity CLI's under Google, Colab's in a group of their
  // own right after it (added from Google's tile, but not Gemini accounts).
  const view = workspaceProfiles([station(A, "office", true, [agy, colab, expired])]);
  assert.deepEqual(view.items.map((i: any) => [i.group, i.groupTitle]), [["agy", "Google"], ["colab", "Google Colab"], ["colab", "Google Colab"]]);

  // Neither ok nor expired (needsFix) Colab profiles enter the Gemini overview pool.
  const ov = profilesOverview(view.items, () => null, 1_900_000_000_000, 480);
  assert.equal(ov.pools.find((p) => p.title === "Gemini"), undefined);
});

test("a Colab account's machines: a row each in words on its page (its GPU's model, the rest of it, what it has cost until the quota was read), none where its station tells none", () => {
  const now = 1_900_000_000_000;
  const c = { now, offsetMin: 0 };
  // (the quota read 10 minutes ago: a machine's time runs to then, never to now)
  const checkedAt = now - 600_000;
  const quota = (machines?: unknown[]) => ({
    state: "ok",
    windows: [],
    credits: { hasCredits: true, unlimited: false, balance: "2500.00 CU" },
    detail: "2 台运行中 · 24.70 CU/h",
    checkedAt,
    ...(machines !== undefined ? { machines } : {}),
  });
  const minute = 60_000;
  const told = [
    // (all three: its time, about what it used, its rate)
    { id: "gpu-g4-s-a1", gpu: "G4", highRam: false, rateHourly: 12.35, pool: { startedAt: checkedAt - 125 * minute } },
    // (its time alone: a station that cannot tell one machine's rate of mixed types)
    { id: "gpu-l4-s-b2", gpu: "L4", highRam: false, pool: { startedAt: checkedAt - 45 * minute } },
    { id: "gpu-l4-s-b3", gpu: "L4", highRam: false, pool: { startedAt: checkedAt - 20_000 } },
    // (its rate alone: not this station's, so no time)
    { id: "gpu-a100-s-c4", gpu: "A100", highRam: false, rateHourly: 7.5 },
    // (none of it: not this station's, no rate)
    { id: "gpu-t4-s-d5", gpu: "T4", highRam: true },
    // (started after the quota was read: no time, as none can be said)
    { id: "gpu-h100-s-e6", gpu: "H100", highRam: true, rateHourly: 25.1, pool: { startedAt: checkedAt + minute } },
    // (in this station's pool with no start told, a rate of none)
    { id: "gpu-x-s-f7", gpu: "B200", highRam: false, rateHourly: 0, pool: {} },
    { id: "tpu-s-g8", gpu: "V6E1", highRam: false },
    { id: "cpu-s-h9", gpu: null, highRam: true },
    { id: "cpu-s-i0", gpu: null, highRam: false },
  ];
  // (what the page reads: the account's quota through ProfileQuota, a row's words alone)
  const page = (q: unknown) => (conform("ProfileQuota", times(q, c)) as { ok: any }).ok;
  const rows = (lang: "zh" | "en") => {
    setCurrent(lang);
    try {
      return page(quota(told)).machines;
    } finally {
      setCurrent("zh");
    }
  };
  assert.deepEqual(rows("zh"), [
    { id: "gpu-g4-s-a1", title: "NVIDIA RTX PRO 6000 Blackwell", note: "G4 · 显存 96 GB", usage: "已运行 2 小时 5 分 · 约 25.73 CU · 12.35 CU/h" },
    { id: "gpu-l4-s-b2", title: "NVIDIA L4", note: "L4 · 显存 24 GB", usage: "已运行 45 分钟" },
    { id: "gpu-l4-s-b3", title: "NVIDIA L4", note: "L4 · 显存 24 GB", usage: "已运行不到 1 分钟" },
    // (Colab gives A100s of 40 GB and of 80 GB: no memory said)
    { id: "gpu-a100-s-c4", title: "NVIDIA A100", note: "A100 · 不是这台 station 启动的", usage: "7.50 CU/h" },
    { id: "gpu-t4-s-d5", title: "NVIDIA Tesla T4", note: "T4 · 显存 16 GB · 高内存 · 不是这台 station 启动的", usage: "" },
    { id: "gpu-h100-s-e6", title: "NVIDIA H100", note: "H100 · 显存 80 GB · 高内存", usage: "25.10 CU/h" },
    // (a key the core does not know: Colab's word for it, nothing said of it)
    { id: "gpu-x-s-f7", title: "B200 GPU", note: "", usage: "" },
    { id: "tpu-s-g8", title: "v6e-1 TPU", note: "不是这台 station 启动的", usage: "" },
    { id: "cpu-s-h9", title: "CPU", note: "高内存 · 不是这台 station 启动的", usage: "" },
    { id: "cpu-s-i0", title: "CPU", note: "不是这台 station 启动的", usage: "" },
  ]);
  assert.deepEqual(rows("en").map((m: any) => [m.title, m.note, m.usage]), [
    ["NVIDIA RTX PRO 6000 Blackwell", "G4 · 96 GB VRAM", "Running 2h 5m · about 25.73 CU · 12.35 CU/h"],
    ["NVIDIA L4", "L4 · 24 GB VRAM", "Running 45m"],
    ["NVIDIA L4", "L4 · 24 GB VRAM", "Running <1m"],
    ["NVIDIA A100", "A100 · Not started by this station", "7.50 CU/h"],
    ["NVIDIA Tesla T4", "T4 · 16 GB VRAM · High-RAM · Not started by this station", ""],
    ["NVIDIA H100", "H100 · 80 GB VRAM · High-RAM", "25.10 CU/h"],
    ["B200 GPU", "", ""],
    ["v6e-1 TPU", "Not started by this station", ""],
    ["CPU", "High-RAM · Not started by this station", ""],
    ["CPU", "Not started by this station", ""],
  ]);
  // Read again later (its clock on), a quota read at the same time says the same time: nothing of it ticks.
  assert.deepEqual(
    (conform("ProfileQuota", times(quota(told), { now: now + 3_600_000, offsetMin: 0 })) as { ok: any }).ok.machines,
    rows("zh"),
  );
  // Worded again (a quota put again as it goes out again), it says the same.
  const once = times(quota(told), c);
  assert.deepEqual(page(once).machines, page(times(once, c)).machines);
  // A station of before, another provider, a list that could not be read: no machines, the page as it was.
  assert.equal("machines" in page(quota()), false);
  assert.deepEqual(page(quota([])).machines, []);
});

test("a Colab machine's chat as its station told it stays in its quota, and its row says a chat only as an account's page named it", () => {
  const c = { now: 1_900_000_000_000, offsetMin: 0 };
  const other = "b".repeat(64);
  const quota = { state: "ok", windows: [], detail: null, checkedAt: c.now, machines: [
    { id: "m-1", gpu: "G4", highRam: false, pool: { startedAt: c.now - 60_000, chat: { session: "chat:c-1" } } },
    { id: "m-2", gpu: "G4", highRam: false, pool: { startedAt: c.now - 60_000, chat: { station: other, session: "chat:c-2" } } },
    // (what is not well formed is not kept: no key, a station that is an address, not an object)
    { id: "m-3", gpu: "G4", highRam: false, pool: { startedAt: c.now - 60_000, chat: { session: "" } } },
    { id: "m-4", gpu: "G4", highRam: false, pool: { chat: { session: "chat:c-4", station: "ws/st" } } },
    { id: "m-5", gpu: "G4", highRam: false, pool: { chat: "chat:c-5" } },
  ] };
  const told = (conform("Quota", times(quota, c)) as { ok: any }).ok.machines.map((m: any) => m.pool);
  assert.deepEqual(told, [
    { startedAt: c.now - 60_000, chat: { session: "chat:c-1" } },
    { startedAt: c.now - 60_000, chat: { session: "chat:c-2", station: other } },
    { startedAt: c.now - 60_000 },
    {},
    {},
  ]);
  // (a row: none named; one an account's page named, as it named it, put again as it goes out)
  const rows = (conform("ProfileQuota", times(quota, c)) as { ok: any }).ok.machines;
  assert.ok(rows.every((m: any) => !("chat" in m) && !("pool" in m)));
  const named = times(quota, c) as any;
  named.machines[0] = { ...named.machines[0], chat: { station: "ws/st", session: "chat:c-1", title: "训练 LoRA" } };
  const again = (conform("ProfileQuota", times(named, c)) as { ok: any }).ok.machines;
  assert.deepEqual(again[0].chat, { station: "ws/st", session: "chat:c-1", title: "训练 LoRA" });
  assert.equal("chat" in again[1], false);
});

test("workspaceProfiles emits machine: true only for machine login profiles", () => {
  const rows = workspaceProfiles([
    station(A, "Office", true, [
      profile("mach", { email: "m@x.test", runtime: "claude", machine: true }),
      profile("norm", { email: "n@x.test", runtime: "claude", machine: false }),
    ]),
  ]).items;
  const mach = rows.find((r: any) => r.profile.id === "mach");
  const norm = rows.find((r: any) => r.profile.id === "norm");
  assert.equal(mach.machine, true);
  assert.equal("machine" in norm, false);
});

test("workspaceProfiles prioritizes offline over unsupported in batchShareWhy", () => {
  const st = station(A, "Office", false, [profile("k1", { name: "Key A", access: { kind: "anthropic-api", key: "k", login: false } })]);
  st.overview!.sharing = false;
  const rows = workspaceProfiles([st]).items;
  const row = rows.find((r: any) => r.profile.id === "k1");
  assert.equal(row.canBatchShare, false);
  assert.equal(row.batchShareWhy, "offline");
});

test("API keys follow explicit priority in workspaceProfiles and models runtime/account order", () => {
  const ds = shownProfile(profile("ds", {
    name: "DeepSeek",
    access: { kind: "api-provider", provider: "deepseek", key: "sk-ds" },
    runtimes: ["dsh", "claude"],
    models: ["deepseek-chat"],
    priority: 2,
    check: { state: "ok", detail: "Works" },
  }));
  const vertex = shownProfile(profile("vertex", {
    name: "Google Vertex AI",
    access: { kind: "api-provider", provider: "google-vertex", key: "sk-vx" },
    runtimes: ["agy"],
    models: ["gemini-2.5-pro"],
    priority: 0,
    check: { state: "ok", detail: "Works" },
  }));
  const or = shownProfile(profile("or", {
    name: "OpenRouter",
    access: { kind: "api-provider", provider: "openrouter", key: "sk-or" },
    runtimes: ["claude"],
    models: ["gemini-2.5-pro", "deepseek-chat"],
    priority: 1,
    // Even if OpenRouter has trouble, explicit priority keeps Vertex AI first.
    check: { state: "failed", detail: "402 credits" },
  }));
  const unset = shownProfile(profile("unset", {
    name: "Alpha Key",
    access: { kind: "anthropic-api", key: "sk-a" },
    runtimes: ["claude"],
    models: ["claude-sonnet-4"],
    check: { state: "ok", detail: "Works" },
  }));

  const view = workspaceProfiles([station(A, "Office", true, [unset, ds, or, vertex])]);
  assert.deepEqual(view.items.map((e: any) => e.profile.id), ["vertex", "or", "ds", "unset"]);

  const ms = models({ profiles: [ds, or, vertex, unset] }, 0);
  const gemini = ms.find((m: any) => m.model === "gemini-2.5-pro");
  assert.deepEqual(gemini.runtimes, ["agy", "claude"], "priority 0 Vertex AI runtime (agy) ranks ahead of priority 1 OpenRouter (claude)");
  const deepseek = ms.find((m: any) => m.model === "deepseek-chat");
  assert.deepEqual(deepseek.runtimes, ["claude", "dsh"], "priority 1 OpenRouter (claude) ranks ahead of priority 2 DeepSeek (dsh)");
  assert.deepEqual(deepseek.accounts.claude.map((a: any) => a.id), ["or", "ds"], "accounts within a runtime follow API key priority");
});

test("a subscription whose plan includes API credits: its page offers them to claim on its maker's site, by its runtime and plan; none on any other plan", () => {
  const sub = (runtime: string, plan: string, kind = "subscription") =>
    shownProfile(profile("p", { runtime, runtimes: [runtime], access: { kind, key: "" }, check: { state: "ok", detail: "Works", checkedAt: 1, plan } }));
  setCurrent("zh");
  assert.deepEqual(apiCredits(sub("agy", "Ultra 20x")), {
    title: "Gemini API 赠金",
    claim: "领取赠金",
    amount: "$100/月",
    text: "在 Google Developer Program 权益页选择 Billing 账号领取，勾选「Always use this billing account」后每月自动到账。",
    url: "https://me.developers.google.com/benefits",
  });
  assert.equal(apiCredits(sub("agy", "Ultra 5x"))?.amount, "$40/月");
  // (Google AI Pro: the station's `agyPlan` names g1-pro-tier Pro)
  assert.equal(apiCredits(sub("agy", "Pro"))?.amount, "$10/月");
  // (Claude: the station's `claudePlan`, max and ultra; Codex: ChatGPT Pro, as CODEX_PLAN_NAMES names it)
  const claude = apiCredits(sub("claude", "max"))!;
  assert.deepEqual([claude.title, claude.claim, claude.amount, claude.url], ["Claude API 赠金", "在 claude.ai 领取", "$100/月", "https://claude.ai/settings/billing"]);
  assert.equal(claude.text, "在 claude.ai 的 Settings > Billing 绑定一个 Console 组织领取。");
  assert.equal(apiCredits(sub("claude", "ultra"))?.amount, "$200/月");
  const codex = apiCredits(sub("codex", "pro"))!;
  assert.deepEqual([codex.title, codex.claim, codex.amount, codex.url], ["OpenAI API 赠金", "在 ChatGPT 领取", "$200/月", "https://chatgpt.com/settings/billing"]);
  assert.equal(codex.text, "在 ChatGPT 的 Settings > Billing 绑定一个 API 组织领取。");
  assert.equal(apiCredits(sub("codex", "prolite"))?.amount, "$100/月");
  assert.equal(apiCredits(sub("codex", "promax"))?.amount, "$500/月");
  setCurrent("en");
  try {
    assert.deepEqual([apiCredits(sub("agy", "Ultra 5x"))?.amount, apiCredits(sub("claude", "max"))?.claim, apiCredits(sub("codex", "pro"))?.title], ["$40/mo", "Claim on claude.ai", "OpenAI API credits"]);
    assert.equal(apiCredits(sub("agy", "Ultra 20x"))!.claim, "Claim credits");
    assert.equal(apiCredits(sub("agy", "Ultra 20x"))!.text, "Select a billing account on the Google Developer Program Benefits page to claim it. Check “Always use this billing account” so it arrives every month.");
  } finally {
    setCurrent("zh");
  }
  // (no credits: Enterprise's, Google AI Plus, Claude Pro and Team, ChatGPT Plus and Team, a plan not known, a key's
  // profile, a plan of another runtime's)
  for (const p of [sub("agy", "Enterprise Ultra"), sub("agy", "Plus"), sub("agy", ""), sub("agy", "Ultra 20x", "env"), sub("claude", "pro"), sub("claude", "team"), sub("claude", "enterprise"), sub("codex", "plus"), sub("codex", "team"), sub("codex", "business"), sub("claude", "Ultra 20x"), sub("agy", "max")]) {
    assert.equal(apiCredits(p), null, JSON.stringify(p.planText));
  }
  // (another station's copy of a subscription (`share.role` user): its credits are the subscriber's own to claim)
  for (const [runtime, plan] of [["agy", "Ultra 20x"], ["claude", "max"], ["codex", "pro"]] as const) {
    const copy = { ...sub(runtime, plan), share: { role: "user", id: "s1" } };
    assert.equal(apiCredits(copy), null, `${runtime} copy`);
    assert.notEqual(apiCredits({ ...copy, share: { role: "host", id: "s1" } }), null, `${runtime} host`);
  }
  // (the account's page keeps them through its shape)
  const page = (conform("ProfileDetail", { v: 1, state: "fresh", apiCredits: apiCredits(sub("agy", "Ultra 20x")) }) as { ok: any }).ok;
  assert.equal(page.apiCredits.amount, "$100/月");
});

test("an account pool's copy is its own row, usable by its station's word on the pool, read-only, never merged with an own account", () => {
  const P = "e".repeat(64); // the pool's station: of another workspace, in no station list here
  const pooled = { id: "sh-pool000001", host: P, role: "user", allow: null, reachable: true, origin: "pool", hostWorkspace: "pool-ws", poolName: "AFK Pool" };
  const copy = profile("claude-sub-1", { runtime: "claude", email: "lin@example.com", share: pooled });
  const own = profile("own", { runtime: "claude", email: "lin@example.com" });
  const mini = station(B, "mini", true, [copy]);
  const office = station(A, "office", true, [own]);
  const view = workspaceProfiles([office, mini]);
  assert.equal(view.items.length, 2, "never one row with an own account of the same email");
  const row = view.items.find((i: any) => i.key === "pool:sh-pool000001");
  assert.ok(row, "keyed by its share");
  assert.equal(row.usable, true, "its host need not be a station here");
  assert.equal(row.state, null);
  assert.equal(row.editable, false);
  assert.equal(row.hostName, "AFK Pool");
  assert.equal(row.members[0].about, "由 AFK Pool 提供");
  assert.deepEqual(row.places.map((p: any) => [p.stationName, p.sourceName]), [["mini", "AFK Pool"]], "no other station waits for a copy");
  assert.deepEqual(row.stations.map((s: any) => [s.name, s.allowed]), [["office", false], ["mini", true]]);
  // The pool not reached: unusable, the pool named; a pool without a name is AFK Pool.
  const away = workspaceProfiles([office, station(B, "mini", true, [{ ...copy, share: { ...pooled, reachable: false, poolName: undefined } }])]).items.find((i: any) => i.key === "pool:sh-pool000001");
  assert.equal(away.usable, false);
  assert.deepEqual(away.state, { text: "AFK Pool 离线", tone: "red" });
  const miniOffline = station(B, "mini", false, [copy]);
  const offline = workspaceProfiles([office, miniOffline]).items.find((i: any) => i.key === row.key);
  assert.deepEqual(offline.state, { text: "离线", tone: "red" });
  const second = station(A, "office", true, [{ ...copy, share: { ...pooled, reachable: false } }]);
  const mixed = workspaceProfiles([miniOffline, second]).items.find((i: any) => i.key === row.key);
  assert.equal(mixed.stationId, B, "the first copy can still represent the row");
  assert.deepEqual(mixed.state, { text: "AFK Pool 离线", tone: "red" });
  const byId = new Map([[B, mini]]);
  assert.deepEqual(stationProfileSummary(mini.overview, mini, byId).profileStates, {}, "usable with no station of its host here");
  const unreached = station(B, "mini", true, [{ ...copy, share: { ...pooled, reachable: false, poolName: "Team pool" } }]);
  assert.deepEqual(stationProfileSummary(unreached.overview, unreached, new Map([[B, unreached]])).profileStates, { "claude-sub-1": { text: "Team pool 离线", tone: "red" } });
});

test("the account detail stays small and the model panel exposes all 334 models in bounded pages", async () => {
  const t = setup({ all: true });
  const station = "ws/maple";
  const id = "openrouter-maple-0";
  const catalog = largeModelCatalog();
  const data = overviewOf(t.host.nowMs(), 0);
  const account = { ...data.profiles.find((p: { id: string }) => p.id === id), models: catalog, disabledModels: [], named: [catalog[0]], check: { state: "ok", checkedAt: 1, detail: "", models: catalog } };
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", name: "Acme", role: "owner", stations: [{ id: "maple", name: "Maple" }], members: [] });
  t.set({ topic: "overview", station }, { ...data, profileModelDelta: true, modelMakers: { [catalog[0]]: { maker: "google" } }, profiles: [account] });
  const asked = { scope: "ws", station, id };
  const detail = ui();
  t.subscribe(1, { topic: "profileDetail", ...asked });
  await t.read(detail, 1);
  assert.equal(detail.value.profile.id, id);
  assert.equal(detail.value.profile.availableCount, 334);
  assert.ok(Buffer.byteLength(JSON.stringify(detail.value)) < 8192);
  for (const field of ["available", "makers", "names", "series", "models", "disabledModels", "named"]) {
    assert.equal(detail.value.profile[field], undefined, field);
  }
  assert.equal(detail.value.profile.check.models, undefined);

  const seen = new Set<string>();
  let cursor: string | undefined;
  let number = 2;
  do {
    const page = ui();
    const topic = { topic: "profileModels", ...asked, ...(cursor === undefined ? {} : { cursor }) };
    t.subscribe(number, topic);
    await t.read(page, number++);
    assert.equal(page.value.profileModelDelta, true, topicKey(topic));
    assert.equal(page.value.totalCount, cursor === undefined ? catalog.length : undefined);
    assert.equal(page.value.enabledCount, cursor === undefined ? catalog.length : undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(page.value)) <= 24 * 1024, topicKey(topic));
    for (const item of page.value.items) {
      assert.ok(!seen.has(item.id), item.id);
      seen.add(item.id);
      if (item.id === catalog[0]) assert.equal(item.maker, "gemini");
    }
    cursor = page.value.nextCursor;
    assert.equal(page.value.hasMore, cursor !== undefined);
    assert.ok(number < 20);
  } while (cursor !== undefined);
  assert.deepEqual([...seen].sort(), catalog.toSorted());
});
