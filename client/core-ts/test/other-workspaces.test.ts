// With `otherWorkspaces` off (设置 › 关于 › 同步所有 workspace), the device links only the stations of the workspaces
// its UIs show (sync.ts `#linksWorkspace`): one switched away from is let go, one switched to linked again, and turning
// the setting back on links every workspace's stations whatever is shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { personStations, personalStations, read as readLock } from "../src/views/lock.ts";
import { t } from "../src/i18n.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { Status, base, started, stationReplies } from "./station-fixture.ts";
import { OTHER_WORKSPACE_DELAY_MS, OTHER_WORKSPACE_MOST_MS } from "../src/station/link.ts";
import { HostWire } from "../src/station/wire.ts";
import { Wake } from "../src/wake.ts";

const S = "ws/st";

test("with otherWorkspaces off, a workspace's stations are linked only while it is in view", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  const open = () => s.streams.filter((x) => !x.closed).length;
  try {
    call(s.core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    assert.ok(s.core.inner.stations.link(S), "linked while every workspace is followed");
    assert.equal(open(), 1);

    // Off while ws is in view: ws stays linked, its stream as it was.
    call(s.core, ui, 2, "prefs.set", { otherWorkspaces: "off" });
    await s.host.time.pass(500, 10);
    const before = s.streams.length;
    assert.ok(s.core.inner.stations.link(S), "the workspace in view stays linked");
    assert.equal(open(), 1);

    // Another workspace in view: ws's station is let go and its stream closed.
    call(s.core, ui, 3, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined, "a workspace not in view is not linked");
    assert.equal(open(), 0, "its stream is closed");

    // A chat focused there changes nothing (the same workspace still in view).
    call(s.core, ui, 4, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);

    // Back to ws: linked again with a stream of its own.
    call(s.core, ui, 5, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    assert.ok(s.core.inner.stations.link(S), "linked again once switched to");
    assert.equal(open(), 1);
    assert.ok(s.streams.length > before, "a stream opened anew");

    // On again while another workspace is in view: every workspace's stations linked.
    call(s.core, ui, 6, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);
    call(s.core, ui, 7, "prefs.set", { otherWorkspaces: null });
    await s.host.time.pass(500, 10);
    // (behind the workspace in view, a moment: link.ts OTHER_WORKSPACE_DELAY_MS)
    assert.equal(s.core.inner.stations.link(S), undefined, "a workspace not in view waits behind the one in view");
    await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS, 10);
    assert.ok(s.core.inner.stations.link(S), "linked again once every workspace is followed");
  } finally {
    s.core.close();
  }
});

test("following every workspace, those not in view are dialed a moment after the one in view; one switched to, at once", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    // (its stations let go, as a core starting anew has none linked)
    s.core.inner.data.update({ topic: "workspace", workspace: "ws" }, (w) => ({ ...(w as object), stations: [] }));
    s.core.inner.stations.reconcile();
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);
    s.core.inner.data.update({ topic: "workspace", workspace: "ws" }, (w) => ({ ...(w as object), stations: [{ id: "st", name: "studio", online: true, last_seen: null }] }));
    s.core.inner.stations.reconcile();
    await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS - 500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined, "not in view: waits behind the one in view");
    // Switched to: dialed at once.
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(10, 10);
    assert.ok(s.core.inner.stations.link(S), "switched to: no wait");
    // And let go again while another is in view, it waits the moment again, out of the way.
    call(s.core, ui, 3, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    s.core.inner.data.update({ topic: "workspace", workspace: "ws" }, (w) => ({ ...(w as object), stations: [] }));
    s.core.inner.stations.reconcile();
    s.core.inner.data.update({ topic: "workspace", workspace: "ws" }, (w) => ({ ...(w as object), stations: [{ id: "st", name: "studio", online: true, last_seen: null }] }));
    s.core.inner.stations.reconcile();
    await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS - 500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);
    await s.host.time.pass(1_000, 10);
    assert.ok(s.core.inner.stations.link(S), "dialed once its wait is over");
  } finally {
    s.core.close();
  }
});

test("with otherWorkspaces off and no UI saying yet, the workspace last open is linked", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off", workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined, "not the workspace last open");
    call(s.core, ui, 2, "prefs.set", { workspace: "ws" });
    call(s.core, ui, 3, "client.focus", { visible: false, focused: false, workspace: "ws" });
    await s.host.time.pass(500, 10);
    assert.ok(s.core.inner.stations.link(S), "the workspace a UI says, shown or not");
  } finally {
    s.core.close();
  }
});

