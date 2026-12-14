import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { HostWire } from "../src/station/wire.ts";
import { answers, apply, call, subscribe, v } from "./helpers.ts";
import { base, chatsOf, started, stationReplies, status, threadView } from "./station-fixture.ts";

test("successive chat renames reach the station in the order chosen", async () => {
  const first = Deferred.makeUnsafe<void>();
  let delay = true;
  let title = "Original";
  const writes: string[] = [];
  const { host, core } = await started({ ...base(), "GET /threads": [{ ...threadView(7, 3), title }] }, 0, (host) => {
    const wire = new HostWire(host);
    return {
      request: (station, head, body) => Effect.suspend(() => {
        if (head.method === "PUT" && head.path.endsWith("/threads/7/title") && delay) {
          delay = false;
          // A slow request has not reached the station; a later stream can otherwise overtake it.
          return Effect.andThen(Deferred.await(first), wire.request(station, head, body));
        }
        return wire.request(station, head, body);
      }),
    };
  });
  stationReplies(host, (req) => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    if (req.method === "PUT" && path === "/threads/7/title") {
      title = JSON.parse(new TextDecoder().decode(req.body!)).title;
      writes.push(title);
      return { ...threadView(7, 3), title };
    }
    if (req.method === "GET" && path === "/threads?archived=0") return [{ ...threadView(7, 3), title }];
    return undefined;
  });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chats", scope: "ws" });
  const rowTitle = () => v(values, 1).days.flatMap((d: { items: { title: string }[] }) => d.items)[0].title;
  try {
    await host.settle();
    call(core, ui, 2, "chat.rename", { station: "ws/st", session: "k1", thread: 7, title: "First" });
    await host.settle();
    apply(host, values);
    assert.equal(rowTitle(), "First", "the first rename is visible while its request is delayed");
    call(core, ui, 3, "chat.rename", { station: "ws/st", session: "k1", thread: 7, title: "Latest" });
    await host.settle();
    apply(host, values);
    assert.equal(rowTitle(), "Latest", "the second rename is visible without waiting for the first");
    Deferred.doneUnsafe(first, Effect.void);
    await host.settle();
    apply(host, values);
    assert.equal(title, "Latest", "the station must retain the last title the person chose");
    assert.deepEqual(writes, ["First", "Latest"]);
    assert.equal(rowTitle(), "Latest");
  } finally {
    Deferred.doneUnsafe(first, Effect.void);
    core.close();
  }
});

async function rig(refuseFirst = false) {
  const titles = new Map([[7, "Original"], [8, "Other"]]);
  const writes: string[] = [];
  const rows = () => [...titles].map(([thread, title]) => ({ id: `k${thread - 6}`, session: `k${thread - 6}`, thread, title }));
  const { host, core } = await started({ ...base(), ...chatsOf(rows()) });
  stationReplies(host, (req) => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    const match = /^\/threads\/(\d+)\/(title|muted)$/.exec(path);
    if (req.method === "PUT" && match) {
      const n = Number(match[1]);
      const body = JSON.parse(new TextDecoder().decode(req.body!));
      writes.push(`${n}/${match[2]}/${body[match[2]!]}`);
      if (body.title === "First" && refuseFirst) return status(400, { error: "refused" });
      if (match[2] === "muted") return { ok: true, muted: body.muted };
      titles.set(n, body.title);
      return { ...threadView(n, 3), title: body.title, sessions: [{ thread: n, session: `k${n - 6}`, connect: "ember", joinedAt: 1 }] };
    }
    const listed = chatsOf(rows());
    if (req.method === "GET" && `GET ${path}` in listed) return listed[`GET ${path}`];
    return undefined;
  });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  const answers = new Map<number, { ok?: unknown; error?: unknown }>();
  subscribe(core, ui, 1, { topic: "chats", scope: "ws" });
  const flush = async () => {
    await host.settle();
    for (const [, message] of host.emitted) {
      const m = message as { id: number; ok?: unknown; error?: unknown };
      if ("ok" in m || "error" in m) answers.set(m.id, m);
    }
    apply(host, values);
  };
  await flush();
  return {
    host, core, titles, writes, answers, flush,
    rename: (id: number, thread: number, title: string) => call(core, ui, id, "chat.rename", { station: "ws/st", session: `k${thread - 6}`, thread, title }),
    mute: (id: number, muted: boolean) => call(core, ui, id, "chat.mute", { station: "ws/st", thread: 7, muted }),
    row: (thread: number) => v(values, 1).days.flatMap((d: { items: { thread: number; title: string }[] }) => d.items).find((r: { thread: number }) => r.thread === thread),
  };
}

