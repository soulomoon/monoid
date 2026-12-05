import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import test from "node:test";

async function findFreeBlock(count: number): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 11000);
    const probes: Server[] = [];
    let ok = true;
    for (let offset = 0; offset < count; offset++) {
      const s = createServer();
      const bound = await new Promise<boolean>((resolve) => {
        s.once("error", () => resolve(false));
        s.listen(base + offset, "127.0.0.1", () => resolve(true));
      });
      if (!bound) {
        ok = false;
        break;
      }
      probes.push(s);
    }
    await Promise.all(probes.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    if (ok) return base;
  }
  throw new Error(`Could not find ${count} consecutive free ports`);
}

test("dev.ts never prints READY still.fail cloud when a secondary port (PORT+4) is in use", async () => {
  const base = await findFreeBlock(5);
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(base + 4, "127.0.0.1", () => resolve());
  });
  try {
    const child = spawn(process.execPath, ["--import", "tsx", "test/dev.ts"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, PORT: String(base) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => { // timer: test process watchdog
        child.kill("SIGKILL");
        reject(new Error(`dev.ts did not exit after EADDRINUSE\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 30_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    assert.notEqual(result.code, 0, `expected non-zero exit on EADDRINUSE, got ${result.code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.equal(stdout.includes("READY still.fail cloud"), false, `printed READY before all listeners bound:\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.match(stderr, /EADDRINUSE/, `expected EADDRINUSE on stderr, got:\n${stderr}`);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});
