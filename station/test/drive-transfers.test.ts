// Copying into the drive (src/drive/transfers.ts, grants.ts, module.ts): within a station and from another one with
// what it granted, a name already there replaced, kept beside or skipped, a move letting the originals go, a transfer
// that failed taken up where it was, and a grant read only as it was given.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Drive, DriveError } from "../src/drive/drive.ts";
import { covers, sign, verify, type Granted } from "../src/drive/grants.ts";
import { driveForPeer, peerSource } from "../src/drive/module.ts";
import { free, shown, type Source, type Transfer, Transfers } from "../src/drive/transfers.ts";
import { Refused, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { routes as transferRoutes } from "../src/api/routes/transfers.ts";
import type { Request } from "../src/api/request.ts";
import { timeFiles } from "../src/ops/file-waits.ts";
import { given } from "./hub-fakes.ts";

/// A station's drive over a folder of its own: `root` pinned, deleted things to the place's own trash.
function station(name: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `transfers-${name}-`)));
  const root = join(base, "root");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  mkdirSync(data, { recursive: true });
  const config = { drive: { roots: [root] } } as any;
  const drive = new Drive({ config: () => config, protect: () => [data], home: base });
  return { base, root, data, drive };
}

const KEY = Buffer.alloc(32, 7);
let clock = 1_000_000;
const now = () => clock;

/// Transfers into `to`, reading another station's drive (`peers`, by id) as the bus would: its own handler, with the
/// workspace the request names.
function transfersInto(to: ReturnType<typeof station>, peers: Record<string, { drive: Drive; key: Buffer }> = {}, told: Transfer[] = []) {
  const ask = async (id: string, request: any) => {
    const p = peers[id];
    if (!p) throw new Error("no such station");
    return driveForPeer(p.drive, p.key, JSON.parse(JSON.stringify(request)), request.workspace, now());
  };
  return new Transfers({ dir: join(to.data, "drive-transfers"), driveFor: () => to.drive, remote: (t) => peerSource(ask, t), now, changed: (t) => told.push(structuredClone(t)) });
}

const spec = (over: Partial<Parameters<Transfers["start"]>[0]> & { from: Transfer["from"]; to: Transfer["to"] }) => ({
  by: "a@x", workspace: "ws", home: true, anywhere: true, move: false, conflicts: {}, ...over,
});

const grantOf = (s: ReturnType<typeof station>, g: Partial<Granted>) =>
  sign(KEY, { v: 1, workspace: "ws", home: true, by: "a@x", anywhere: true, root: s.root, path: "", names: [], move: false, expires: now() + 1000, ...g });

test("within a station: files and folders copied, what is there already kept beside, replaced or skipped", async () => {
  const s = station("one");
  mkdirSync(join(s.root, "src", "deep"), { recursive: true });
  writeFileSync(join(s.root, "src", "a.txt"), "a");
  writeFileSync(join(s.root, "src", "deep", "b.txt"), "bb");
  writeFileSync(join(s.root, "src", "empty.txt"), "");
  mkdirSync(join(s.root, "dst"));
  writeFileSync(join(s.root, "dst", "a.txt"), "old");
  const transfers = transfersInto(s);
  const t = transfers.start(spec({ from: { station: null, root: s.root, path: "src", names: ["deep", "a.txt", "empty.txt"] }, to: { root: s.root, path: "dst" }, conflicts: { "a.txt": "keep" } }));
  await transfers.idle();
  const done = transfers.get(t.id)!;
  assert.equal(done.state, "done", done.error);
  assert.equal(readFileSync(join(s.root, "dst", "deep", "b.txt"), "utf8"), "bb");
  assert.equal(readFileSync(join(s.root, "dst", "a.txt"), "utf8"), "old");
  assert.equal(readFileSync(join(s.root, "dst", "a 2.txt"), "utf8"), "a");
  assert.equal(readFileSync(join(s.root, "dst", "empty.txt"), "utf8"), "");
  assert.equal(done.total, 3);
  assert.equal(done.copied, 3);
  // The originals stay (a copy).
  assert.equal(readFileSync(join(s.root, "src", "a.txt"), "utf8"), "a");

  const replaced = transfers.start(spec({ from: { station: null, root: s.root, path: "src", names: ["a.txt", "deep"] }, to: { root: s.root, path: "dst" }, conflicts: { "a.txt": "replace", deep: "skip" } }));
  await transfers.idle();
  assert.equal(transfers.get(replaced.id)!.state, "done");
  assert.equal(readFileSync(join(s.root, "dst", "a.txt"), "utf8"), "a");
  assert.deepEqual(transfers.get(replaced.id)!.items.map((i) => i.path), ["a.txt"]);

  // A name there that was not answered is not overwritten.
  const asked = transfers.start(spec({ from: { station: null, root: s.root, path: "src", names: ["a.txt"] }, to: { root: s.root, path: "dst" } }));
  await transfers.idle();
  assert.equal(transfers.get(asked.id)!.state, "failed");
  assert.match(transfers.get(asked.id)!.error!, /already/);
  assert.deepEqual(transfers.get(asked.id)!.errorCode, { key: "station.refused.drive.nameTaken", args: { name: "a.txt" } });
  // Kept with the transfer on disk, and cleared once it is taken up again.
  assert.deepEqual(JSON.parse(readFileSync(join(s.data, "drive-transfers", `${asked.id}.json`), "utf8")).errorCode, { key: "station.refused.drive.nameTaken", args: { name: "a.txt" } });
  transfers.retry("a@x", asked.id);
  assert.equal("errorCode" in transfers.get(asked.id)!, false);
  assert.equal("error" in transfers.get(asked.id)!, false);
});

