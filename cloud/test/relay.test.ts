import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { harness } from "./harness.ts";
import { TEST_CONNECTIONS } from "./relay-limit.ts";
import { relayCounters } from "../src/relay-metrics.ts";
import { relays } from "../src/relays.ts";

const upgrade = { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" };

test("native relay works without Google configuration or credentials", async () => {
  const h = await harness({ noGoogle: true });
  try {
    assert.equal((await h.fetch("/v1/auth/session")).status, 503);
    assert.equal((await h.fetch("/v1/admin/relay/restart", { method: "POST", headers: { authorization: "Bearer " + h.adminToken } })).status, 200);
    assert.equal((await h.fetch("/relay")).status, 426);
    assert.equal((await h.fetch("/relay", { method: "POST" })).status, 405);
    assert.equal((await h.fetchWorker("relay", "https://wrong.example/relay", { headers: upgrade })).status, 421);
    const response = await h.fetch("/relay", { headers: upgrade });
    assert.equal(response.status, 101);
    const socket = response.webSocket!;
    socket.accept();
    const echoed = new Promise<unknown>((resolve) => socket.addEventListener("message", (e) => resolve(e.data), { once: true }));
    socket.send(new Uint8Array([10, 20, 30]));
    assert.deepEqual(new Uint8Array((await echoed) as ArrayBuffer), new Uint8Array([10, 20, 30]));
    socket.close();
  } finally {
    await h.close();
  }
});

test("pending upgrades consume capacity before the backend replies", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    // Every upgrade the limit lets through held at the relay, so none has its answer when the last one asks.
    await relay.hold();
    const asked = Array.from({ length: TEST_CONNECTIONS + 1 }, () => h.fetch("/relay", { headers: upgrade }));
    await relay.arrived(TEST_CONNECTIONS);
    await relay.release();
    const responses = await Promise.all(asked);
    assert.equal(responses.filter((r) => r.status === 101).length, TEST_CONNECTIONS);
    assert.equal(responses.filter((r) => r.status === 429).length, 1);
    for (const response of responses) {
      response.webSocket?.accept();
      response.webSocket?.close();
    }
  } finally {
    await h.close();
  }
});

test("closed connections free capacity, counted by the relay process", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
    for (let i = 0; i < TEST_CONNECTIONS; i++) {
      const response = await h.fetch("/relay", { headers: upgrade });
      assert.equal(response.status, 101);
      response.webSocket!.accept();
      sockets.push(response.webSocket!);
    }
    assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    sockets[0].close();
    // Counted by the relay process once its side has closed too (not 100 ms later, on a guess).
    await relays.get(relays.idFromName("primary")).disconnected(1);
    const response = await h.fetch("/relay", { headers: upgrade });
    assert.equal(response.status, 101);
    response.webSocket!.accept();
    for (const socket of [...sockets.slice(1), response.webSocket!]) socket.close();
  } finally {
    await h.close();
  }
});

test("the relay parses iroh-relay's counters", () => {
  const text = "# HELP x\nrelayserver_bytes_sent_total 10\nrelayserver_bytes_recv_total 5\nrelayserver_send_packets_recv_total 3\nrelayserver_got_ping_total 1\nrelayserver_accepts_total 7\nrelayserver_disconnects_total 2\n";
  assert.deepEqual(relayCounters(text), { bytes: 10, frames: 4, accepts: 7, disconnects: 2 });
});

test("a Worker restart cannot reset the anonymous relay byte budget", async () => {
  const persist = await fs.mkdtemp(path.join(os.tmpdir(), "zork-relay-budget-"));
  let h = await harness({ noGoogle: true, persist });
  try {
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    await budgets.get(budgets.idFromName("primary")).exhaustBudget();
    await h.close();
    h = await harness({ noGoogle: true, persist });
    assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);
  } finally {
    await h.close();
    await fs.rm(persist, { recursive: true, force: true });
  }
});

test("a read of the relay's counters that fails does not count its traffic twice", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));
    const gib = 1024 ** 3;
    await budget.poll();
    await relay.carried(gib);
    await budget.poll();
    await relay.failReads();
    await budget.poll();
    await relay.carried(gib);
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, 2 * gib);
  } finally {
    await h.close();
  }
});

/// 2026-10-30: the budget counted 14.8 GB and 78.5M frames by 12:20 in Beijing, the relay's own counters some 650 MB, and
/// refused every connect after. Connects read the counters at once, the relay answering them in any order: an answer
/// older than one already counted looked like a process started again (its counters below those last seen), and all it
/// had counted since it started was added once more. One read at a time: those asked meanwhile take its answer.
test("a read of the relay's counters answered after a later one counts nothing twice", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));
    const mib = 1024 ** 2;
    await budget.poll();
    await relay.carried(100 * mib);
    await budget.poll();
    await relay.carried(10 * mib);
    // Asked first, answered last.
    await relay.slowRead();
    const late = budget.poll();
    while ((await relay.slowedReads()) === 0) await new Promise((r) => setTimeout(r, 5));
    await relay.carried(10 * mib);
    // Asked while the first is under way (it takes that one's answer, or reads again once it has: either counts once).
    const later = budget.poll();
    await relay.releaseRead();
    await Promise.all([late, later]);
    // Counted once, all of it by the next read.
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, 120 * mib);
  } finally {
    await h.close();
  }
});