test("with otherWorkspaces off, lock and personal-lock reads do not dial stations of unlinked workspaces", async () => {
  const s = await started({
    ...base(),
    "GET /lock/person": { chains: [] },
    "GET /lock": { head: null, entries: [], serves: ["told"] },
  });
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);

    const sub = s.core.inner.workspaces.owner("ws")!;
    assert.deepEqual(personStations(s.core.inner, sub), [], "unlinked workspace stations excluded from personStations");

    const dialed: string[] = [];
    stationReplies(s.host, (req) => {
      if (req.url.includes("/admin/api/lock")) dialed.push(`${req.method} ${req.url}`);
      return undefined;
    });
    let chains: unknown = "unset";
    s.core.inner.runner.fork(Effect.map(personalStations(s.core.inner).read(sub), (c) => { chains = c; }));
    s.core.inner.runner.fork(Effect.ignore(readLock(s.core.inner, "ws")));
    await s.host.time.pass(500, 10);
    assert.equal(chains, null, "no station answered when all of sub's workspaces are unlinked");
    assert.deepEqual(dialed, [], "lock and personal-lock reads must not dial stations of unlinked workspaces");

    // A stray Mesh link to an unlinked owned workspace (never tracked by Links) is also dropped on reconcile.
    const dropped: string[] = [];
    const prevMeshNow = s.core.inner.meshNow;
    s.core.inner.meshNow = () => ({
      linkAddresses: () => [S, "other-ws/st2"],
      dropLink: (addr: string) => { dropped.push(addr); },
    }) as unknown as NonNullable<ReturnType<typeof s.core.inner.meshNow>>;
    try {
      s.core.inner.stations.reconcile();
      assert.deepEqual(dropped, [S], "reconcile drops stray Mesh links for unlinked owned workspaces only");
    } finally {
      s.core.inner.meshNow = prevMeshNow;
    }

    // Switching back to ws re-enables personStations for ws.
    call(s.core, ui, 3, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(
      personStations(s.core.inner, sub).map(String),
      [S],
      "linked workspace stations included once in view again",
    );
  } finally {
    s.core.close();
  }
});

// A station of the person's that may keep their lock, in a workspace this device does not ask now, is never taken to
// keep none: no lock is begun on the cloud's word in its place, and the refusal names the workspace and the step.
test("with otherWorkspaces off, a station of a workspace not in view is never taken for none: no lock begun, told which workspace and how to reach it", async () => {
  // (the cloud keeps none of it either: its word alone would have begun one)
  const s = await started({ ...base(), "GET /lock/person": { chains: [] }, "GET /v1/me/personal-lock": { entries: [] } }, 0, undefined, (x) => {
    x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: Math.floor(x.host.nowMs() / 1000) }] };
  });
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);
    const sub = s.core.inner.workspaces.owner("ws")!;
    const personal = s.core.inner.adb.personal();
    const dialed: string[] = [];
    stationReplies(s.host, (req) => {
      if (req.url.includes("/admin/api/lock")) dialed.push(`${req.method} ${req.url}`);
      return undefined;
    });
    let out: { error?: { code: string; message: string } } | null = null;
    s.core.inner.runner.fork(Effect.match(personal.open(sub, "why"), { onSuccess: () => void (out = {}), onFailure: (e) => void (out = { error: { code: e.code, message: e.message } }) }));
    await s.host.time.passUntil(20_000, () => out !== null);
    const o = out as { error?: { code: string; message: string } } | null;
    assert.equal(o?.error?.code, "personal_unknown", "not asked is not none: no lock begun on the cloud's word");
    assert.equal(o?.error?.message, t("core-misc.personal.unreached", { workspaces: "Acme" }));
    assert.equal(personal.standing(sub), "none", "no lock begun");
    assert.deepEqual(dialed, [], "the workspace not in view is not dialed for it");
  } finally {
    s.core.close();
  }
});

// Where a station asked did not answer either, the cause is not the workspace not in view alone: the refusal is the one
// of stations offline, not the step of syncing every workspace.
test("with otherWorkspaces off, a station asked not answering beside a workspace not in view: the refusal is that stations are offline", async () => {
  const s = await started({ ...base(), "GET /lock/person": new Status(503, { error: "down" }), "GET /v1/me/personal-lock": { entries: [] } }, 0, undefined, (x) => {
    const at = Math.floor(x.host.nowMs() / 1000);
    x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at }] };
    x.cloud.more = [{ id: "w2", name: "Beta", stations: [{ id: "st2", name: "lab", online: true, last_seen: at }] }];
  });
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    const sub = s.core.inner.workspaces.owner("ws")!;
    const personal = s.core.inner.adb.personal();
    let out: { code: string; message: string } | null = null;
    s.core.inner.runner.fork(Effect.match(personal.open(sub, "why"), { onSuccess: () => void (out = { code: "", message: "" }), onFailure: (e) => void (out = { code: e.code, message: e.message }) }));
    await s.host.time.passUntil(20_000, () => out !== null);
    const o = out as { code: string; message: string } | null;
    assert.equal(o?.code, "personal_unknown");
    assert.equal(o?.message, t("core-misc.personal.unknown"));
    assert.equal(personal.standing(sub), "none");
  } finally {
    s.core.close();
  }
});

