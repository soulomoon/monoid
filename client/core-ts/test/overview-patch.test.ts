// Incremental top-level `overview-patch` events: in-flight RETOLD replay over GET /overview, single fallback GET when
// no base overview is held, overlay preservation, and selective profilePace refreshes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { count, subscribe } from "./helpers.ts";
import { run } from "./run.ts";
import { base, overview, started } from "./station-fixture.ts";

const ST = "ws/st";

test("in-flight overview-patch events replay in order over GET /overview via RETOLD", async () => {
  const answers = base();
  const initialOverview = {
    ...overview,
    counts: { sessions: 5, running: 0, warm: 5 },
    profiles: [{ id: "p1", name: "alpha" }],
    disk: { freeBytes: 50_000, totalBytes: 100_000 },
    processes: [{ pgid: 7, runtime: "claude", rssMb: 100 }],
    interrupted: { count: 1 },
  };
  answers["GET /overview"] = initialOverview;
  const s = await started(answers);
  try {
    // Hold the next GET /overview during a fresh snapshot and deliver two patches while it is in flight.
    const release = s.host.hold("/admin/api/overview");
    s.core.inner.stations.snapshot(ST);
    await s.host.settle();

    s.push(
      "overview-patch",
      {
        set: {
          counts: { sessions: 5, running: 2, warm: 3 },
          processes: [{ pgid: 7, runtime: "claude", rssMb: 180 }],
          interrupted: { count: 3 },
        },
      },
      "abcdef.10",
    );
    s.push(
      "overview-patch",
      {
        set: {
          counts: { sessions: 5, running: 1, warm: 4 },
          processes: [{ pgid: 7, runtime: "claude", rssMb: 240 }],
          disk: null,
        },
        del: ["interrupted"],
      },
      "abcdef.11",
    );
    await s.host.settle();

    release();
    await s.host.settle();
    await run(s.core.inner.data.written);

    const got = s.core.inner.data.get({ topic: "overview", station: ST }) as Record<string, unknown>;
    const expected = {
      ...initialOverview,
      counts: { sessions: 5, running: 1, warm: 4 },
      processes: [{ pgid: 7, runtime: "claude", rssMb: 240 }],
      disk: null,
    };
    delete (expected as Record<string, unknown>).interrupted;
    assert.deepEqual(got, expected);
    assert.equal(Object.prototype.hasOwnProperty.call(got, "interrupted"), false);
  } finally {
    s.core.close();
  }
});

test("receiving consecutive overview-patch events with no base overview triggers only one fallback GET /overview", async () => {
  const answers = base();
  const baseOv = {
    ...overview,
    counts: { sessions: 2, running: 0, warm: 2 },
    profiles: [{ id: "p1", name: "alpha" }],
  };
  answers["GET /overview"] = baseOv;
  const s = await started(answers);
  try {
    // Drop the stored overview so the client has no local baseline.
    s.core.inner.data.of(ST)!.dropStationDoc(ST, "overview", null);
    assert.equal(s.core.inner.data.get({ topic: "overview", station: ST }), undefined);

    const before = count(s.host, "/admin/api/overview");
    const release = s.host.hold("/admin/api/overview");

    // Push three consecutive patches before the fallback GET /overview resolves.
    s.push("overview-patch", { set: { counts: { sessions: 2, running: 1, warm: 1 } } }, "abcdef.20");
    await s.host.settle();
    s.push("overview-patch", { set: { counts: { sessions: 2, running: 2, warm: 0 } } }, "abcdef.21");
    await s.host.settle();
    s.push("overview-patch", { set: { counts: { sessions: 3, running: 1, warm: 2 } } }, "abcdef.22");
    await s.host.settle();

    assert.equal(count(s.host, "/admin/api/overview") - before, 1, "consecutive patches without baseline trigger only a single GET /overview");

    release();
    await s.host.settle();
    await run(s.core.inner.data.written);

    const got = s.core.inner.data.get({ topic: "overview", station: ST }) as Record<string, any>;
    assert.deepEqual(got.counts, { sessions: 3, running: 1, warm: 2 });
    assert.deepEqual(got.profiles, baseOv.profiles);
  } finally {
    s.core.close();
  }
});

