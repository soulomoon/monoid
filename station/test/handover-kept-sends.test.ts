// A message written under an idempotency key just before a handover is answered again, not written again, when the
// client retries it on the station that took over: the handover file carries the kept answer (`keptSends`) and
// `takeUp` gives it back to the new station's admin API before anything is asked of it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub, handoverFile, keptSendsFile, writeFileAtomic } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

const viewer = { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "w", device: "d" };

test("handOver carries keptSends and takeUp restores them: a retried keyed message is not written twice", async () => {
  const data = mkdtempSync(join(tmpdir(), "handover-kept-sends-"));
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  const station = (takenUp: Promise<void> = Promise.resolve()) => {
    const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
    const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
    hub.setJobs(jobs);
    const admin = new Admin(readers, { store, agents: { hub, jobs, takenUp } as any });
    hub.attachKeptSends(() => admin.keptSendsAll(), (sends) => admin.keepSends(sends));
    const ask = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r: Request = { method, path, query: [], headers, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer, lang: "en" };
      return admin.handle(r);
    };
    return { hub, jobs, ask, admin };
  };
  const rows = (thread: number) => (store.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND kind = 'message'").get(thread) as { n: number }).n;
  const first = station();
  let second: ReturnType<typeof station> | null = null;
  try {
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const before = rows(thread);
    const key = { "Idempotency-Key": "retry-across-handover-1" };
    const sent = await first.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    assert.equal(sent.status, 200, String(sent.body));
    assert.equal(rows(thread), before + 1, "written once on the first station");

    const handed = await first.hub.handOver();
    assert.equal(handed.keptSends?.length, 1, "the keyed write is carried");
    const onDisk = JSON.parse(readFileSync(handoverFile(data), "utf8"));
    assert.equal(onDisk.keptSends?.[0]?.key, "retry-across-handover-1");
    assert.equal(onDisk.keptSends?.[0]?.thread, thread, "under the thread's own id here");
    await first.jobs.shutdown();

    const takenUp = Promise.withResolvers<void>();
    second = station(takenUp.promise);
    const replay = second.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    const claim = second.admin.claimSay(viewer, `/threads/${thread}/messages`, key["Idempotency-Key"], "en");
    try {
      await second.hub.takeUp();
    } finally {
      takenUp.resolve();
    }
    assert.ok(!existsSync(handoverFile(data)), "taken");
    const again = await replay;
    assert.equal(again.status, sent.status);
    assert.deepEqual(Buffer.from(again.body as Buffer), Buffer.from(sent.body as Buffer), "the first answer given again");
    const fromReader = await claim;
    assert.ok("kept" in fromReader, "the reader gets the first answer too");
    assert.deepEqual(fromReader.kept.body, sent.body);
    assert.equal(rows(thread), before + 1, "not written a second time after the handover");

    // A different key is a new write.
    const other = await second.ask("POST", `/threads/${thread}/messages`, { text: "another" }, { "Idempotency-Key": "retry-across-handover-2" });
    assert.equal(other.status, 200);
    assert.equal(rows(thread), before + 2);
  } finally {
    await first.hub.shutdown().catch(() => {});
    if (second !== null) {
      await second.hub.shutdown();
      await second.jobs.shutdown();
    }
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("handOver failing after the actors' snapshots never thaws back to serving: turns stay held, no file, runners left", async () => {
  const data = mkdtempSync(join(tmpdir(), "handover-kept-sends-fail-"));
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  const driver = new FakeDriver("claude");
  let detached = 0;
  driver.detach = () => void detached++;
  const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [driver], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
  const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
  hub.setJobs(jobs);
  const admin = new Admin(readers, { store, agents: { hub, jobs } as any });
  hub.attachKeptSends(() => { throw new Error("kept sends could not be exported"); }, (sends) => admin.keepSends(sends));
  try {
    const made = await admin.handle({ method: "POST", path: "/sessions", query: [], headers: {}, body: Buffer.from(JSON.stringify({ runtime: "claude" })), viewer, lang: "en" });
    assert.equal(made.status, 200, String(made.body));
    const error = await hub.handOver().then(() => null, (e: Error) => e.message);
    assert.equal(error, "kept sends could not be exported");
    assert.ok(hub.holds("drain"), "turns stay held: the actors are closed by their snapshots and are not thawed back");
    assert.ok(detached > 0, "the runners are let go of for the next station to take up cold");
    assert.ok(!existsSync(handoverFile(data)), "nothing written");
  } finally {
    await hub.shutdown().catch(() => {});
    await jobs.shutdown();
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

/// Two stations on one data directory: each with its hub, jobs and admin API wired as in production (`attachKeptSends`).
const pair = (data: string) => {
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  const station = () => {
    const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
    const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
    hub.setJobs(jobs);
    const admin = new Admin(readers, { store, agents: { hub, jobs } as any });
    hub.attachKeptSends(() => admin.keptSendsAll(), (sends) => admin.keepSends(sends));
    const ask = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r: Request = { method, path, query: [], headers, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer, lang: "en" };
      return admin.handle(r);
    };
    return { hub, jobs, ask };
  };
  const rows = (thread: number) => (store.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND kind = 'message'").get(thread) as { n: number }).n;
  return { station, rows, close: () => { readers.close(); store.close(); } };
};

const tmps = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".tmp"));

test("the kept sends stand in their own file: a successor that sets the snapshot aside still answers a retry once", async () => {
  const data = mkdtempSync(join(tmpdir(), "handover-kept-sends-own-"));
  const p = pair(data);
  const first = p.station();
  let second: ReturnType<typeof p.station> | null = null;
  try {
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const before = p.rows(thread);
    const key = { "Idempotency-Key": "retry-oversized-1" };
    const sent = await first.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    assert.equal(sent.status, 200, String(sent.body));
    await first.hub.handOver();
    const own = JSON.parse(readFileSync(keptSendsFile(data), "utf8"));
    assert.equal(own.keptSends?.[0]?.key, "retry-oversized-1", "published apart from the snapshot");
    assert.deepEqual(tmps(join(data, "run")), [], "no temporary file left");
    await first.jobs.shutdown();
    // What a Pion successor does with a snapshot over its cap: set it aside and take the sessions up cold.
    renameSync(handoverFile(data), `${handoverFile(data)}.oversized`);
    second = p.station();
    await second.hub.takeUp();
    assert.ok(!existsSync(keptSendsFile(data)), "taken");
    const again = await second.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    assert.equal(again.status, sent.status);
    assert.deepEqual(Buffer.from(again.body as Buffer), Buffer.from(sent.body as Buffer), "the first answer given again");
    assert.equal(p.rows(thread), before + 1, "written once");
  } finally {
    await first.hub.shutdown().catch(() => {});
    if (second !== null) {
      await second.hub.shutdown();
      await second.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("writeFileAtomic leaves the file whole or absent: a write cut halfway, a failed sync or rename leaves no file and no temporary one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handover-atomic-"));
  try {
    const file = join(dir, "handover.json");
    const text = JSON.stringify({ sessions: [{ key: "chat:a", pad: "x".repeat(4096) }] });
    // A disk error after half the bytes reached the temporary file.
    const cutWrite = {
      open: (async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        return new Proxy(handle, {
          get(target, prop) {
            if (prop === "writeFile") {
              return async (data: string) => {
                await target.write(data.slice(0, data.length / 2));
                throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
              };
            }
            const v = Reflect.get(target, prop);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      }) as typeof open,
      rename,
      rm,
    };
    await assert.rejects(writeFileAtomic(file, text, cutWrite), /ENOSPC/);
    assert.ok(!existsSync(file), "no partial handover.json");
    assert.deepEqual(tmps(dir), [], "the temporary file is removed");
    // The sync fails.
    const badSync = {
      open: (async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        return new Proxy(handle, {
          get(target, prop) {
            if (prop === "sync") return async () => { throw new Error("EIO: sync failed"); };
            const v = Reflect.get(target, prop);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      }) as typeof open,
      rename,
      rm,
    };
    await assert.rejects(writeFileAtomic(file, text, badSync), /EIO/);
    assert.ok(!existsSync(file) && tmps(dir).length === 0, "nothing published, nothing left");
    // Publishing fails (the target is a directory): the old target stays, the temporary file goes.
    mkdirSync(file);
    writeFileSync(join(file, "keep"), "");
    await assert.rejects(writeFileAtomic(file, text));
    assert.ok(existsSync(join(file, "keep")) && tmps(dir).length === 0, "target untouched, nothing left");
    rmSync(file, { recursive: true, force: true });
    // Open fails with EEXIST: temporary file not owned by this call, so rm MUST NOT be invoked.
    let rmCalls = 0;
    const openFail = {
      open: (async () => { throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" }); }) as typeof open,
      rename,
      rm: (async (...args: Parameters<typeof rm>) => { rmCalls++; return rm(...args); }) as typeof rm,
    };
    await assert.rejects(writeFileAtomic(file, text, openFail), /EEXIST/);
    assert.equal(rmCalls, 0, "failed O_EXCL open never removes an unowned temp file");
    // And when all goes well the whole text is there.
    await writeFileAtomic(file, text);
    assert.equal(readFileSync(file, "utf8"), text);
    assert.deepEqual(tmps(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a handover whose snapshot was never published: the successor takes up cold at once and still answers the retry from the kept sends", async () => {
  const data = mkdtempSync(join(tmpdir(), "handover-kept-sends-cold-"));
  const p = pair(data);
  const first = p.station();
  let second: ReturnType<typeof p.station> | null = null;
  try {
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const before = p.rows(thread);
    const key = { "Idempotency-Key": "retry-unpublished-1" };
    const sent = await first.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    await first.hub.handOver();
    await first.jobs.shutdown();
    // As if publishing handover.json had failed (writeFileAtomic leaves none): only the kept sends were published.
    rmSync(handoverFile(data));
    second = p.station();
    await second.hub.takeUp();
    assert.ok(!existsSync(handoverFile(data)) && !existsSync(keptSendsFile(data)));
    const again = await second.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, key);
    assert.deepEqual(Buffer.from(again.body as Buffer), Buffer.from(sent.body as Buffer), "the first answer given again");
    assert.equal(p.rows(thread), before + 1, "written once");
  } finally {
    await first.hub.shutdown().catch(() => {});
    if (second !== null) {
      await second.hub.shutdown();
      await second.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});