test("workspace visibility patches merge by ID and leave station links active", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  try {
    subscribe(s.core, ui, 1, { topic: "prefs" });
    await s.host.settle();
    const values = new Map();
    apply(s.host, values);
    assert.deepEqual(v(values, 1).hiddenWorkspaces, {});
    call(s.core, ui, 2, "prefs.set", { hiddenWorkspaces: { ws: true } });
    call(s.core, ui, 3, "prefs.set", { hiddenWorkspaces: { other: true } });
    await s.host.settle();
    apply(s.host, values);
    assert.deepEqual(v(values, 1).hiddenWorkspaces, { ws: true, other: true });
    assert.ok(s.core.inner.stations.link(S));
    call(s.core, ui, 4, "prefs.set", { hiddenWorkspaces: { ws: null } });
    await s.host.settle();
    apply(s.host, values);
    assert.deepEqual(v(values, 1).hiddenWorkspaces, { other: true });
  } finally {
    s.core.close();
  }
});

/// Two workspaces, `ws` in view and `ws2` (station `st2`) not; `ws2`'s station let go and listed again, as a core
/// starting anew dials it behind the one in view. `catching`: the station in view still reading what it is behind on.
async function behindInView(catching: boolean) {
  const asked: string[] = [];
  /// Stations whose streams, asked from now, do not open (a try that takes long).
  const hold = new Set<string>();
  const s = await started({ ...base(), "GET /lock/person": { chains: [] } }, 0, (host) => {
    const wire = new HostWire(host);
    return {
      request: (station, head, body, wrote, guard) => {
        const path = head.path.replace("/admin/api", "").split("?")[0]!;
        asked.push(`${station} ${head.method} ${path}`);
        return hold.has(station.toString()) && path === "/events" ? Effect.never : wire.request(station, head, body, wrote, guard);
      },
    };
  }, (x) => {
    x.cloud.more = [{ id: "ws2", name: "W2", stations: [{ id: "st2", name: "s2", online: true, last_seen: null }] }];
  });
  const ui = s.core.connect();
  call(s.core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws" });
  await s.host.time.pass(500, 10);
  const listed = (stations: unknown[]) => {
    s.core.inner.data.update({ topic: "workspace", workspace: "ws2" }, (w) => ({ ...(w as object), stations }));
    s.core.inner.stations.reconcile();
  };
  listed([]);
  await s.host.time.pass(500, 10);
  assert.equal(s.core.inner.stations.link(S2), undefined);
  const link = s.core.inner.stations.link(S)!;
  if (catching) link.catching = { epoch: 99, tallied: false, behind: new Set(), boosted: new Set() };
  asked.length = 0;
  listed([{ id: "st2", name: "s2", online: true, last_seen: null }]);
  return { s, ui, asked, link, hold };
}
const S2 = "ws2/st2";

test("a workspace not in view is dialed only once the one in view had its first round, and by OTHER_WORKSPACE_MOST_MS whatever it does", async () => {
  {
    const { s } = await behindInView(true);
    try {
      await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 1_000, 10);
      assert.equal(s.core.inner.stations.link(S2), undefined, "the one in view still catching up: not dialed");
      await s.host.time.pass(OTHER_WORKSPACE_MOST_MS - OTHER_WORKSPACE_DELAY_MS - 2_000, 10);
      assert.equal(s.core.inner.stations.link(S2), undefined);
      await s.host.time.pass(2_000, 10);
      assert.ok(s.core.inner.stations.link(S2), "dialed by OTHER_WORKSPACE_MOST_MS (fail-open)");
    } finally {
      s.core.close();
    }
  }
  {
    const { s, link } = await behindInView(true);
    try {
      await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 1_000, 10);
      assert.equal(s.core.inner.stations.link(S2), undefined);
      // The one in view caught up: dialed now.
      link.catching = null;
      s.core.inner.stations.onChange(S, "link");
      await s.host.time.pass(50, 10);
      assert.ok(s.core.inner.stations.link(S2), "dialed as the one in view had its first round");
    } finally {
      s.core.close();
    }
  }
  {
    const { s } = await behindInView(false);
    try {
      await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 50, 10);
      assert.ok(s.core.inner.stations.link(S2), "the one in view done: dialed after OTHER_WORKSPACE_DELAY_MS alone");
    } finally {
      s.core.close();
    }
  }
  {
    const { s, ui } = await behindInView(true);
    try {
      await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 1_000, 10);
      assert.equal(s.core.inner.stations.link(S2), undefined);
      call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws2" });
      await s.host.time.pass(10, 10);
      assert.ok(s.core.inner.stations.link(S2), "switched to: dialed at once");
    } finally {
      s.core.close();
    }
  }
});