for (const alias of [false, true]) test(`replacing a local source through ${alias ? "an aliased" : "the same"} root keeps the source`, async () => {
  const s = station("self-replace");
  writeFileSync(join(s.root, "note.txt"), "the only copy");
  const root = alias ? join(s.base, "alias") : s.root;
  if (alias) symlinkSync(s.root, root, process.platform === "win32" ? "junction" : "dir");
  const transfers = transfersInto(s);
  const t = transfers.start(spec({ from: { station: null, root: s.root, path: "", names: ["note.txt"] }, to: { root, path: "" }, conflicts: { "note.txt": "replace" } }));
  await transfers.idle();
  assert.equal(t.state, "failed");
  assert.equal(readFileSync(join(s.root, "note.txt"), "utf8"), "the only copy");
  assert.deepEqual(t.errorCode, { key: "station.refused.drive.wouldRemoveSource" });
});

for (const move of [false, true]) test(`a local ${move ? "move" : "copy"} into the source's child is refused before writing`, async () => {
  const s = station("into-self");
  mkdirSync(join(s.root, "project", "child"), { recursive: true });
  writeFileSync(join(s.root, "project", "note.txt"), "original");
  const transfers = transfersInto(s);
  const t = transfers.start(spec({ move, from: { station: null, root: s.root, path: "", names: ["project"] }, to: { root: s.root, path: "project/child" } }));
  await transfers.idle();
  assert.equal(t.state, "failed");
  assert.equal(readFileSync(join(s.root, "project", "note.txt"), "utf8"), "original");
  assert.equal(existsSync(join(s.root, "project", "child", "project")), false);
  assert.deepEqual(t.errorCode, { key: "station.refused.drive.intoItself" });
});

test("a replacement containing a later source is refused before replacing any destination", async () => {
  const s = station("replace-parent");
  mkdirSync(join(s.root, "folder", "folder"), { recursive: true });
  writeFileSync(join(s.root, "folder", "note.txt"), "new note");
  writeFileSync(join(s.root, "folder", "folder", "only.txt"), "only copy");
  writeFileSync(join(s.root, "note.txt"), "old note");
  const transfers = transfersInto(s);
  const t = transfers.start(spec({ from: { station: null, root: s.root, path: "folder", names: ["note.txt", "folder"] }, to: { root: s.root, path: "" }, conflicts: { "note.txt": "replace", folder: "replace" } }));
  await transfers.idle();
  assert.equal(t.state, "failed");
  assert.equal(readFileSync(join(s.root, "note.txt"), "utf8"), "old note", "an earlier destination was not trashed");
  assert.equal(readFileSync(join(s.root, "folder", "note.txt"), "utf8"), "new note");
  assert.equal(readFileSync(join(s.root, "folder", "folder", "only.txt"), "utf8"), "only copy");
  assert.deepEqual(t.errorCode, { key: "station.refused.drive.wouldRemoveSource" });
});