test("the earlier rename's answer does not roll back the later local title", async () => {
  const r = await rig();
  const first = r.host.hold("/threads/7/title");
  let second = () => {};
  try {
    r.rename(2, 7, "First");
    await r.flush();
    second = r.host.hold("/threads/7/title");
    r.rename(3, 7, "Latest");
    await r.flush();
    assert.equal(r.row(7).title, "Latest");
    first();
    await r.flush();
    assert.ok(r.answers.has(2));
    assert.ok(!r.answers.has(3), "the later answer is still held");
    assert.equal(r.row(7).title, "Latest", "the first answer cannot replace the newer choice");
    second();
    await r.flush();
    assert.equal(r.row(7).title, "Latest");
    assert.equal(r.titles.get(7), "Latest");
  } finally {
    first();
    second();
    r.core.close();
  }
});

test("a failed rename releases the next choice without rolling it back", async () => {
  const r = await rig(true);
  const first = r.host.hold("/threads/7/title");
  try {
    r.rename(2, 7, "First");
    await r.flush();
    r.rename(3, 7, "Latest");
    await r.flush();
    assert.equal(r.row(7).title, "Latest");
    first();
    await r.flush();
    assert.ok(r.answers.get(2)?.error);
    assert.ok(r.answers.get(3)?.ok);
    assert.equal(r.titles.get(7), "Latest");
    assert.equal(r.row(7).title, "Latest");
    assert.deepEqual(r.writes, ["7/title/First", "7/title/Latest"]);
  } finally {
    first();
    r.core.close();
  }
});

test("a pending title write does not delay another chat or a different field", async () => {
  const r = await rig();
  const first = r.host.hold("/threads/7/title");
  try {
    r.rename(2, 7, "First");
    await r.flush();
    r.rename(3, 8, "Other latest");
    r.mute(4, true);
    await r.flush();
    assert.ok(!r.answers.has(2));
    assert.ok(r.answers.get(3)?.ok);
    assert.ok(r.answers.get(4)?.ok);
    assert.equal(r.titles.get(8), "Other latest");
    assert.equal(r.row(8).title, "Other latest");
    assert.deepEqual(r.answers.get(4)?.ok, { ok: true, muted: true });
    assert.deepEqual(r.writes, ["7/title/First", "8/title/Other latest", "7/muted/true"]);
  } finally {
    first();
    r.core.close();
  }
});

test("pin and unpin keep their order even though they use different HTTP methods", async () => {
  const first = Deferred.makeUnsafe<void>();
  let delay = true;
  let pinned = false;
  const writes: string[] = [];
  const { host, core } = await started(base(), 0, (host) => {
    const wire = new HostWire(host);
    return {
      request: (station, head, body) => Effect.suspend(() => {
        if (head.method === "PUT" && head.path.endsWith("/sessions/k1/pin") && delay) {
          delay = false;
          return Effect.andThen(Deferred.await(first), wire.request(station, head, body));
        }
        return wire.request(station, head, body);
      }),
    };
  });
  stationReplies(host, (req) => {
    if (!req.url.endsWith("/sessions/k1/pin")) return undefined;
    writes.push(req.method);
    pinned = req.method === "PUT";
    return { ok: true };
  });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chats", scope: "ws" });
  const pin = (id: number, on: boolean) => call(core, ui, id, "chat.pin", { station: "ws/st", session: "k1", pinned: on });
  try {
    pin(2, true);
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1).days[0].items[0].pinned, true);
    pin(3, false);
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1).days[0].items[0].pinned, false);
    Deferred.doneUnsafe(first, Effect.void);
    await host.settle();
    assert.equal(pinned, false, "the final unpin must remain on the station");
    assert.deepEqual(writes, ["PUT", "DELETE"]);
  } finally {
    Deferred.doneUnsafe(first, Effect.void);
    core.close();
  }
});

