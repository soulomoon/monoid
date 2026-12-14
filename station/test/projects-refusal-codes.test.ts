// What the project routes (api/routes/projects.ts) refuse a member with: `error` byte for byte as before codes, and
// `errorCode` right after it for the words that have a `station.refused.project.*` key. The Pion twins are
// host_sessions/src/projects_refusal_test.pion (and the black-box blackbox-http-refusals.test.ts). The routes are the
// real ones over a real store and hub.
//
// Known difference, older than the codes (kept, not fixed here): Pion's tag words carry no `: <tag>` and say "at most 3
// tags allowed" (Node: "are allowed"). A tag both too long and holding a comma is `tagTooLong` on both (the length is
// checked first: store/rows.ts, station_store util.pion).
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { routes as projectRoutes } from "../src/api/routes/projects.ts";
import type { Request } from "../src/api/request.ts";
import { PROJECTS_INFO_MAX_BYTES, projectsInfoPath } from "../src/projects/info.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { Rig } from "./hub-fakes.ts";

const ws = "ws-1";

const withModels = (r: Rig) => {
  r.raw.profiles = [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6"] }];
  r.config = hubConfig(r.raw, r.dir);
  return r;
};

function makeReq(method: string, path: string, body: unknown): Request {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  return {
    method,
    path,
    query: [],
    headers: {},
    body: raw,
    viewer: { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: ws, device: "d1", home: true },
    lang: "en",
  } as unknown as Request;
}

type Reply = { status: number; body: Buffer | string; noCache?: boolean };

/// The body as written: its bytes, so member order and a missing `errorCode` are pinned too.
const bytes = (a: Reply) => String(a.body);
const said = (error: string, key?: string, args?: Record<string, string | number>) =>
  JSON.stringify(key === undefined ? { error } : { error, errorCode: args === undefined ? { key } : { key, args } });

async function rig() {
  const f = withModels(new Rig({ link: true, workspaces: [ws], projectsOn: () => true }));
  const routes = projectRoutes({ store: f.hub.store, agents: { hub: f.hub } as any, data: f.dir } as any);
  const call = async (method: string, path: string, body: unknown): Promise<Reply> => {
    const req = makeReq(method, path, body);
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(path);
      if (m) return (await r.handle(req, m.slice(1))) as Reply;
    }
    throw new Error(`no route for ${method} ${path}`);
  };
  const chat = async (project?: string) => {
    const [, thread] = await newSession(f.hub, { runtime: "claude", model: "claude-opus-4-6", createdBy: "alice@example.com", ws, ...(project !== undefined ? { project } : {}) });
    return thread.id;
  };
  return { f, call, chat };
}

test("PUT /threads/:t/classification: nameTooLong, nameChars, tagTooLong, tagChars, tooManyTags carry their code beside the words", async () => {
  const { f, call, chat } = await rig();
  try {
    const t = await chat();
    const path = `/threads/${t}/classification`;
    const long = await call("PUT", path, { project: "x".repeat(81) });
    assert.equal(long.status, 400);
    assert.equal(bytes(long), said("project name must be at most 80 characters", "station.refused.project.nameTooLong", { limit: 80 }));
    const chars = await call("PUT", path, { project: "a,b" });
    assert.equal(chars.status, 400);
    assert.equal(bytes(chars), said("project name must not contain control characters or commas", "station.refused.project.nameChars"));
    const tagLong = await call("PUT", path, { tags: ["y".repeat(49)] });
    assert.equal(tagLong.status, 400);
    assert.equal(bytes(tagLong), said(`tag must be at most 48 characters: ${"y".repeat(49)}`, "station.refused.project.tagTooLong", { limit: 48 }));
    const tagChars = await call("PUT", path, { tags: ["a,b"] });
    assert.equal(tagChars.status, 400);
    assert.equal(bytes(tagChars), said("tag must not contain control characters or commas: a,b", "station.refused.project.tagChars"));
    const many = await call("PUT", path, { tags: ["a", "b", "c", "d"] });
    assert.equal(many.status, 400);
    assert.equal(bytes(many), said("at most 3 tags are allowed", "station.refused.project.tooManyTags", { limit: 3 }));
    // (a tag's length is checked before its characters, in Pion too: tagTooLong, never tagChars)
    const both = await call("PUT", path, { tags: ["y,".repeat(30)] });
    assert.match(bytes(both), /"key":"station\.refused\.project\.tagTooLong"/);
    assert.doesNotMatch(bytes(both), /tagChars/);
    // negatives: words with no key stay text alone
    const notString = await call("PUT", path, { project: 3 });
    assert.equal(bytes(notString), said("project must be a string or null"));
    const unknown = await call("PUT", "/threads/99999/classification", { project: "" });
    assert.equal(unknown.status, 404);
    assert.equal(bytes(unknown), said("unknown thread 99999"));
  } finally {
    await f.close();
  }
});