test("keeping both can still duplicate a local file in its own folder", async () => {
  const s = station("self-keep");
  writeFileSync(join(s.root, "note.txt"), "original");
  const transfers = transfersInto(s);
  const t = transfers.start(spec({ from: { station: null, root: s.root, path: "", names: ["note.txt"] }, to: { root: s.root, path: "" }, conflicts: { "note.txt": "keep" } }));
  await transfers.idle();
  assert.equal(t.state, "done", t.error);
  assert.equal(readFileSync(join(s.root, "note.txt"), "utf8"), "original");
  assert.equal(readFileSync(join(s.root, "note 2.txt"), "utf8"), "original");
});

test("from another station with its grant: read in parts, the originals let go once moved", async () => {
  const a = station("src");
  const b = station("dst");
  const big = Buffer.alloc(600 * 1024, 3);
  mkdirSync(join(a.root, "photos"));
  writeFileSync(join(a.root, "photos", "big.bin"), big);
  writeFileSync(join(a.root, "note.md"), "# hi");
  const told: Transfer[] = [];
  const transfers = transfersInto(b, { A: { drive: a.drive, key: KEY } }, told);
  const grant = grantOf(a, { names: ["photos", "note.md"], move: true });
  const t = transfers.start(spec({ move: true, from: { station: "A", grant, root: a.root, path: "", names: ["photos", "note.md"] }, to: { root: b.root, path: "" } }));
  await transfers.idle();
  const done = transfers.get(t.id)!;
  assert.equal(done.state, "done", done.error);
  assert.deepEqual(readFileSync(join(b.root, "photos", "big.bin")), big);
  assert.equal(readFileSync(join(b.root, "note.md"), "utf8"), "# hi");
  // Moved: gone from where they were (to that place's trash).
  assert.equal(existsSync(join(a.root, "photos")), false);
  assert.equal(existsSync(join(a.root, "note.md")), false);
  // Told as it went: walked, then copying, each file's end, done.
  assert.deepEqual([...new Set(told.map((x) => x.state))], ["queued", "walking", "copying", "done"]);
});

for (const remote of [false, true]) for (const move of [false, true]) test(`a ${remote ? "remote" : "local"} ${move ? "move" : "copy"} refuses an incomplete folder listing before replacing anything`, async () => {
  const a = station("truncated-src");
  const b = remote ? station("truncated-dst") : a;
  mkdirSync(join(a.root, "project", "deep"), { recursive: true });
  writeFileSync(join(a.root, "project", "deep", "shown.txt"), "shown");
  writeFileSync(join(a.root, "project", "deep", "unseen.txt"), "unseen");
  mkdirSync(join(b.root, "dst", "project"), { recursive: true });
  writeFileSync(join(b.root, "dst", "project", "old.txt"), "old");
  const list = a.drive.list.bind(a.drive);
  a.drive.list = async (...args) => {
    const got = await list(...args);
    // A folder beyond the listing limit: the transfer must not treat its first page as the whole folder.
    return args[1] === "project/deep" ? { ...got, entries: got.entries.filter((e) => e.name !== "unseen.txt"), truncated: true } : got;
  };
  const transfers = transfersInto(b, remote ? { A: { drive: a.drive, key: KEY } } : {});
  try {
    const t = transfers.start(spec({ move, from: { station: remote ? "A" : null, grant: remote ? grantOf(a, { names: ["project"], move }) : undefined, root: a.root, path: "", names: ["project"] }, to: { root: b.root, path: "dst" }, conflicts: { project: "replace" } }));
    await transfers.idle();
    assert.deepEqual({
      state: transfers.get(t.id)!.state,
      sourceShown: existsSync(join(a.root, "project", "deep", "shown.txt")),
      sourceUnseen: existsSync(join(a.root, "project", "deep", "unseen.txt")),
      destinationOld: existsSync(join(b.root, "dst", "project", "old.txt")),
      destinationShown: existsSync(join(b.root, "dst", "project", "deep", "shown.txt")),
    }, { state: "failed", sourceShown: true, sourceUnseen: true, destinationOld: true, destinationShown: false });
    assert.match(transfers.get(t.id)!.error!, /project\/deep.*too many entries/);
    assert.deepEqual(transfers.get(t.id)!.items, [], "a partial walk is not kept for retry");
    assert.deepEqual(transfers.get(t.id)!.errorCode, remote ? undefined : { key: "station.refused.drive.tooManyEntries", args: { path: "project/deep" } }, "another station's words lose their code on the way");
    a.drive.list = list;
    transfers.retry("a@x", t.id);
    await transfers.idle();
    assert.equal(transfers.get(t.id)!.state, "done", transfers.get(t.id)!.error);
    assert.equal("errorCode" in transfers.get(t.id)!, false);
    assert.equal(readFileSync(join(b.root, "dst", "project", "deep", "shown.txt"), "utf8"), "shown");
    assert.equal(readFileSync(join(b.root, "dst", "project", "deep", "unseen.txt"), "utf8"), "unseen");
    assert.equal(existsSync(join(a.root, "project")), !move);
  } finally {
    a.drive.list = list;
    await transfers.close();
  }
});

