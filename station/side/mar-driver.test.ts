import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { MarDriver } from "../src/agents/mar.ts";
import { learn } from "../src/accounts/catalog.ts";
import type { OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";

test("MAR holds an accepted steer across a live handover and a cold open never reissues the prompt", {
  skip: !process.env.STILLFAIL_MAR_BIN && "requires STILLFAIL_MAR_BIN",
  timeout: 45000,
}, async () => {
  const data = await mkdtemp(join(tmpdir(), "mar-"));
  const first = new MarDriver({ data });
  const next = new MarDriver({ data });
  const restart = new MarDriver({ data });
  const requested = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<RuntimeEvent>();
  let calls = 0;
  const server = createServer((request) => {
    request.resume();
    calls++;
    requested.resolve();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    learn({ test: { context: 200000, output: 16000 } });
    const options: OpenOptions = {
      key: "chat:mar", cwd: data, instructions: "test", model: "test", route: "test",
      mcpToken: "", mcpUrl: "", textOnly: true,
      profile: { home: data, id: "test", access: { kind: "api-provider", provider: "ollama", endpoint: "http://127.0.0.1:" + address.port } },
    };
    const s = await first.open(options, () => {});
    await s.prompt("request");
    await requested.promise;
    assert.equal(await s.steer("follow up"), true);
    await first.freeze();
    const snapshot = s.snapshot();
    assert.ok(snapshot.runner.startsWith("mar-"));
    assert.doesNotMatch(JSON.stringify(snapshot), /auth|token|follow up/i);
    first.detach();
    const resume = { ...options, resume: s.id() };
    const handed = await next.adopt(resume, snapshot, () => {});
    assert.equal(handed.busy(), true);
    const turn = handed.runningTurnId();
    assert.ok(turn);
    await next.freeze();
    next.detach();
    const adopted = await restart.adopt(resume, null, event => {
      if (event.type === "turnEnded") ended.resolve(event);
    });
    assert.equal(adopted.busy(), true);
    assert.equal(adopted.runningTurnId(), turn);
    await adopted.abort();
    assert.equal((await ended.promise as any).outcome.kind, "aborted");
    await adopted.dispose();
    const reopened = await restart.open(resume, () => {});
    assert.equal(reopened.id(), s.id());
    assert.equal(reopened.busy(), false);
    assert.equal(calls, 1);
  } finally {
    server.closeAllConnections();
    server.close();
    await restart.shutdown();
    await next.shutdown();
    await first.shutdown();
    await rm(data, { recursive: true, force: true });
  }
});