test("POST /tags/rename carries the tag codes; the tags that must differ and the missing tag stay text alone", async () => {
  const { f, call } = await rig();
  try {
    const chars = await call("POST", "/tags/rename", { from: "a,b", to: "c" });
    assert.equal(chars.status, 400);
    assert.equal(bytes(chars), said("tag must not contain control characters or commas: a,b", "station.refused.project.tagChars"));
    const long = await call("POST", "/tags/delete", { from: "z".repeat(49) });
    assert.equal(bytes(long), said(`tag must be at most 48 characters: ${"z".repeat(49)}`, "station.refused.project.tagTooLong", { limit: 48 }));
    const same = await call("POST", "/tags/rename", { from: "ui", to: "ui" });
    assert.equal(same.status, 400);
    assert.equal(bytes(same), said("from and to tags must differ"));
    const missing = await call("POST", "/tags/rename", { from: " ", to: "ui" });
    assert.equal(bytes(missing), said("from tag is required"));
  } finally {
    await f.close();
  }
});

test("PUT /projects/info: nameNeeded, noteTooLong, refTooLong, tooManyRefs, fileTooBig carry their code; GET stays text alone", async () => {
  const { f, call } = await rig();
  try {
    const needed = await call("PUT", "/projects/info", { name: " " });
    assert.equal(needed.status, 400);
    assert.equal(bytes(needed), said("project name is required", "station.refused.project.nameNeeded"));
    const note = await call("PUT", "/projects/info", { name: "p", note: "n".repeat(2001) });
    assert.equal(note.status, 400);
    assert.equal(bytes(note), said("note must be at most 2000 characters", "station.refused.project.noteTooLong", { limit: 2000 }));
    const ref = await call("PUT", "/projects/info", { name: "p", refs: ["r".repeat(513)] });
    assert.equal(bytes(ref), said("ref must be at most 512 characters", "station.refused.project.refTooLong", { limit: 512 }));
    const refs = await call("PUT", "/projects/info", { name: "p", refs: Array.from({ length: 33 }, (_, i) => `r${i}`) });
    assert.equal(bytes(refs), said("at most 32 refs are allowed", "station.refused.project.tooManyRefs", { limit: 32 }));
    const chars = await call("PUT", "/projects/info", { name: "a,b" });
    assert.equal(bytes(chars), said("project name must not contain control characters or commas", "station.refused.project.nameChars"));
    const notString = await call("PUT", "/projects/info", { name: "p", note: 1 });
    assert.equal(bytes(notString), said("note must be a string or null"));

    const path = projectsInfoPath(f.hub.config().agentHome, ws, f.hub.homeWorkspace());
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x".repeat(PROJECTS_INFO_MAX_BYTES + 1));
    const big = await call("PUT", "/projects/info", { name: "p", note: "n" });
    assert.equal(big.status, 500);
    assert.equal(bytes(big), said(`PROJECTS.jsonl exceeds maximum size (${PROJECTS_INFO_MAX_BYTES} bytes)`, "station.refused.project.fileTooBig", { limit: PROJECTS_INFO_MAX_BYTES }));
    // the read of the same file says its words alone (the English is about a save)
    const read = await call("GET", "/projects/info", undefined);
    assert.equal(read.status, 500);
    assert.equal(bytes(read), said(`PROJECTS.jsonl exceeds maximum size (${PROJECTS_INFO_MAX_BYTES} bytes)`));
  } finally {
    await f.close();
  }
});

