import assert from "node:assert/strict";
import test from "node:test";
import { ulid } from "ulid";
import { harness } from "./harness.ts";
import {
  evaluateRelayQuarantine,
  QUARANTINE_GRACE_SEC,
  QUARANTINE_PROBE_MAX_AGE_SEC,
  QUARANTINE_SILENT_SEC,
  type RelayHealthSnapshot,
  type RelayQuarantineRow,
} from "../src/relay-registry.ts";
import type { ProbeLine } from "../src/probes.ts";

const OWN = "https://app.still.fail";
const DEAD = "https://203.0.113.10";
const LIVE = "https://203.0.113.20";
const OSAKA = "https://203.0.113.30";
const SILENT_OK = "https://203.0.113.40";
const ENTRY_DEAD = "https://203.0.113.11:8443";
const ENTRY_LIVE = "https://203.0.113.21:8443";

const probe = (over: Partial<ProbeLine> = {}): ProbeLine => ({
  probe_country: "CN",
  probe_region: "East",
  probe_city: "Shanghai",
  probe_asn: 4134,
  probe_network: "Chinanet",
  status: "finished",
  loss: 0,
  rtt_avg: 30,
  ...over,
});

const deadProbe = (): ProbeLine => ({
  probe_country: "CN",
  probe_region: "East",
  probe_city: "Shanghai",
  probe_asn: 4134,
  probe_network: "Chinanet",
  status: "finished",
  loss: 100,
});

test("evaluateRelayQuarantine only quarantines long-term disconnected relays, never regional packet loss", () => {
  const now = 1_700_000_000;
  const rows: RelayQuarantineRow[] = [
    { url: DEAD, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
    { url: LIVE, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
    // Regional loss (e.g. GCP Osaka): 99% CN loss but 1 reachable HK probe and/or active overseas load
    { url: OSAKA, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
    // Silent relay-load reporter but reachable on probes
    { url: SILENT_OK, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
  ];
  const health: RelayHealthSnapshot = {
    lastSampled: {
      [DEAD]: now - QUARANTINE_SILENT_SEC - 10,
      [LIVE]: now - 60,
      [OSAKA]: now - QUARANTINE_SILENT_SEC - 10, // even if load silent, partial probe reachability protects it
      [SILENT_OK]: null,
    },
    probes: {
      [DEAD]: { at: now - 300, lines: [deadProbe(), { ...deadProbe(), probe_country: "HK" }] },
      [LIVE]: { at: now - 300, lines: [probe()] },
      [OSAKA]: { at: now - 300, lines: [deadProbe(), probe({ probe_country: "HK", loss: 93.75, rtt_avg: 80 })] },
      [SILENT_OK]: { at: now - 300, lines: [probe({ loss: 0, rtt_avg: 25 })] },
    },
  };
  const changes = evaluateRelayQuarantine(OWN, rows, health, now);
  assert.deepEqual(changes, [{ url: DEAD, quarantined_at: now }]);
});

test("evaluateRelayQuarantine respects grace period, probe freshness, active load, and fail-open floor", () => {
  const now = 1_700_000_000;
  // Within grace period: not quarantined
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - QUARANTINE_GRACE_SEC + 10, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: now - 30 },
        probes: { [DEAD]: { at: now - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [],
  );

  // Stale probe (> QUARANTINE_PROBE_MAX_AGE_SEC): not quarantined
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: now - 30 },
        probes: { [DEAD]: { at: now - QUARANTINE_PROBE_MAX_AGE_SEC - 1, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [],
  );

  // Active load sample protects a relay even if all CN/HK probes fail (e.g. overseas-only relay)
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: OSAKA, target: null, added_at: now - 7200, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [OSAKA]: now - 120, [LIVE]: now - 30 },
        probes: { [OSAKA]: { at: now - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [],
  );

  // Fail-open safety floor: if every candidate relay would be quarantined simultaneously, quarantine none
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: null },
        probes: { [DEAD]: { at: now - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [deadProbe()] } },
      },
      now,
    ),
    [],
  );

  // Quarantined relay recovers immediately when either load sample is fresh OR a probe succeeds
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: now - 600 },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: now - 30 },
        probes: { [DEAD]: { at: now - 60, lines: [deadProbe(), probe({ probe_country: "HK" })] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [{ url: DEAD, quarantined_at: null }],
  );
});

