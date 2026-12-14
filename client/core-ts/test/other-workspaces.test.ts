// With `otherWorkspaces` off (设置 › 关于 › 同步所有 workspace), the device links only the stations of the workspaces
// its UIs show (sync.ts `#linksWorkspace`): one switched away from is let go, one switched to linked again, and turning
// the setting back on links every workspace's stations whatever is shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Queue } from "effect";
import { Core } from "../src/core.ts";
import { personStations, personalStations, read as readLock } from "../src/views/lock.ts";
import { t } from "../src/i18n.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { Status, base, started, stationHost, stationReplies } from "./station-fixture.ts";
import { OTHER_WORKSPACE_DELAY_MS, OTHER_WORKSPACE_MOST_MS } from "../src/station/link.ts";
import { HostWire } from "../src/station/wire.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { jsonResponse } from "../src/testing.ts";
import type { DuplexSocket, Host, WsFrame } from "../src/host.ts";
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

test("with otherWorkspaces off, a chat of another workspace opened links its station while shown", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined);
    // (opened from a link or a search of every workspace: the window still says the workspace it is on)
    call(s.core, ui, 3, "client.focus", { chat: { station: S, session: "k1" } });
    await s.host.time.pass(500, 10);
    assert.ok(s.core.inner.stations.link(S), "its station linked, or its execution history is never read");
    call(s.core, ui, 4, "client.focus", { chat: null });
    await s.host.time.pass(500, 10);
    assert.equal(s.core.inner.stations.link(S), undefined, "let go as the chat is");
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

// With otherWorkspaces off, an unreached workspace is not dialed: when Cloud cannot confirm (down/503), no lock is
// begun and the refusal names the unreached workspace; when Cloud confirms `entries: []`, genesis succeeds via Cloud CAS
// without dialing the hidden workspace.
test("with otherWorkspaces off, an unreached workspace refuses when Cloud is unavailable and succeeds via Cloud CAS when Cloud confirms empty", async () => {
  // 1. Cloud unavailable -> refuses with `core-misc.personal.unreached` naming `Acme`, without dialing `Acme`.
  {
    const s = await started({ ...base(), "GET /lock/person": { chains: [] }, "GET /v1/me/personal-lock": new Status(503, { error: "down" }) }, 0, undefined, (x) => {
      const at = Math.floor(x.host.nowMs() / 1000);
      x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at }] };
      x.cloud.more = [{ id: "w2", name: "Beta", stations: [{ id: "st2", name: "lab", online: true, last_seen: at }] }];
    });
    const ui = s.core.connect();
    try {
      call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
      call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "w2" });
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
      assert.equal(o?.error?.code, "personal_unknown", "not asked and Cloud down: no lock begun");
      assert.equal(o?.error?.message, t("core-misc.personal.unreached", { workspaces: "Acme" }));
      assert.equal(personal.standing(sub), "none", "no lock begun");
      assert.equal(s.core.inner.stations.link(S), undefined, "the workspace not in view is not dialed for it");
      assert.equal(dialed.length, 1, "only the in-view workspace station was asked");
    } finally {
      s.core.close();
    }
  }
  // 2. Cloud confirms `entries: []` -> succeeds via Cloud CAS without dialing `Acme`.
  {
    const s = await started({ ...base(), "GET /lock/person": { chains: [] }, "GET /v1/me/personal-lock": { entries: [] }, "POST /v1/me/personal-lock": { entries: [] } }, 0, undefined, (x) => {
      x.host.appKeys = true;
      const at = Math.floor(x.host.nowMs() / 1000);
      x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at }] };
      x.cloud.more = [{ id: "w2", name: "Beta", stations: [{ id: "st2", name: "lab", online: true, last_seen: at }] }];
    });
    const ui = s.core.connect();
    try {
      call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
      call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "w2" });
      await s.host.time.pass(500, 10);
      assert.equal(s.core.inner.stations.link(S), undefined);
      const sub = s.core.inner.workspaces.owner("ws")!;
      const personal = s.core.inner.adb.personal();
      let out: { error?: { code: string; message: string } } | null = null;
      s.core.inner.runner.fork(Effect.match(personal.open(sub, "why"), { onSuccess: () => void (out = {}), onFailure: (e) => void (out = { error: { code: e.code, message: e.message } }) }));
      await s.host.time.passUntil(20_000, () => out !== null);
      const o = out as { error?: { code: string; message: string } } | null;
      assert.equal(o?.error, undefined, `unexpected error: ${JSON.stringify(o?.error)}`);
      assert.equal(personal.standing(sub), "member", "begun via Cloud CAS without dialing unreached workspace");
    } finally {
      s.core.close();
    }
  }
});