test("a read of a person's lock as their account is known asks a station waiting behind the workspace in view once it is dialed, not dialing it first", async () => {
  const { s, asked, link } = await behindInView(true);
  try {
    const sub = s.core.inner.workspaces.owner("ws2")!;
    let read: unknown = "unset";
    s.core.inner.runner.fork(Effect.map(personalStations(s.core.inner).read(sub, undefined, true), (c) => { read = c; }));
    await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 1_000, 10);
    assert.deepEqual(asked.filter((a) => a.startsWith(`${S2} `)), [], "nothing asked of it before it is dialed");
    assert.equal(read, "unset", "the read waits for it");
    link.catching = null;
    s.core.inner.stations.onChange(S, "link");
    await s.host.time.pass(3_000, 10);
    assert.ok(s.core.inner.stations.link(S2));
    assert.ok(asked.includes(`${S2} GET /lock/person`), `asked once dialed: ${asked.join()}`);
    assert.notEqual(read, "unset");
  } finally {
    s.core.close();
  }
});

test("after a wake, a workspace not in view opens its streams again behind the one in view; switched to meanwhile, at once", async () => {
  const { s, ui, asked, hold } = await behindInView(false);
  try {
    await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 1_000, 10);
    assert.ok(s.core.inner.stations.link(S2)?.state.state === "online", "dialed and up");
    // The network changes: every stream goes; the one in view's takes long to open again.
    hold.add(S);
    const opens = () => asked.filter((a) => a === `${S2} GET /events`).length;
    const before = opens();
    s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 0, true, false));
    await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS, 10);
    assert.equal(opens(), before, "waits behind the workspace in view");
    // Switched to: opened again at once, not OTHER_WORKSPACE_MOST_MS later.
    call(s.core, ui, 9, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(100, 10);
    assert.equal(opens(), before + 1, "switched to: its stream opens again at once");
  } finally {
    s.core.close();
  }
});

test("waiting behind the workspace in view does not hold back the person's lock read of a station in view as its link opens", async () => {
  const { s, asked } = await behindInView(true);
  try {
    const sub = s.core.inner.workspaces.owner("ws")!;
    // (as a station's link opens: adb.ts readGrants -> personal refresh of that station alone, `join`)
    let done = false;
    s.core.inner.runner.fork(Effect.ensuring(Effect.ignore(s.core.inner.adb.personal().refresh(sub, S, undefined, true)), Effect.sync(() => void (done = true))));
    await s.host.time.pass(500, 10);
    assert.ok(done, "answered while ws2 still waits to be dialed");
    assert.equal(s.core.inner.stations.link(S2), undefined, "ws2 still waiting");
    assert.deepEqual(asked.filter((a) => a.startsWith(`${S2} `)), []);
  } finally {
    s.core.close();
  }
});

test("a read of a person's lock of them all, a workspace of theirs waiting behind the one in view: the stations in view are read at once", async () => {
  const { s, asked, link } = await behindInView(true);
  try {
    const sub = s.core.inner.workspaces.owner("ws")!;
    assert.equal(s.core.inner.workspaces.owner("ws2"), sub, "one person's two workspaces");
    // (what each read of one station took: read through the person's lock, its chains taken there)
    const personal = s.core.inner.adb.personal();
    const refresh = personal.refresh.bind(personal);
    const readOf: string[] = [];
    personal.refresh = (who, at, within, join) => Effect.tap(refresh(who, at, within, join), () => Effect.sync(() => void (at !== undefined && readOf.push(at))));
    asked.length = 0;
    let read: unknown = "unset";
    s.core.inner.runner.fork(Effect.map(personalStations(s.core.inner).read(sub, undefined, true), (c) => { read = c; }));
    await s.host.time.pass(500, 10);
    assert.deepEqual(readOf, [S], "the station in view read and taken at once");
    assert.deepEqual(asked.filter((a) => a.startsWith(`${S2} `)), [], "the one waiting not dialed for it");
    assert.equal(read, "unset", "the read of them all waits for it");
    link.catching = null;
    s.core.inner.stations.onChange(S, "link");
    await s.host.time.pass(3_000, 10);
    assert.ok(asked.includes(`${S2} GET /lock/person`), `asked once dialed: ${asked.join()}`);
    assert.notEqual(read, "unset");
    assert.ok(asked.filter((a) => a === `${S} GET /lock/person`).length <= 1, `the station in view asked at most once: ${asked.join()}`);
  } finally {
    s.core.close();
  }
});