test("cloud auto-quarantines dead relay, hides its entry, keeps admin view, and recovers on load or probe", async () => {
  const h = await harness();
  try {
    const tokens = { alice: await h.login("alice") };
    const alice = h.as(tokens.alice);
    const admin = (path: string, body: unknown) =>
      h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });

    assert.equal((await admin("/v1/admin/relays/put", { url: DEAD, name: "死节点" })).status, 200);
    assert.equal((await admin("/v1/admin/relays/put", { url: LIVE, name: "活节点" })).status, 200);
    assert.equal((await admin("/v1/admin/relays/put", { url: ENTRY_DEAD, name: "入口死", target: DEAD })).status, 200);
    assert.equal((await admin("/v1/admin/relays/put", { url: ENTRY_LIVE, name: "入口活", target: LIVE })).status, 200);

    // Enroll a station and verify it receives relay_entries & relay_entry_targets too
    const w = ((await (await alice("POST", "/v1/workspaces", { name: "Lab" })).json()) as { id: string }).id;
    const enrollToken = ((await (await alice("POST", `/v1/workspaces/${w}/enrollments`, { name: "s" })).json()) as { token: string }).token;
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const stationId = Buffer.from((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer).toString("hex");
    const sign = async (message: string) => Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message))).toString("hex");
    const enrolled = await h.fetch("/v1/stations/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: enrollToken, station: stationId, signature: await sign(`stillfail-station-enroll-v1:${h.origin}:${enrollToken}:${stationId}`), version: "0.5.0" }),
    });
    assert.equal(enrolled.status, 200);
    const enrollBody = (await enrolled.json()) as { relay_urls: string[]; relay_entries: string[]; relay_entry_targets: Record<string, string> };
    assert.deepEqual(enrollBody.relay_urls, [h.origin, DEAD, LIVE]);
    assert.deepEqual(enrollBody.relay_entries, [ENTRY_DEAD, ENTRY_LIVE]);
    assert.deepEqual(enrollBody.relay_entry_targets, { [ENTRY_DEAD]: DEAD, [ENTRY_LIVE]: LIVE });

    const ts = h.now();
    const wsResp = await h.fetch("/v1/stations/connect", {
      headers: { upgrade: "websocket", "x-stillfail-station": stationId, "x-stillfail-ts": String(ts), "x-stillfail-signature": await sign(`stillfail-station-connect-v1:${h.origin}:${stationId}:${ts}`) },
    });
    assert.equal(wsResp.status, 101);
    const ws = wsResp.webSocket!;
    const frames: any[] = [];
    ws.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
    ws.accept();
    await h.heard(ws);
    const lastState = () => frames.filter((f) => f.type === "state").at(-1);
    assert.deepEqual(lastState().relay_entries, [ENTRY_DEAD, ENTRY_LIVE]);

    // Advance past grace & silence threshold, keep LIVE reporting load, record dead probes for DEAD and healthy probes for LIVE.
    const dirs: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = dirs.get(dirs.idFromName("primary"));
    const loads: any = await h.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const load = loads.get(loads.idFromName("primary"));
    await dir.advanceClock(QUARANTINE_GRACE_SEC + 60);
    assert.equal((await h.fetch("/v1/relays/load", { method: "POST", headers: { "x-stillfail-relay": LIVE, "cf-connecting-ip": "203.0.113.20" }, body: "iroh_relay_accepts_total 5\n" })).status, 200);
    await load.recordProbes({ [DEAD]: [deadProbe()], [LIVE]: [probe()] });

    // Run cron at minute 10 (triggers reconcileRelayQuarantine)
    const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
    assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 10)) })).outcome, "ok");
    await h.settled();
    await h.heard(ws);

    const refreshAlice = async <T extends { refresh_token: string }>(current: T, requestId: string): Promise<T> => {
      const resp = await h.fetch("/v1/auth/refresh", {
        method: "POST",
        headers: { authorization: `Bearer ${current.refresh_token}`, "content-type": "application/json" },
        body: JSON.stringify({ request_id: requestId }),
      });
      assert.equal(resp.status, 200);
      return { ...current, ...((await resp.json()) as { access_token: string; refresh_token: string }) };
    };

    // Refresh after advancing clock past access-token TTL
    const fresh1 = await refreshAlice(tokens.alice, ulid());
    const alice1 = h.as(fresh1);
    const console1 = h.as(fresh1, "admin");

    // DEAD and ENTRY_DEAD are excluded from /v1/me and station state
    const meAfter = (await (await alice1("GET", "/v1/me")).json()) as { relay_urls: string[]; relay_entries: string[]; relay_entry_targets: Record<string, string> };
    assert.deepEqual(meAfter.relay_urls, [h.origin, LIVE]);
    assert.deepEqual(meAfter.relay_entries, [ENTRY_LIVE]);
    assert.deepEqual(meAfter.relay_entry_targets, { [ENTRY_LIVE]: LIVE });
    assert.deepEqual(lastState().relay_urls, [h.origin, LIVE]);
    assert.deepEqual(lastState().relay_entries, [ENTRY_LIVE]);

    // Admin console still sees DEAD with quarantined_at set
    const shown = (await (await console1("GET", "/v1/admin/relays")).json()) as any;
    assert.deepEqual(shown.relays.map((r: any) => r.url), [h.origin, DEAD, LIVE]);
    const deadRow = shown.registry.relays.find((r: any) => r.url === DEAD);
    assert.ok(typeof deadRow.quarantined_at === "number");

    // Recovery path 1: DEAD reports load -> immediately un-quarantined
    assert.equal((await h.fetch("/v1/relays/load", { method: "POST", headers: { "x-stillfail-relay": DEAD, "cf-connecting-ip": "203.0.113.10" }, body: "iroh_relay_accepts_total 2\n" })).status, 200);
    await h.settled();
    await h.heard(ws);
    const meRecovered = (await (await alice1("GET", "/v1/me")).json()) as { relay_urls: string[]; relay_entries: string[] };
    assert.deepEqual(meRecovered.relay_urls, [h.origin, DEAD, LIVE]);
    assert.deepEqual(meRecovered.relay_entries, [ENTRY_DEAD, ENTRY_LIVE]);
    assert.deepEqual(lastState().relay_urls, [h.origin, DEAD, LIVE]);

    // Re-quarantine DEAD, then verify recovery path 2: a reachable probe un-quarantines it
    await dir.advanceClock(QUARANTINE_SILENT_SEC + 60);
    const alice2 = h.as(await refreshAlice(fresh1, ulid()));
    assert.equal((await h.fetch("/v1/relays/load", { method: "POST", headers: { "x-stillfail-relay": LIVE, "cf-connecting-ip": "203.0.113.20" }, body: "iroh_relay_accepts_total 8\n" })).status, 200);
    await load.recordProbes({ [DEAD]: [deadProbe()], [LIVE]: [probe()] });
    assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 20)) })).outcome, "ok");
    await h.settled();
    assert.deepEqual(((await (await alice2("GET", "/v1/me")).json()) as any).relay_urls, [h.origin, LIVE]);

    await load.recordProbes({ [DEAD]: [deadProbe(), probe({ probe_country: "HK" })], [LIVE]: [probe()] });
    assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 40)) })).outcome, "ok");
    await h.settled();
    assert.deepEqual(((await (await alice2("GET", "/v1/me")).json()) as any).relay_urls, [h.origin, DEAD, LIVE]);
    ws.close();
  } finally {
    await h.close();
  }
});