test("a transfer whose station went away fails, and is taken up again where it was", async () => {
  const a = station("away-src");
  const b = station("away-dst");
  const big = Buffer.from(Array.from({ length: 700 * 1024 }, (_, i) => i % 251));
  writeFileSync(join(a.root, "big.bin"), big);
  let away = true;
  const grant = grantOf(a, { names: ["big.bin"] });
  const ask = async (_id: string, request: any) => {
    const got = await driveForPeer(a.drive, KEY, request, request.workspace, now());
    const bytes = bytesOf(got);
    if (!away || bytes === null) return got;
    // Its station goes away once the first part came.
    return withBytes(got, (async function* () {
      for await (const piece of bytes) {
        yield piece.subarray(0, 256 * 1024);
        throw new Error("station is not reachable");
      }
    })());
  };
  const transfers = new Transfers({ dir: join(b.data, "drive-transfers"), driveFor: () => b.drive, remote: (t) => peerSource(ask, t), now, changed: () => {} });
  const t = transfers.start(spec({ from: { station: "A", grant, root: a.root, path: "", names: ["big.bin"] }, to: { root: b.root, path: "" } }));
  await transfers.idle();
  const failed = transfers.get(t.id)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.at, 256 * 1024);
  assert.equal(existsSync(join(b.root, "big.bin")), false);
  // A station restarted keeps it as it was.
  const again = new Transfers({ dir: join(b.data, "drive-transfers"), driveFor: () => b.drive, remote: (x) => peerSource(ask, x), now, changed: () => {} });
  assert.equal(again.get(t.id)!.at, 256 * 1024);
  away = false;
  again.retry("a@x", t.id);
  await again.idle();
  assert.equal(again.get(t.id)!.state, "done", again.get(t.id)!.error);
  assert.deepEqual(readFileSync(join(b.root, "big.bin")), big);
  assert.equal(again.get(t.id)!.copied, big.length);
});

test("cancelled: stops between parts, what was not in place is not there", async () => {
  const b = station("cancel");
  let transfers: Transfers;
  let id = "";
  // A source that is cancelled under after its first part.
  const source: Source = {
    station: "A",
    part: 4,
    walk: async () => ({ items: [{ path: "f.txt", dir: false, size: 12 }] }),
    read: async (_p, offset) => {
      if (offset === 4) transfers.cancel("a@x", id);
      return { bytes: Buffer.from("abcdefghijkl".slice(offset, offset + 4)), size: 12, mtime: 5 };
    },
    release: async () => {},
  };
  transfers = new Transfers({ dir: join(b.data, "drive-transfers"), driveFor: () => b.drive, remote: () => source, now, changed: () => {} });
  id = transfers.start(spec({ from: { station: "A", grant: "g", root: "/", path: "", names: ["f.txt"] }, to: { root: b.root, path: "" } })).id;
  await transfers.idle();
  assert.equal(transfers.get(id)!.state, "cancelled");
  assert.equal(existsSync(join(b.root, "f.txt")), false);
});