test("overview-patch merges onto raw overview without baking optimistic model overlays into SQLite", async () => {
  const answers = base();
  answers["GET /overview"] = {
    ...overview,
    counts: { sessions: 1, running: 0, warm: 1 },
    profiles: [{ id: "p1", name: "alpha", named: ["m1"], models: ["m1"] }],
  };
  const s = await started(answers);
  try {
    s.core.inner.data.beginModels(ST, "p1", ["m1", "m2"]);
    s.push("overview-patch", { set: { counts: { sessions: 1, running: 1, warm: 0 } } }, "abcdef.25");
    await s.host.settle();
    await run(s.core.inner.data.written);

    // Persisted raw overview updated counts without persisting optimistic modelsSaving/m2 overlay.
    const raw = s.core.inner.data.get({ topic: "overview", station: ST }) as Record<string, any>;
    assert.deepEqual(raw.counts, { sessions: 1, running: 1, warm: 0 });
    assert.deepEqual(raw.profiles[0].named, ["m1"]);
    assert.equal(raw.profiles[0].modelsSaving, undefined);

    // Shown overview still renders the live optimistic overlay on top of the patched counts.
    const shown = s.core.inner.data.shared({ topic: "overview", station: ST }) as Record<string, any>;
    assert.deepEqual(shown.counts, { sessions: 1, running: 1, warm: 0 });
    assert.deepEqual(shown.profiles[0].named, ["m1", "m2"]);
    assert.deepEqual(shown.profiles[0].modelsSaving, ["m2"]);
  } finally {
    s.core.close();
  }
});

test("overview-patch refreshes profilePace only when profiles are touched", async () => {
  const answers = base();
  answers["GET /profiles/pace"] = { nowAt: 1000, profiles: {} };
  const s = await started(answers);
  try {
    subscribe(s.core, 1, 1, { topic: "profilePace", station: ST });
    await s.host.settle();
    const paceReqs = () => s.host.requests.filter((r) => r.method === "GET" && r.url.includes("/admin/api/profiles/pace")).length;
    const before = paceReqs();

    // Counts-only patch must not trigger a profilePace refresh.
    s.push("overview-patch", { set: { counts: { sessions: 1, running: 1, warm: 0 } } }, "abcdef.30");
    await s.host.settle();
    assert.equal(paceReqs(), before, "counts-only overview-patch does not re-read /profiles/pace");

    // Patch touching profiles refreshes profilePace.
    s.push("overview-patch", { set: { profiles: [{ id: "p2", name: "beta" }] } }, "abcdef.31");
    await s.host.settle();
    assert.equal(paceReqs(), before + 1, "profiles overview-patch refreshes /profiles/pace");

    s.core.receive(1, { kind: "unsubscribe", id: 1, unsubscribe: true });
  } finally {
    s.core.close();
  }
});

test("an overview-patch telling only what is held writes nothing; one that changes something writes it", async () => {
  const answers = base();
  const held = { ...overview, counts: { sessions: 2, running: 0, warm: 2 }, disk: { freeBytes: 50_000, totalBytes: 100_000 }, processes: [{ pgid: 7, runtime: "claude", rssMb: 100 }] };
  answers["GET /overview"] = held;
  const s = await started(answers);
  try {
    await s.host.settle();
    await run(s.core.inner.data.written);
    const data = s.core.inner.data;
    const set = data.set.bind(data);
    let writes = 0;
    data.set = (topic, value, confirmed, changed) => {
      if (topic.topic === "overview") writes++;
      return set(topic, value, confirmed, changed);
    };
    // (the station's raw machine, disk and processes as every patch carries them, as held; a key gone that is gone)
    s.push("overview-patch", { set: { disk: { freeBytes: 50_000, totalBytes: 100_000 }, processes: [{ pgid: 7, runtime: "claude", rssMb: 100 }] }, del: ["interrupted"] }, "abcdef.20");
    await s.host.settle();
    assert.equal(writes, 0, "nothing written");
    s.push("overview-patch", { set: { disk: { freeBytes: 40_000, totalBytes: 100_000 }, processes: [{ pgid: 7, runtime: "claude", rssMb: 100 }] } }, "abcdef.21");
    await s.host.settle();
    await run(data.written);
    assert.equal(writes, 0, "readings within the same band stay in memory");
    assert.deepEqual((data.get({ topic: "overview", station: ST }) as Record<string, unknown>).disk, { freeBytes: 40_000, totalBytes: 100_000 });
    s.push("overview-patch", { set: { counts: { sessions: 3, running: 1, warm: 2 } } }, "abcdef.22");
    await s.host.settle();
    await run(data.written);
    assert.equal(writes, 1);
    const after = data.get({ topic: "overview", station: ST }) as Record<string, unknown>;
    assert.deepEqual(after.counts, { sessions: 3, running: 1, warm: 2 });
    assert.deepEqual(after.disk, { freeBytes: 40_000, totalBytes: 100_000 });
  } finally {
    s.core.close();
  }
});

