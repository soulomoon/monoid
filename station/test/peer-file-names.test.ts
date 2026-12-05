// Local posts and files sent to another station keep their own copies when names coincide.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Hub } from "../src/sessions/hub.ts";
import { attach } from "../src/sessions/conversations.ts";
import { claim, putForPeer, sendAlong, sendable } from "../src/sessions/peer-files.ts";

async function place(t: TestContext) {
  const data = await mkdtemp(join(tmpdir(), "peer-file-names-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const source = join(data, "source");
  const destination = join(data, "destination");
  for (const [folder, contents] of [["before", "first contents"], ["after", "second contents"]] as const) {
    await mkdir(join(source, folder), { recursive: true });
    await writeFile(join(source, folder, "report.txt"), contents);
  }
  const hub = {
    now: () => 0,
    config: () => ({ dataDir: data }),
    wsOf: () => "ws",
    store: { getSession: (key: string) => key === "from" ? { workspace: source, ws: "ws" } : key === "to" ? { workspace: destination, ws: "ws" } : null },
  } as unknown as Hub;
  const call = (_station: string, request: unknown) => putForPeer(hub, "near", request);
  const paths = ["before/report.txt", "after/report.txt"];
  return { hub, call, paths, destination };
}

const contents = (files: { path: string }[]) => Promise.all(files.map((file) => readFile(file.path, "utf8")));

test("a local post keeps both same-named files and repeated copies of one input", async (t) => {
  const { hub, paths } = await place(t);
  const kept = await attach(hub, "from", [...paths, paths[0]!], "to");
  assert.deepEqual(kept.map((file) => file.name), ["report.txt", "report.txt", "report.txt"]);
  assert.deepEqual(await contents(kept), ["first contents", "second contents", "first contents"]);
  assert.equal(new Set(kept.map((file) => file.path)).size, 3);
});

test("files sent together to another station retain distinct contents despite identical names", async (t) => {
  const { hub, call, paths } = await place(t);
  const sent = await sendAlong(call, { station: "far", session: "to", toWorkspace: "ws" }, "from", await sendable(hub, "from", paths));
  const kept = await claim(hub, "near", "from", "to", sent);
  assert.deepEqual(kept.map((file) => file.name), ["report.txt", "report.txt"]);
  assert.deepEqual(await contents(kept), ["first contents", "second contents"]);
  assert.notEqual(kept[0]!.path, kept[1]!.path);
  // A consumed transfer is still refused; staging it again must not replace the old attachment.
  await assert.rejects(claim(hub, "near", "from", "to", sent), /did not all arrive/);
  await putForPeer(hub, "near", { session: "from", to: "to", toWorkspace: "ws", id: sent[0]!.id, offset: 0, data: Buffer.from("third contents").toString("base64"), final: true });
  const again = await claim(hub, "near", "from", "to", [sent[0]!]);
  assert.deepEqual(await contents([...kept, ...again]), ["first contents", "second contents", "third contents"]);
});

test("simultaneous local posts never replace an earlier copy", async (t) => {
  const { hub, paths } = await place(t);
  const posts = await Promise.all(paths.map((path) => attach(hub, "from", [path], "to")));
  const kept = posts.flat();
  assert.deepEqual(await contents(kept), ["first contents", "second contents"]);
  assert.notEqual(kept[0]!.path, kept[1]!.path);
});

test("remote names that sanitize alike stay in uploads and keep separate copies", async (t) => {
  const { hub, call, paths, destination } = await place(t);
  const sent = await sendAlong(call, { station: "far", session: "to", toWorkspace: "ws" }, "from", await sendable(hub, "from", paths));
  const names = ["../a\\b\u0000.txt", ".._a_b_.txt"];
  const kept = await claim(hub, "near", "from", "to", sent.map((file, i) => ({ ...file, name: names[i] })));
  assert.deepEqual(kept.map((file) => file.name), names);
  assert.deepEqual(await contents(kept), ["first contents", "second contents"]);
  assert.ok(kept.every((file) => dirname(file.path) === join(destination, "uploads") && !file.path.includes("\u0000")));
});

test("staged files are bound to destination session and destination workspace", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "peer-file-bind-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const destA = join(data, "dest-a");
  const destB = join(data, "dest-b");
  let sessionWs = "W3";
  const hub = {
    now: () => 0,
    config: () => ({ dataDir: data }),
    wsOf: () => "W3",
    workspaces: () => ["W1", "W3"],
    store: {
      getSession: (key: string) =>
        key === "toA"
          ? { workspace: destA, ws: sessionWs }
          : key === "toB"
            ? { workspace: destB, ws: "W3" }
            : null,
    },
  } as unknown as Hub;

  await putForPeer(hub, "near", {
    method: "session.put",
    session: "from",
    to: "toA",
    toWorkspace: "W3",
    id: "staged-bound-1",
    name: "secret.txt",
    offset: 0,
    data: Buffer.from("bound-to-toA-W3").toString("base64"),
    final: true,
  });

  // Cannot be claimed by a different destination session even from the same peer & sender session.
  await assert.rejects(
    claim(hub, "near", "from", "toB", [{ id: "staged-bound-1", name: "secret.txt" }], "toB", "W3"),
    /did not all arrive/,
  );

  // Cannot be claimed by the same session after it moves to another workspace (W3 -> W1).
  sessionWs = "W1";
  await assert.rejects(
    claim(hub, "near", "from", "toA", [{ id: "staged-bound-1", name: "secret.txt" }], "toA", "W1"),
    /did not all arrive/,
  );

  // Still claimable only for the original (toA, W3) binding.
  sessionWs = "W3";
  const claimed = await claim(hub, "near", "from", "toA", [{ id: "staged-bound-1", name: "secret.txt" }], "toA", "W3");
  assert.deepEqual(await contents(claimed), ["bound-to-toA-W3"]);
});