test("POST /projects/rename: sameName, nameNeeded, nameTooLong, nameChars, unknown, exists carry their code", async () => {
  const { f, call, chat } = await rig();
  try {
    await chat("alpha");
    await chat("beta");
    const same = await call("POST", "/projects/rename", { from: "a", to: "a" });
    assert.equal(same.status, 400);
    assert.equal(bytes(same), said("from and to must differ", "station.refused.project.sameName"));
    const noFrom = await call("POST", "/projects/rename", { from: " ", to: "b" });
    assert.equal(bytes(noFrom), said("from is required", "station.refused.project.nameNeeded"));
    const noTo = await call("POST", "/projects/rename", { from: "alpha", to: "" });
    assert.equal(bytes(noTo), said("to is required for rename", "station.refused.project.nameNeeded"));
    const long = await call("POST", "/projects/rename", { from: "x".repeat(81), to: "b" });
    assert.equal(bytes(long), said("project name must be at most 80 characters", "station.refused.project.nameTooLong", { limit: 80 }));
    const chars = await call("POST", "/projects/rename", { from: "a,b", to: "c" });
    assert.equal(bytes(chars), said("project name must not contain control characters or commas", "station.refused.project.nameChars"));
    const unknown = await call("POST", "/projects/rename", { from: "ghost", to: "newname" });
    assert.equal(unknown.status, 404);
    assert.equal(
      bytes(unknown),
      said(
        'unknown project "ghost": agents cannot create new projects directly — use project_manage(action="propose") to propose it, or pick an existing project',
        "station.refused.project.unknown",
        { name: "ghost" },
      ),
    );
    const exists = await call("POST", "/projects/rename", { from: "alpha", to: "beta" });
    assert.equal(exists.status, 409);
    assert.equal(bytes(exists), said('project "beta" already exists; use merge instead', "station.refused.project.exists", { name: "beta" }));
    // negative: a body of the wrong shape and an idempotency clash say text alone
    const shape = await call("POST", "/projects/rename", { from: 1, to: "b" });
    assert.equal(bytes(shape), said("from and to must be strings"));
  } finally {
    await f.close();
  }
});

test("POST /projects/rename: peersUnknown (a peer offline), renamePending and targetPending (an unfinished rename) carry their code and noCache", async () => {
  const { f, call, chat } = await rig();
  try {
    await chat("srcProj");
    await chat("otherProj");
    let peerOnline = false;
    (f.hub as any).peersInWorkspace = () => async (station: string, req: any) => {
      if (station === "" && req.method === "peers") return { stations: [{ id: "peer-1", name: "Peer 1", online: peerOnline }] };
      if (req.method === "projects.names") return { exists: false };
      if (req.method === "thread.classify" && req.rename) throw new Error("peer-1 transient failure");
      return {};
    };
    const unsure = await call("POST", "/projects/rename", { from: "srcProj", to: "dstProj" });
    assert.equal(unsure.status, 503);
    assert.match(String(unsure.body), /^\{"error":"cannot verify whether project \\"dstProj\\" exists on peers \(.*\); retry when peers are reachable","errorCode":\{"key":"station\.refused\.project\.peersUnknown"\}\}$/);
    // the peer is there but fails the rename: the rename is left unfinished
    peerOnline = true;
    const partial = await call("POST", "/projects/rename", { from: "srcProj", to: "dstProj" });
    assert.equal(partial.status, 200);
    const target = await call("POST", "/projects/rename", { from: "otherProj", to: "dstProj" });
    assert.equal(target.status, 409);
    assert.equal(target.noCache, true);
    assert.equal(bytes(target), said('project "dstProj" is already targeted by an unfinished rename/merge', "station.refused.project.targetPending", { name: "dstProj" }));
    const pending = await call("POST", "/projects/rename", { from: "srcProj", to: "elsewhere" });
    assert.equal(pending.status, 409);
    assert.equal(pending.noCache, true);
    assert.equal(
      bytes(pending),
      said(
        'previous rename/merge from "srcProj" still has pending work; retry it to completion before renaming "srcProj" again',
        "station.refused.project.renamePending",
        { name: "srcProj" },
      ),
    );
  } finally {
    await f.close();
  }
});

test("POST /threads/:t/proposals/:e/resolve: a project name or note that is refused carries its code", async () => {
  const { f, call, chat } = await rig();
  try {
    const t = await chat();
    const path = `/threads/${t}/proposals/1/resolve`;
    const note = await call("POST", path, { action: "accept", name: "p", note: "n".repeat(2001) });
    assert.equal(note.status, 400);
    assert.equal(bytes(note), said("note must be at most 2000 characters", "station.refused.project.noteTooLong", { limit: 2000 }));
    const ref = await call("POST", path, { action: "accept", name: "p", refs: ["r".repeat(513)] });
    assert.equal(bytes(ref), said("ref must be at most 512 characters", "station.refused.project.refTooLong", { limit: 512 }));
  } finally {
    await f.close();
  }
});