for (const move of [false, true]) test(`a ${move ? "move" : "copy"} cancelled while its destination is listed stays cancelled`, async () => {
  const s = station("cancel-place");
  mkdirSync(join(s.root, "src"));
  mkdirSync(join(s.root, "dst"));
  writeFileSync(join(s.root, "src", "f.txt"), "new");
  writeFileSync(join(s.root, "src", "next.txt"), "next");
  writeFileSync(join(s.root, "dst", "f.txt"), "old");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const list = s.drive.list.bind(s.drive);
  let held = false;
  s.drive.list = async (...args) => {
    if (args[1] === "dst" && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return list(...args);
  };
  const told: Transfer[] = [];
  const transfers = transfersInto(s, {}, told);
  try {
    const t = transfers.start(spec({ move, from: { station: null, root: s.root, path: "src", names: ["f.txt"] }, to: { root: s.root, path: "dst" }, conflicts: { "f.txt": "replace" } }));
    await given(entered.promise, "the destination listing starts");
    transfers.cancel("a@x", t.id);
    const next = transfers.start(spec({ from: { station: null, root: s.root, path: "src", names: ["next.txt"] }, to: { root: s.root, path: "dst" } }));
    release.resolve();
    await transfers.idle();
    assert.equal(transfers.get(t.id)!.state, "cancelled");
    assert.equal(readFileSync(join(s.root, "dst", "f.txt"), "utf8"), "old", "the cancelled replacement leaves the destination alone");
    assert.equal(readFileSync(join(s.root, "src", "f.txt"), "utf8"), "new", "the cancelled move keeps its source");
    assert.equal(transfers.get(next.id)!.state, "done", "the next transfer can run");
    assert.equal(readFileSync(join(s.root, "dst", "next.txt"), "utf8"), "next");
    const states = told.filter((v) => v.id === t.id).map((v) => v.state);
    assert.deepEqual(states, ["queued", "walking", "cancelled"]);
    await transfers.close();
    const reopened = transfersInto(s);
    try { assert.equal(reopened.get(t.id)!.state, "cancelled", "the cancellation survives a restart"); }
    finally { await reopened.close(); }
  } finally {
    release.resolve();
    s.drive.list = list;
    await transfers.idle();
    await transfers.close();
  }
});

test("a file changed while it is read is read again from its start", async () => {
  const b = station("changed");
  let mtime = 1;
  const content = () => (mtime === 1 ? "old-old-old!" : "new-new-new-new!");
  const source: Source = {
    station: "A",
    part: 4,
    walk: async () => ({ items: [{ path: "f.txt", dir: false, size: 12 }] }),
    read: async (_p, offset) => {
      const got = { bytes: Buffer.from(content().slice(offset, offset + 4)), size: content().length, mtime };
      if (offset === 4) mtime = 2;
      return got;
    },
    release: async () => {},
  };
  const transfers = new Transfers({ dir: join(b.data, "drive-transfers"), driveFor: () => b.drive, remote: () => source, now, changed: () => {} });
  const t = transfers.start(spec({ from: { station: "A", grant: "g", root: "/", path: "", names: ["f.txt"] }, to: { root: b.root, path: "" } }));
  await transfers.idle();
  assert.equal(transfers.get(t.id)!.state, "done", transfers.get(t.id)!.error);
  assert.equal(readFileSync(join(b.root, "f.txt"), "utf8"), "new-new-new-new!");
  assert.equal(transfers.get(t.id)!.total, 16);
  assert.equal(transfers.get(t.id)!.copied, 16);
});

test("a grant: this station's own signature, its workspace, not expired, only what it names", async () => {
  const a = station("grant");
  writeFileSync(join(a.root, "yes.txt"), "y");
  writeFileSync(join(a.root, "no.txt"), "n");
  const grant = grantOf(a, { names: ["yes.txt"] });
  const ask = (request: any, workspace: string | null = "ws") => driveForPeer(a.drive, KEY, { grant, ...request }, workspace, now());
  assert.equal(Buffer.from((await ask({ method: "drive.part", path: "yes.txt", offset: 0 })).data, "base64").toString(), "y");
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      assert.ok(e instanceof Refused);
      return (e as Error).message.split(":")[0];
    }
    return "ok";
  };
  assert.equal(await refusal(ask({ method: "drive.part", path: "no.txt", offset: 0 })), "permission");
  assert.equal(await refusal(ask({ method: "drive.part", path: "yes.txt/../no.txt", offset: 0 })), "permission");
  assert.equal(await refusal(ask({ method: "drive.part", path: "yes.txt", offset: 0 }, "other")), "permission");
  assert.equal(await refusal(ask({ method: "drive.release", names: ["yes.txt"] })), "permission");
  assert.equal(await refusal(driveForPeer(a.drive, Buffer.alloc(32, 9), { method: "drive.walk", grant }, "ws", now())), "permission");
  const tampered = `${Buffer.from(JSON.stringify({ v: 1, workspace: "ws", home: true, by: "a@x", anywhere: true, root: a.root, path: "", names: ["no.txt"], move: false, expires: now() + 1000 })).toString("base64url")}.${grant.split(".")[1]}`;
  assert.equal(await refusal(driveForPeer(a.drive, KEY, { method: "drive.walk", grant: tampered }, "ws", now())), "permission");
  clock += 2000;
  assert.throws(() => verify(KEY, grant, "ws", now()), (e: unknown) => e instanceof DriveError && /expired/.test(e.message));
  // A read-only member's grant reads as they do: a link out of the pinned folder is not followed.
  const g = verify(KEY, grantOf(a, { names: ["yes.txt"] }), "ws", now());
  assert.equal(covers(g, "yes.txt"), true);
  assert.equal(covers(g, "yes.txt/inner"), true);
  assert.equal(covers(g, "no.txt"), false);
  assert.equal(covers(g, ""), false);
});