test("rapid_profile_disabledModels_toggles_coalesce_without_blocking_or_flickering", async () => {
  const { host, core } = await started();
  const baseProfile = {
    id: "p1",
    runtime: "claude",
    models: ["m1", "m2", "m3"],
    disabledModels: [] as string[],
    check: { state: "ok", detail: "", checkedAt: 1, models: ["m1", "m2", "m3"] },
  };
  const overviewOf = (disabled: string[]) => ({
    station: { name: "Home", profileDisabledModels: true },
    profiles: [{ ...baseProfile, models: ["m1", "m2", "m3"].filter((m) => !disabled.includes(m)), disabledModels: disabled }],
    connects: [],
    runtimes: [],
  });
  core.inner.data.set({ topic: "overview", station: "ws/st" }, overviewOf([]));
  const first = Deferred.makeUnsafe<void>();
  let held = true;
  const sent: Array<Record<string, unknown>> = [];
  const raw = core.inner.stations.requests.call.bind(core.inner.stations.requests);
  core.inner.stations.requests.call = ((addr, method, path, body, opts) => {
    if (method === "PUT" && path === "/profiles/p1" && held) {
      held = false;
      return Effect.andThen(Deferred.await(first), raw(addr, method, path, body, opts));
    }
    return raw(addr, method, path, body, opts);
  }) as typeof raw;
  stationReplies(host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/profiles/p1")) return undefined;
    const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) as Record<string, unknown> : {};
    sent.push(body);
    const dis = Array.isArray(body.disabledModels) ? body.disabledModels.filter((x): x is string => typeof x === "string") : [];
    return overviewOf(dis);
  });
  const ui = core.connect();
  const putModels = (id: number, disabledModels: string[]) =>
    call(core, ui, id, "profile.put", { station: "ws/st", id: "p1", input: { disabledModels } });
  try {
    host.takeEmitted();
    // First toggle starts in flight; second and third arrive while the first is still held.
    putModels(10, ["m1"]);
    await host.settle();
    assert.deepEqual((core.inner.data.shown({ topic: "overview", station: "ws/st" }) as { profiles: Array<Record<string, unknown>> }).profiles[0]!.disabledModels, ["m1"]);

    putModels(11, ["m1", "m2"]);
    putModels(12, ["m1", "m2", "m3"]);
    await host.settle();
    // Optimistic state reflects the latest toggle immediately with zero errors.
    const shownMid = (core.inner.data.shown({ topic: "overview", station: "ws/st" }) as { profiles: Array<Record<string, unknown>> }).profiles[0]!;
    assert.deepEqual(shownMid.disabledModels, ["m1", "m2", "m3"]);
    assert.deepEqual(shownMid.models, []);
    assert.deepEqual(sent, [], "first PUT is still held; coalesced follow-up has not raced ahead");

    // Release the first PUT: both the first write and a single coalesced follow-up complete in order.
    Deferred.doneUnsafe(first, Effect.void);
    await host.settle();
    const emitted = host.takeEmitted();
    for (const id of [10, 11, 12]) {
      const reply = answers(emitted, id);
      assert.ok(reply && "ok" in reply, `call ${id} should succeed, got: ${JSON.stringify(reply)}`);
    }
    assert.deepEqual(sent, [{ disabledModels: ["m1"] }, { disabledModels: ["m1", "m2", "m3"] }]);
    const shownEnd = (core.inner.data.shown({ topic: "overview", station: "ws/st" }) as { profiles: Array<Record<string, unknown>> }).profiles[0]!;
    assert.deepEqual(shownEnd.disabledModels, ["m1", "m2", "m3"]);
    assert.equal(shownEnd.modelsSaving, undefined);
  } finally {
    Deferred.doneUnsafe(first, Effect.void);
    core.close();
  }
});