// Where a linked station asked did not answer AND Cloud is unavailable beside an unreached workspace, the refusal names
// the unanswered linked station (`Acme (studio)`), not the step of syncing every workspace.
test("with otherWorkspaces off, a station asked not answering beside a workspace not in view and Cloud down: refusal names unanswered station", async () => {
  const s = await started({ ...base(), "GET /lock/person": { chains: [] }, "GET /v1/me/personal-lock": new Status(503, { error: "down" }) }, 0, (host) => {
    const wire = new HostWire(host);
    return {
      request: (station, head, body, wrote, guard) =>
        station.toString() === S && head.path.includes("/lock/person") ? Effect.never : wire.request(station, head, body, wrote, guard),
    };
  }, (x) => {
    const at = Math.floor(x.host.nowMs() / 1000);
    x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: false, last_seen: at }, { id: "st_up", name: "online-box", online: true, last_seen: at }] };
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
    assert.equal(o?.message, t("core-misc.personal.unknownStations", { stations: "Acme (studio)" }));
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

test("with otherWorkspaces off, Cloud startup/reconnect and events sync only linked workspaces and lazily fetch on switch", async () => {
  const more = ["ws2", "ws3", "ws4", "ws5", "ws6"].map((id) => ({ id, name: id.toUpperCase(), stations: [] }));
  const s = await started(base(), 0, undefined, (x) => {
    x.cloud.more = more;
    x.host.store("device/prefs", { device: { otherWorkspaces: "off", workspace: "ws" } });
  });
  const ui = s.core.connect();
  const wsGets = (since: number) =>
    s.host.requests
      .slice(since)
      .filter((r) => r.method === "GET" && /\/v1\/workspaces\/[^/]+$/.test(r.url))
      .map((r) => r.url.slice(r.url.lastIndexOf("/") + 1));
  const fbGets = (since: number) =>
    s.host.requests
      .slice(since)
      .filter((r) => r.method === "GET" && /\/v1\/workspaces\/[^/]+\/feedback$/.test(r.url))
      .map((r) => r.url.split("/v1/workspaces/")[1]!.split("/")[0]!);
  try {
    // 1. Cold start with otherWorkspaces="off" & workspace="ws": only `ws` fetched, never ws2..ws6.
    assert.deepEqual(wsGets(0), ["ws"], "startup fetches only the active workspace view");
    assert.deepEqual(fbGets(0), ["ws"], "startup fetches only the active workspace feedback");

    // 2. Cold-workspace cloud events (non-patchable workspace change + feedback) fire 0 HTTP while unlinked.
    const beforeEvents = s.host.requests.length;
    const sock = s.host.sockets.at(-1)!;
    sock.send(JSON.stringify({ type: "workspace", id: "ws2" }));
    sock.send(JSON.stringify({ type: "feedback", workspace: "ws2" }));
    await s.host.time.pass(500, 10);
    assert.deepEqual(wsGets(beforeEvents), [], "unlinked workspace event triggers 0 HTTP");
    assert.deepEqual(fbGets(beforeEvents), [], "unlinked feedback event triggers 0 HTTP");

    // 3. Switching focus to ws2 fetches ws2 view + feedback lazily ONCE.
    const beforeSwitch = s.host.requests.length;
    call(s.core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(wsGets(beforeSwitch), ["ws2"], "switching to cold workspace fetches its view once");
    assert.deepEqual(fbGets(beforeSwitch), ["ws2"], "switching to cold workspace fetches its feedback once");

    // 4. Repeat focus inside ws2 and switching back to clean ws trigger 0 Cloud HTTP requests.
    const beforeRepeat = s.host.requests.length;
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    call(s.core, ui, 3, "client.focus", { visible: false, focused: false, workspace: "ws2" });
    call(s.core, ui, 4, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(wsGets(beforeRepeat), [], "repeat focus and returning to fresh workspace make 0 view requests");
    assert.deepEqual(fbGets(beforeRepeat), [], "repeat focus and returning to fresh workspace make 0 feedback requests");

    // 5. Reconnect on events socket refreshes ONLY active `ws` and dirties ws2 so a later switch fetches ws2 once.
    const beforeReconnect = s.host.requests.length;
    sock.end();
    await s.host.time.pass(5_000, 50);
    assert.deepEqual(wsGets(beforeReconnect), ["ws"], "reconnect refreshes only active workspace view");
    assert.deepEqual(fbGets(beforeReconnect), ["ws"], "reconnect refreshes only active workspace feedback");

    const beforePostReconnectSwitch = s.host.requests.length;
    call(s.core, ui, 5, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(wsGets(beforePostReconnectSwitch), ["ws2"], "post-reconnect switch lazily refreshes ws2 once");
    assert.deepEqual(fbGets(beforePostReconnectSwitch), ["ws2"], "post-reconnect switch lazily refreshes ws2 feedback once");

    // 6. Turning otherWorkspaces back on catches up the remaining cold workspaces.
    const beforeOn = s.host.requests.length;
    call(s.core, ui, 6, "prefs.set", { otherWorkspaces: null });
    await s.host.time.pass(500, 10);
    assert.deepEqual(wsGets(beforeOn).sort(), ["ws3", "ws4", "ws5", "ws6"], "enabling otherWorkspaces syncs remaining cold workspaces");
    assert.deepEqual(fbGets(beforeOn).sort(), ["ws3", "ws4", "ws5", "ws6"], "enabling otherWorkspaces syncs remaining cold feedback");
  } finally {
    s.core.close();
  }
});

test("with otherWorkspaces off, Hub hello, client.stations and connector probes scope to linked workspaces and reconcile on switch", async () => {
  const hubUrl = "ws://127.0.0.1:9001/v1/hub/ws";
  const hellos: string[][] = [];
  const stationQueries: string[] = [];
  const connectLists: string[] = [];
  let wire!: HubStationWire;
  const s = stationHost(base());
  s.cloud.me = {
    workspaces: [
      { id: "ws", name: "W", hub_url: hubUrl, hub_token: "tok" },
      { id: "ws2", name: "W2", hub_url: hubUrl, hub_token: "tok" },
      { id: "ws3", name: "W3", hub_url: hubUrl, hub_token: "tok" },
      { id: "ws-nohub", name: "W4" },
    ],
  };
  s.cloud.more = [
    { id: "ws2", name: "W2", stations: [] },
    { id: "ws3", name: "W3", stations: [] },
    { id: "ws-nohub", name: "W4", stations: [] },
  ];
  s.host.store("device/prefs", { device: { otherWorkspaces: "off", workspace: "ws" } });
  (s.host as Host).websocketDuplex = () =>
    Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const say = (frame: object) => { Queue.offerUnsafe(inbox, JSON.stringify(frame)); };
      say({ type: "challenge", nonce: "n1" });
      const sock: DuplexSocket = {
        take: Queue.take(inbox),
        send: (raw: WsFrame) => Effect.sync(() => {
          if (typeof raw !== "string") return;
          const frame = JSON.parse(raw);
          if (frame.type === "hello") {
            hellos.push([...frame.workspaces]);
            say({ type: "welcome", caps: ["streams-v1", "connectors"] });
          } else if (frame.type === "client.stations") {
            stationQueries.push(frame.workspace);
            say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
          } else if (frame.type === "connect.list") {
            connectLists.push(frame.workspace);
            say({ type: "connect.list.ok", id: frame.id, connects: [] });
          }
        }),
      };
      yield* Effect.addFinalizer(() => Effect.sync(() => { Queue.offerUnsafe(inbox, null); }));
      return sock;
    });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => {
      wire = new HubStationWire(new HostWire(s.host), {
        host: s.host,
        runner: inner.runner,
        pqKey: makeClientHubPqKey(new Uint8Array(32)),
        hubFor: (ws) => inner.cloudSync.workspaceHub(ws),
        workspacesForUrl: (url) => inner.cloudSync.workspacesForHubUrl(url).filter((ws) => inner.stations.linksWorkspace(ws)),
        connectorsChanged: (ws, available) => inner.hubConnectors?.changed(ws, available),
      });
      return wire;
    },
  });
  await s.host.time.pass(500, 10);
  const ui = core.connect();
  try {
    // 1. Startup with ws active: Hub hello & client.stations & connect.list cover ONLY `ws`.
    assert.deepEqual(hellos, [["ws"]], "Hub hello includes only linked workspace");
    assert.deepEqual(stationQueries, ["ws"], "Hub queries stations only for linked workspace");
    assert.deepEqual(connectLists, ["ws"], "Hub connectors probe only linked workspace");

    // 2. Switching to ws2 trims ws and reconnects Hub scoped to ws2 alone.
    call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(500, 10);
    assert.deepEqual(hellos.at(-1), ["ws2"], "Hub hello updates to ws2 alone after switch");
    assert.deepEqual(stationQueries, ["ws", "ws2"], "Hub queries stations for ws2 only");
    assert.deepEqual(connectLists, ["ws", "ws2"], "Hub connectors probe ws2 only");

    // 3. Repeat focus on ws2 does not reconnect Hub or re-query stations.
    const dialsBefore = wire.linkStats().dials;
    call(core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(500, 10);
    assert.equal(wire.linkStats().dials, dialsBefore, "repeat focus on same workspace keeps Hub link open");

    // 3b. Requests or probes for unlinked ws3 sharing the same Hub URL must NOT tear down ws2's shared link
    // or expand hello.workspaces (matching Pion where unlinked workspaces have no Hub route).
    const hellosBeforeUnlinked = hellos.length;
    const unlinkedOnline = await Effect.runPromise(wire.hubOnline(StationAddr.parse("ws3/s3")));
    assert.equal(unlinkedOnline, false, "unlinked workspace is not reported Hub-online");
    const reqsBeforeUnlinked = s.host.requests.length;
    const unlinkedReq = await Effect.runPromise(Effect.result(Effect.scoped(
      wire.request(StationAddr.parse("ws3/s3"), { method: "GET", path: "/health", headers: [] }, new Uint8Array()),
    )));
    assert.equal(unlinkedReq._tag, "Success", "unlinked workspace falls back to inner HostWire instead of opening Hub");
    assert.ok(
      s.host.requests.slice(reqsBeforeUnlinked).some((r) => r.url.includes("/health")),
      "unlinked workspace request went directly to inner wire",
    );
    wire.reconcileWorkspaces();
    await s.host.time.pass(500, 10);
    assert.equal(wire.linkStats().dials, dialsBefore, "unlinked Hub request must not close/redial active Hub link");
    assert.equal(hellos.length, hellosBeforeUnlinked, "unlinked Hub request must not expand hello.workspaces");

    // 4. Switching to a workspace with no Hub closes the shared Hub link cleanly.
    call(core, ui, 3, "client.focus", { visible: true, focused: true, workspace: "ws-nohub" });
    await s.host.time.pass(500, 10);
    assert.equal(wire.linkStats().links, 0, "Hub link closes when no linked workspace uses it");
  } finally {
    wire.closeAll();
    core.close();
  }
});

test("with otherWorkspaces off, failed lazy workspace fetch is not spammed by unrelated reconcile() until re-linked", async () => {
  const s = stationHost(base());
  s.cloud.me = {
    workspaces: [
      { id: "ws", name: "W" },
      { id: "ws2", name: "W2" },
    ],
  };
  s.cloud.more = [{ id: "ws2", name: "W2", stations: [] }];
  s.host.store("device/prefs", { device: { otherWorkspaces: "off", workspace: "ws" } });
  let failWs2 = true;
  const orig = s.host.fetch.bind(s.host);
  s.host.fetch = (req) => Effect.map(orig(req), (res) =>
    failWs2 && req.method === "GET" && req.url.endsWith("/v1/workspaces/ws2")
      ? jsonResponse(500, { error: "err" })
      : res);
  const core = await Core.create(s.host, { clock: s.host.time.clock });
  await s.host.time.pass(500, 10);
  const ui = core.connect();
  const ws2Gets = () => s.host.requests.filter((r) => r.method === "GET" && r.url.endsWith("/v1/workspaces/ws2")).length;
  try {
    assert.equal(ws2Gets(), 0, "cold ws2 not fetched at startup");

    // Switch to ws2: fails with 500 once.
    call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(500, 10);
    assert.equal(ws2Gets(), 1, "switching to ws2 attempts fetch once");

    // Unrelated reconcile() calls while ws2 remains linked must not spam retries without backoff.
    core.inner.stations.reconcile();
    core.inner.stations.reconcile();
    await s.host.time.pass(500, 10);
    assert.equal(ws2Gets(), 1, "unrelated reconcile() does not retry failed workspace fetch");

    // Switching out to ws clears the attempt guard so switching back into ws2 retries cleanly.
    failWs2 = false;
    call(core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(200, 10);
    call(core, ui, 3, "client.focus", { visible: true, focused: true, workspace: "ws2" });
    await s.host.time.pass(500, 10);
    assert.equal(ws2Gets(), 2, "switching out and back into ws2 retries fetch cleanly");
  } finally {
    core.close();
  }
});