test("profilesPatch keeps the supplied and stored profile snapshots intact on success and failure", async () => {
  const s = await started(base());
  try {
    const data = s.core.inner.data;
    const topic = { topic: "overview", station: ST } as const;
    const stored = () => (data.get(topic) as { profiles: unknown[] }).profiles;
    const profiles = Object.freeze([{ id: "a", v: 0 }, { id: "b" }, { id: "a", v: 1 }]);
    const set = [{ id: "a", v: 2 }, { id: "b", v: 3 }, { id: "a", v: 4 }];
    assert.equal(data.patchOverview(ST, { profiles }, null, { set }), true);
    assert.deepEqual(profiles, [{ id: "a", v: 0 }, { id: "b" }, { id: "a", v: 1 }]);
    const before = stored();
    assert.deepEqual(before, [set[2], set[1], profiles[2]]);
    for (const bad of [null, [], { id: "" }, { id: 1 }, { id: "unknown" }]) {
      assert.equal(data.patchOverview(ST, null, null, { set: [{ id: "b" }, bad] }), false);
      assert.deepEqual(stored(), before);
    }
    assert.equal(data.patchOverview(ST, { profiles }, ["profiles"], { set }), false);
    assert.equal(data.patchOverview(ST, null, null, { set: [{ id: "a", v: 5 }] }), true);
    assert.deepEqual(stored(), [{ id: "a", v: 5 }, set[1], profiles[2]]);
    assert.deepEqual(before, [set[2], set[1], profiles[2]]);
  } finally {
    s.core.close();
  }
});

test("profilesPatch updates matching profile in place, triggers profilePace, skips no-op writes, and fails open on unknown id", async () => {
  const answers = base();
  const initialOverview = {
    ...overview,
    counts: { sessions: 2, running: 0, warm: 2 },
    profiles: [
      { id: "p1", name: "alpha", quota: { state: "ok", windows: [{ usedPercent: 10 }] } },
      { id: "p2", name: "beta", quota: { state: "ok", windows: [{ usedPercent: 20 }] } },
    ],
  };
  answers["GET /overview"] = initialOverview;
  answers["GET /profiles/pace"] = { nowAt: 1000, profiles: {} };
  const s = await started(answers);
  try {
    subscribe(s.core, 1, 1, { topic: "profilePace", station: ST });
    await s.host.settle();
    await run(s.core.inner.data.written);

    const data = s.core.inner.data;
    const origSet = data.set.bind(data);
    let writes = 0;
    data.set = (topic, value, confirmed, changed) => {
      if (topic.topic === "overview") writes++;
      return origSet(topic, value, confirmed, changed);
    };
    const paceReqs = () => s.host.requests.filter((r) => r.method === "GET" && r.url.includes("/admin/api/profiles/pace")).length;
    const overviewReqs = () => count(s.host, "/admin/api/overview");
    const paceBefore = paceReqs();
    const ovBefore = overviewReqs();

    // 1. In-place single-profile patch updates p2 while keeping p1 intact and refreshes profilePace.
    s.push(
      "overview-patch",
      { profilesPatch: { set: [{ id: "p2", name: "beta", quota: { state: "ok", windows: [{ usedPercent: 45 }] } }] } },
      "abcdef.40",
    );
    await s.host.settle();
    await run(data.written);
    assert.equal(writes, 1);
    assert.equal(paceReqs(), paceBefore + 1, "profilesPatch triggers profilePace refresh");
    assert.equal(overviewReqs(), ovBefore, "valid profilesPatch does not trigger fallback GET /overview");
    const after = data.get({ topic: "overview", station: ST }) as Record<string, any>;
    assert.deepEqual(after.profiles, [
      { id: "p1", name: "alpha", quota: { state: "ok", windows: [{ usedPercent: 10 }] } },
      { id: "p2", name: "beta", quota: { state: "ok", windows: [{ usedPercent: 45 }] } },
    ]);

    // 2. Identical profilesPatch is a no-op and skips SQLite write.
    s.push(
      "overview-patch",
      { profilesPatch: { set: [{ id: "p2", name: "beta", quota: { state: "ok", windows: [{ usedPercent: 45 }] } }] } },
      "abcdef.41",
    );
    await s.host.settle();
    assert.equal(writes, 1, "no-op profilesPatch skips SQLite write");

    // 3. Unknown profile id fails open and triggers a fallback GET /overview.
    s.push(
      "overview-patch",
      { profilesPatch: { set: [{ id: "p-unknown", name: "ghost" }] } },
      "abcdef.42",
    );
    await s.host.settle();
    assert.equal(overviewReqs(), ovBefore + 1, "unknown id in profilesPatch must fail open with GET /overview");

    s.core.receive(1, { kind: "unsubscribe", id: 1, unsubscribe: true });
  } finally {
    s.core.close();
  }
});