test("failed_profile_disabledModels_toggle_rolls_back_optimistic_state", async () => {
  const { host, core } = await started();
  core.inner.data.set({ topic: "overview", station: "ws/st" }, {
    station: { name: "Home", profileDisabledModels: true },
    profiles: [{
      id: "p1",
      runtime: "claude",
      models: ["m1", "m2"],
      disabledModels: [],
      check: { state: "ok", detail: "", checkedAt: 1, models: ["m1", "m2"] },
    }],
    connects: [],
    runtimes: [],
  });
  stationReplies(host, (req) => {
    if (req.method === "PUT" && req.url.endsWith("/profiles/p1")) return status(500, { error: "boom" });
    return undefined;
  });
  const ui = core.connect();
  try {
    host.takeEmitted();
    call(core, ui, 20, "profile.put", { station: "ws/st", id: "p1", input: { disabledModels: ["m1"] } });
    await host.settle();
    const reply = answers(host.takeEmitted(), 20);
    assert.ok(reply && "error" in reply, `expected error reply, got: ${JSON.stringify(reply)}`);
    const shown = (core.inner.data.shown({ topic: "overview", station: "ws/st" }) as { profiles: Array<Record<string, unknown>> }).profiles[0]!;
    assert.deepEqual(shown.disabledModels, []);
    assert.deepEqual(shown.models, ["m1", "m2"]);
    assert.equal(shown.modelsSaving, undefined);
  } finally {
    core.close();
  }
});

test("failed_profile_models_write_stops_showing_while_a_later_one_is_pending", async () => {
  const { host, core } = await started();
  const profileOf = (named: string[], disabled: string[]) => ({
    id: "p1",
    runtime: "claude",
    models: ["m1", "m2", ...named].filter((m) => !disabled.includes(m)),
    named,
    disabledModels: disabled,
    check: { state: "ok", detail: "", checkedAt: 1, models: ["m1", "m2"] },
  });
  const overviewOf = (named: string[], disabled: string[]) => ({
    station: { name: "Home", profileDisabledModels: true },
    profiles: [profileOf(named, disabled)],
    connects: [],
    runtimes: [],
  });
  core.inner.data.set({ topic: "overview", station: "ws/st" }, overviewOf(["m3"], []));
  const gates = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
  let puts = 0;
  const raw = core.inner.stations.requests.call.bind(core.inner.stations.requests);
  core.inner.stations.requests.call = ((addr, method, path, body, opts) => {
    if (method === "PUT" && path === "/profiles/p1" && puts < gates.length) {
      const gate = gates[puts++]!;
      return Effect.andThen(Deferred.await(gate), raw(addr, method, path, body, opts));
    }
    return raw(addr, method, path, body, opts);
  }) as typeof raw;
  stationReplies(host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/profiles/p1")) return undefined;
    const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) as Record<string, unknown> : {};
    if (Array.isArray(body.disabledModels)) return status(500, { error: "boom" });
    return overviewOf(Array.isArray(body.models) ? body.models as string[] : ["m3"], []);
  });
  const ui = core.connect();
  const shown = () => (core.inner.data.shown({ topic: "overview", station: "ws/st" }) as { profiles: Array<Record<string, unknown>> }).profiles[0]!;
  try {
    host.takeEmitted();
    call(core, ui, 30, "profile.put", { station: "ws/st", id: "p1", input: { disabledModels: ["m1"] } });
    await host.settle();
    call(core, ui, 31, "profile.put", { station: "ws/st", id: "p1", input: { models: [] } });
    await host.settle();
    assert.deepEqual(shown().disabledModels, ["m1"]);
    assert.deepEqual(shown().named, []);

    // The first write fails while the second still waits: only the second's change stays shown.
    Deferred.doneUnsafe(gates[0]!, Effect.void);
    await host.settle();
    const first = answers(host.takeEmitted(), 30);
    assert.ok(first && "error" in first, `expected error reply, got: ${JSON.stringify(first)}`);
    assert.deepEqual(shown().disabledModels, [], "the failed write's m1 is no longer shown");
    assert.deepEqual(shown().named, []);
    assert.deepEqual(shown().modelsSaving, ["m3"]);

    Deferred.doneUnsafe(gates[1]!, Effect.void);
    await host.settle();
    const second = answers(host.takeEmitted(), 31);
    assert.ok(second && "ok" in second, `expected ok reply, got: ${JSON.stringify(second)}`);
    assert.deepEqual(shown().named, []);
    assert.equal(shown().modelsSaving, undefined);
  } finally {
    for (const g of gates) Deferred.doneUnsafe(g, Effect.void);
    core.close();
  }
});