/// 2026-10-30: the relay's process, up for days, had counted 14.8 GB and 78.5M frames in all; a day's count begun with
/// nothing seen yet (its counting changed, or a read taken for a process started again) added all of it, and every
/// connect was refused for the day. What the process counted before the budget first read it is not today's.
test("a budget that never read a relay up for days counts none of what it carried before", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));
    await relay.carried(20 * 1024 ** 3);
    const response = await h.fetch("/relay", { headers: upgrade });
    assert.equal(response.status, 101);
    response.webSocket!.accept();
    response.webSocket!.close();
    await relay.carried(1024 ** 2);
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, 1024 ** 2);
  } finally {
    await h.close();
  }
});

test("a day's budget counted before reads kept their place starts over", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    await budgets.get(budgets.idFromName("primary")).exhaustedBefore();
    const response = await h.fetch("/relay", { headers: upgrade });
    assert.equal(response.status, 101);
    response.webSocket!.accept();
    response.webSocket!.close();
  } finally {
    await h.close();
  }
});

test("bytes the relay received from clients do not spend the day's budget", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));
    const gib = 1024 ** 3;
    await budget.poll();
    await relay.received(20 * gib);
    await relay.carried(gib);
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, gib);
    const response = await h.fetch("/relay", { headers: upgrade });
    assert.equal(response.status, 101);
    response.webSocket!.accept();
    response.webSocket!.close();
  } finally {
    await h.close();
  }
});

/// 2026-11-20: counted both ways the budget ran out at 16:32 in Beijing with 4.92 GiB sent. Counting bytes sent alone,
/// the running process's count is below the one seen before: kept, that would look like a process started again.
test("a day counted both ways starts over, counting nothing the running relay sent before twice", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));
    const mib = 1024 ** 2;
    await relay.carried(10 * 1024 ** 3);
    await budget.exhaustedBefore(4);
    const response = await h.fetch("/relay", { headers: upgrade });
    assert.equal(response.status, 101);
    response.webSocket!.accept();
    response.webSocket!.close();
    await relay.carried(mib);
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, mib);
  } finally {
    await h.close();
  }
});

test("the relays handed out: the cloud's own first, then its list, each once; entries for a device alone", () => {
  const own = "https://app.still.fail";
  const r = (listed: { url: string; name?: string; target?: string }[]) => ({ own, listed: listed.map((l) => ({ url: l.url, name: l.name ?? "", target: l.target ?? null })) });
  assert.deepEqual(relays(r([])), { relay_url: own, relay_urls: [own], relay_names: {} });
  assert.deepEqual(relays(r([{ url: "https://39.105.157.122" }, { url: own }])), { relay_url: own, relay_urls: [own, "https://39.105.157.122"], relay_names: {} });
  // The entries: for a device, apart from the relays (one among them would put an endpoint on its relay twice); never
  // for a station.
  const entered = r([{ url: "https://39.105.157.122" }, { url: "https://39.105.157.122:8443", name: "北京转香港", target: own }]);
  assert.deepEqual(relays(entered), { relay_url: own, relay_urls: [own, "https://39.105.157.122"], relay_names: {} });
  assert.deepEqual(relays(entered, true).relay_entries, ["https://39.105.157.122:8443"]);
  assert.deepEqual(relays(entered, true).relay_entry_targets, { "https://39.105.157.122:8443": own });
  assert.deepEqual(relays(entered, true).relay_names, { "https://39.105.157.122:8443": "北京转香港" });
  assert.deepEqual(relays(r([]), true).relay_entries, []);
  // Named as the list says, only those handed out; the cloud's own too.
  assert.deepEqual(relays(r([{ url: own, name: "Cloudflare" }, { url: "https://39.105.157.122", name: "北京" }])).relay_names, { [own]: "Cloudflare", "https://39.105.157.122": "北京" });
});

test("a client's relay token (or one handed on) goes on to the relay process; its account's token does not", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = (typ: string) => `${b64({ alg: "EdDSA", typ })}.${b64({ sub: "ab".repeat(32), exp: 2_000_000_000 })}.${"A".repeat(86)}`;
    const relayToken = token("stillfail-relay+jwt");
    const open = async (headers: Record<string, string>, query = "") => {
      const response = await h.fetch(`/relay${query}`, { headers: { ...upgrade, ...headers } });
      assert.equal(response.status, 101);
      response.webSocket!.accept();
      response.webSocket!.close();
    };
    // One handed on by its endpoint to another of its own (zzj3720/iroh `iroh_relay::delegate`), the relay's to check.
    const handed = `${relayToken}~${"B".repeat(86)}`;
    await open({ authorization: `Bearer ${relayToken}` });
    await open({}, `?token=${relayToken}`);
    await open({}, `?token=${handed}`);
    await open({ authorization: `Bearer ${token("stillfail-member+jwt")}` });
    await open({ authorization: `Bearer ${token("stillfail-member+jwt")}~${"B".repeat(86)}` });
    await open({ authorization: `Bearer ${relayToken}~short` });
    await open({ authorization: "Bearer an-account-access-token" });
    await open({}, "?token=not-a-relay-token");
    assert.deepEqual(await relay.heardAuthorizations(), [`Bearer ${relayToken}`, `Bearer ${relayToken}`, `Bearer ${handed}`, null, null, null, null, null]);
  } finally {
    await h.close();
  }
});

test("relay-entrypoint configures iroh-relay's [limits.client.rx] table", async () => {
  const entrypoint = await fs.readFile(new URL("../relay-entrypoint.sh", import.meta.url), "utf8");
  assert.match(entrypoint, /^enable_quic_addr_discovery = false$/m);
  assert.match(entrypoint, /^\[limits\.client\.rx\]\nbytes_per_second = 4194304\nmax_burst_bytes = 8388608$/m);
});