test("a name kept beside others: numbered as Finder numbers it", () => {
  const taken = new Set(["a.txt", "a 2.txt", "b"]);
  assert.equal(free("a.txt", false, (n) => taken.has(n)), "a 3.txt");
  assert.equal(free("b", true, (n) => taken.has(n)), "b 2");
  assert.equal(free(".env", false, (n) => taken.has(n)), ".env 2");
});

test("routes: a grant read as the member reads; copying into a station only for one who may write; one's own listed", async () => {
  const a = station("routes");
  writeFileSync(join(a.root, "f.txt"), "f");
  mkdirSync(join(a.root, "in"));
  const transfers = transfersInto(a);
  const table = transferRoutes({ drive: a.drive, transfers, key: KEY, self: () => "SELF", nameOf: (s) => s, now });
  const request = (method: string, path: string, body: unknown, role = "member", email = "a@x"): Request => ({
    method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), lang: "en",
    viewer: { sub: "u", email, name: "A", role, workspace: "ws", device: "d" },
  });
  const ask = async (r: Request) => {
    const route = table.find((x) => x.method === r.method && x.pattern.test(r.path))!;
    const a = await route.handle(r, [...(route.pattern.exec(r.path) ?? []).slice(1)]);
    return { status: a.status, json: JSON.parse((a.body as Buffer).toString()) };
  };
  const granted = await ask(request("POST", "/drive/grant", { root: a.root, names: ["f.txt"] }));
  assert.equal(granted.status, 200);
  assert.deepEqual(verify(KEY, granted.json.grant, "ws", now()).names, ["f.txt"]);
  assert.equal((await ask(request("POST", "/drive/grant", { root: a.root, names: ["nothing"] }))).json.code, "not_found");
  assert.equal((await ask(request("POST", "/drive/grant", { root: a.root, names: ["../x"] }))).json.code, "invalid_request");
  // A read-only member copies (from what is pinned), and does not move or copy into the station.
  assert.equal((await ask(request("POST", "/drive/grant", { root: a.root, names: ["f.txt"] }, "viewer"))).status, 200);
  assert.equal((await ask(request("POST", "/drive/grant", { root: a.root, names: ["f.txt"], move: true }, "viewer"))).json.code, "permission");
  const into = { from: { root: a.root, names: ["f.txt"] }, to: { root: a.root, path: "in" } };
  assert.equal((await ask(request("POST", "/drive/transfers", into, "viewer"))).json.code, "permission");
  // From this station itself (its own id): from its own drive.
  const started = await ask(request("POST", "/drive/transfers", { ...into, from: { ...into.from, station: "SELF" } }));
  assert.equal(started.status, 200);
  assert.equal(started.json.transfer.from.station, null);
  await transfers.idle();
  assert.equal(readFileSync(join(a.root, "in", "f.txt"), "utf8"), "f");
  assert.equal((await ask(request("POST", "/drive/transfers", { ...into, to: { root: a.root, path: "f.txt" } }))).json.code, "not_a_directory");
  assert.equal((await ask(request("POST", "/drive/transfers", { ...into, from: { ...into.from, station: "B" } }))).json.code, "invalid_request");
  const listed = await ask(request("GET", "/drive/transfers", null));
  assert.deepEqual(listed.json.transfers.map((t: any) => t.state), ["done"]);
  assert.equal(listed.json.transfers[0].items, undefined);
  assert.deepEqual((await ask(request("GET", "/drive/transfers", null, "member", "b@x"))).json.transfers, []);
  assert.equal((await ask(request("POST", `/drive/transfers/${started.json.transfer.id}/cancel`, null, "member", "b@x"))).json.code, "not_found");
});