test("profile deltas coalesce independently behind a failed write and rebase on the latest overview", async () => {
  const first = Deferred.makeUnsafe<void>();
  let count = 0;
  const sent: unknown[] = [];
  const overviewOf = (named: string[], disabledModels: string[]) => ({
    ...(base()["GET /overview"] as Record<string, unknown>), profileModelDelta: true, profileDisabledModels: true,
    profiles: [{ id: "p1", runtime: "claude", models: ["m1", "m2", ...named].filter((m) => !disabledModels.includes(m)), named, disabledModels, check: { models: ["m1", "m2"] } }],
  });
  const { host, core } = await started({ ...base(), "GET /overview": overviewOf([], []) }, 0, (host) => {
    const wire = new HostWire(host);
    return {
      request: (station, head, body) => head.method === "PUT" && head.path.endsWith("/profiles/p1") && count++ === 0
        ? Effect.andThen(Deferred.await(first), wire.request(station, head, body))
        : wire.request(station, head, body),
    };
  });
  stationReplies(host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/profiles/p1")) return undefined;
    sent.push(JSON.parse(new TextDecoder().decode(req.body!)));
    return sent.length === 1 ? status(500, { error: "first request refused" }) : overviewOf(["Custom/m3"], ["m2", "m3"]);
  });
  const ui = core.connect();
  const put = (id: number, input: unknown) => call(core, ui, id, "profile.put", { station: "ws/st", id: "p1", input });
  const shown = () => core.inner.data.overviewProfile("ws/st", "p1") as { named: string[]; disabledModels: string[] };
  try {
    put(10, { disableModels: ["m1"] });
    await host.settle();
    put(11, { addModels: ["Custom/m3"] });
    put(12, { disableModels: ["m3", "m2"] });
    put(13, { enableModels: ["MODEL/m2"] });
    await host.settle();
    core.inner.data.set({ topic: "overview", station: "ws/st" }, overviewOf([], ["m2"]));
    // The pending enable of m2 wins over other devices until the station receives the second batch.
    assert.deepEqual(shown().named, ["Custom/m3"]);
    assert.deepEqual(shown().disabledModels, ["m1", "m3"]);
    put(14, { disableModels: ["m2"] });
    await host.settle();
    assert.deepEqual(sent, []);
    Deferred.doneUnsafe(first, Effect.void);
    await host.settle();
    assert.deepEqual(sent, [
      { disableModels: ["m1"] },
      { addModels: ["Custom/m3"], disableModels: ["m3", "m2"] },
    ]);
    assert.deepEqual(shown().named, ["Custom/m3"]);
    assert.deepEqual(shown().disabledModels, ["m2", "m3"]);
    const emitted = host.takeEmitted();
    assert.ok("error" in answers(emitted, 10)!);
    for (const id of [11, 12, 13, 14]) assert.ok("ok" in answers(emitted, id)!);
  } finally {
    Deferred.doneUnsafe(first, Effect.void);
    await core.close();
  }
});

test("an old station receives a compatible replacement up to 200 models and no oversized PUT", async () => {
  const disabled = Array.from({ length: 199 }, (_, i) => "old-model-" + i);
  const overviewOf = (disabledModels: string[]) => ({
    ...(base()["GET /overview"] as Record<string, unknown>), profileDisabledModels: true,
    profiles: [{ id: "p1", runtime: "claude", models: [], disabledModels }],
  });
  const { host, core } = await started({ ...base(), "GET /overview": overviewOf(disabled) });
  const sent: unknown[] = [];
  stationReplies(host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/profiles/p1")) return undefined;
    sent.push(JSON.parse(new TextDecoder().decode(req.body!)));
    return overviewOf([...disabled, "new-model"]);
  });
  const ui = core.connect();
  try {
    call(core, ui, 1, "profile.put", { station: "ws/st", id: "p1", input: { disableModels: ["new-model"] } });
    await host.settle();
    assert.deepEqual(sent, [{ disabledModels: [...disabled, "new-model"].sort() }]);
    call(core, ui, 2, "profile.put", { station: "ws/st", id: "p1", input: { disableModels: ["another-model"] } });
    await host.settle();
    assert.equal(sent.length, 1);
    assert.ok("error" in answers(host.takeEmitted(), 2)!);
  } finally {
    await core.close();
  }
});

test("allowlist edits show concrete IDs while a write is held", async () => {
  const first = Deferred.makeUnsafe<void>();
  const own = "openai/shared-model";
  const other = "groq/shared-model";
  const sent: unknown[] = [];
  let held = false;
  const overview = {
    ...(base()["GET /overview"] as Record<string, unknown>),
    profileModelPolicy: true,
    profileModelDelta: true,
    profiles: [{ id: "p1", runtime: "claude", modelPolicy: "allowlist", models: [own, other], named: [other], check: { models: [own, other] } }],
  };
  const { host, core } = await started({ ...base(), "GET /overview": overview }, 0, (host) => {
    const wire = new HostWire(host);
    return {
      request: (station, head, body) => {
        if (head.method !== "PUT" || !head.path.endsWith("/profiles/p1") || held) return wire.request(station, head, body);
        held = true;
        return Effect.andThen(Deferred.await(first), wire.request(station, head, body));
      },
    };
  });
  const ui = core.connect();
  stationReplies(host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/profiles/p1")) return undefined;
    sent.push(JSON.parse(new TextDecoder().decode(req.body!)));
    return sent.length === 1 ? status(500, { error: "first request refused" }) : overview;
  });
  const put = (id: number, patch: object) => call(core, ui, id, "profile.put", {
    station: "ws/st", id: "p1", input: { expectedPolicy: "allowlist", ...patch },
  });
  const shown = () => core.inner.data.overviewProfile("ws/st", "p1") as { models: string[]; disabledModels: string[] };
  try {
    put(1, { disableModels: [own] });
    await host.settle();
    assert.equal(held, true);
    assert.deepEqual(shown().models, [other]);
    put(2, { enableModels: [other] });
    put(3, { removeModels: [" GROQ/SHARED-MODEL "] });
    await host.settle();
    assert.deepEqual(shown().models, []);
    assert.deepEqual(shown().disabledModels, [own, other]);
    Deferred.doneUnsafe(first, Effect.void);
    await host.settle();
    assert.deepEqual(sent, [
      { expectedPolicy: "allowlist", disableModels: [own] },
      { expectedPolicy: "allowlist", removeModels: ["GROQ/SHARED-MODEL"] },
    ]);
  } finally {
    Deferred.doneUnsafe(first, Effect.void);
    await core.close();
  }
});