test("a transfer waits on no file on the station's thread, and what it kept is read back after a restart", async () => {
  const s = station("waits");
  mkdirSync(join(s.root, "src", "deep"), { recursive: true });
  for (let i = 0; i < 20; i++) writeFileSync(join(s.root, "src", "deep", `f${i}.txt`), `file ${i}`);
  mkdirSync(join(s.root, "dst"));
  const transfers = transfersInto(s);
  const timed = timeFiles();
  let t: Transfer;
  try {
    t = transfers.start(spec({ from: { station: null, root: s.root, path: "src", names: ["deep"] }, to: { root: s.root, path: "dst" } }));
    await transfers.idle();
    const waits = timed.take();
    assert.equal(waits.calls, 0, [...waits.by.keys()].join("; "));
  } finally {
    timed.stop();
  }
  const done = transfers.get(t.id)!;
  assert.equal(done.state, "done", done.error);
  assert.equal(readFileSync(join(s.root, "dst", "deep", "f7.txt"), "utf8"), "file 7");
  // On disk once idle: a station started again has it as it ended.
  await transfers.close();
  assert.deepEqual(transfersInto(s).get(t.id), done);
});

test("a transfer cancelled in changed stays out, a failure retried in changed keeps its original turn", async () => {
  const s = station("queue");
  let tick = 0;
  const order: string[] = [];
  let retry = true;
  const transfers = new Transfers({
    dir: join(s.data, "drive-transfers"), driveFor: () => s.drive, now: () => tick,
    remote: (t) => {
      order.push(t.id);
      return {
        station: "A", part: 1,
        walk: async () => {
          if (retry) throw new Error("away");
          return { items: [] };
        },
        read: async () => assert.fail("empty walk"), release: async () => {},
      };
    },
    changed: (t) => {
      if (t.state === "failed") {
        retry = false;
        assert.throws(() => transfers.retry("other", t.id), /no such transfer/);
        transfers.retry(t.by, t.id);
        transfers.retry(t.by, t.id);
      } else if (t.state === "queued" && t.from.names[0] === "cancel") {
        assert.throws(() => transfers.cancel("other", t.id), /no such transfer/);
        transfers.cancel(t.by, t.id);
        transfers.cancel(t.by, t.id);
      }
    },
  });
  const asks: Transfer[] = [];
  for (let i = 0; i < 48; i++) {
    tick = i === 0 ? -1 : i < 20 ? 7 : (i * 13) % 11;
    asks.push(transfers.start(spec({
      by: i % 3 ? "a" : "b", from: { station: "A", root: "/", path: "", names: [i % 4 === 1 ? "cancel" : "f"] },
      to: { root: s.root, path: "" },
    })));
  }
  assert.deepEqual(order, [asks[0]!.id], "one worker");
  for (const by of ["a", "b", "other"]) {
    const expected = asks.filter((t) => t.by === by).sort((a, b) => b.createdAt - a.createdAt);
    assert.deepEqual(transfers.list(by), expected);
    transfers.list(by).reverse();
    assert.deepEqual(transfers.list(by), expected);
  }
  const pending = asks.filter((_, i) => i % 4 !== 1).sort((a, b) => a.createdAt - b.createdAt);
  await transfers.idle();
  assert.deepEqual(order, [asks[0]!.id, ...pending.map((t) => t.id)]);
  assert.ok(pending.every((t) => t.state === "done"));
  await transfers.close();
});

test("transfer recovery uses the last valid value in the first id's place, excluding damaged and expired records", async () => {
  const s = station("restore");
  const dir = join(s.data, "drive-transfers");
  mkdirSync(dir);
  const rows = [
    { id: "first", by: "old", createdAt: 1, state: "queued" },
    { id: "second", by: "a", createdAt: 2, state: "done" },
    { id: "first", by: "a", createdAt: 2, state: "failed" },
    { id: "third", by: "a", createdAt: 3, state: "done" },
    { id: "expired", by: "a", endedAt: now() - 86400001 },
    {},
  ];
  for (let i = 0; i <= rows.length; i++) writeFileSync(join(dir, i + ".json"), "{");
  const names = readdirSync(dir);
  rows.forEach((row, i) => writeFileSync(join(dir, names[i]!), JSON.stringify(row)));
  const again = transfersInto(s);
  await again.idle();
  assert.deepEqual(again.list("a"), [rows[3], rows[2], rows[1]]);
  assert.deepEqual(again.list("old"), []);
  assert.equal(again.get("expired"), undefined);
  assert.equal(existsSync(join(dir, names[4]!)), false);
  await again.close();
});

test("transfer progress counts a walked and restored list without adding fields to the record", async () => {
  const s = station("count");
  const dir = join(s.data, "drive-transfers");
  const views: Record<string, unknown>[] = [];
  const source: Source = {
    station: "A", part: 8,
    walk: async () => ({ items: [{ path: "folder", dir: true, size: 0 }, { path: "folder/f", dir: false, size: 1 }] }),
    read: async () => { throw new Error("away"); },
    release: async () => {},
  };
  const open = () => new Transfers({ dir, driveFor: () => s.drive, remote: () => source, now, changed: (t) => {
    views.push(shown(t));
  } });
  const q = open();
  const t = q.start(spec({ from: { station: "A", root: "/", path: "", names: ["folder"] }, to: { root: s.root, path: "" } }));
  assert.equal(shown(t).files, 0);
  await q.idle();
  await q.close();
  const path = join(dir, t.id + ".json");
  assert.equal(t.state, "failed");
  assert.deepEqual(views.map((v) => v.files), [0, 0, 1, 1, 1]);
  assert.equal(views[3]!.current, "folder/f");
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(t));
  assert.equal("files" in t, false);
  const again = open();
  assert.deepEqual(shown(again.get(t.id)!), views.at(-1));
  assert.deepEqual(shown(again.list(t.by)[0]!), views.at(-1));
  source.read = async () => ({ bytes: Buffer.from("abc"), size: 3, mtime: 1 });
  const retry = again.retry(t.by, t.id);
  assert.deepEqual(shown(retry), views[3]);
  await again.idle();
  assert.equal(retry.state, "done");
  assert.equal(retry.total, 3);
  const { items, placed, ...rest } = retry;
  assert.deepEqual(shown(retry), { ...rest, count: 2, files: 1 });
  assert.equal(readFileSync(path, "utf8"), JSON.stringify({ ...retry, items, placed }));
  await again.close();

  // A caller's own mutable list can change even when its length does not.
  const external = [{ path: "a", dir: false, size: 0 }];
  const foreign = { ...retry, items: external };
  assert.equal(shown(foreign).files, 1);
  external[0]!.dir = true;
  assert.equal(shown(foreign).files, 0);
  external.push({ path: "b", dir: false, size: 0 });
  assert.deepEqual(shown(foreign), { ...rest, count: 2, files: 1 });
  external.length = 0;
  assert.deepEqual(shown(foreign), { ...rest, count: 0, files: 0 });
});

test("a transfer retried and cancelled in the failure callback is never claimed again", async () => {
  const s = station("retry-cancel");
  let runs = 0;
  const q = new Transfers({
    dir: join(s.data, "drive-transfers"), driveFor: () => s.drive, now,
    remote: () => {
      runs++;
      return { station: "A", part: 1, walk: async () => { throw new Error("away"); }, read: async () => assert.fail(), release: async () => {} };
    },
    changed: (t) => {
      if (t.state === "failed" && runs === 1) {
        q.retry(t.by, t.id);
        q.cancel(t.by, t.id);
      }
    },
  });
  const t = q.start(spec({ from: { station: "A", root: "/", path: "", names: ["f"] }, to: { root: s.root, path: "" } }));
  await q.idle();
  assert.equal(runs, 1);
  assert.equal(t.state, "cancelled");
  await q.close();
  const again = transfersInto(s);
  assert.equal(again.get(t.id)!.state, "cancelled");
  await again.close();
});
