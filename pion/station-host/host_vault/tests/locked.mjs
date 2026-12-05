// The station's Node implementation signs and seals exactly what Pion opens.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { TAG, grantContext, seal, signedBytes } from "../../../../station/src/vault/crypto.ts";

const [program, db] = process.argv.slice(2);
const key = generateKeyPairSync("ed25519").privateKey;
const pub = createPublicKey(key).export({ format: "jwk" }).x;
const id = "ed25519:" + Buffer.from(pub, "base64url").toString("hex");
const child = spawn(program, [db, "locked", id], { stdio: ["pipe", "pipe", "inherit"] });
const ended = once(child, "exit");
const seen = [];
try {
  for await (const line of createInterface({ input: child.stdout })) {
    const [request, box] = line.split(" ");
    const deny = request === "locked-deny";
    const scope = request === "locked-once" ? "once" : "hour";
    const secret = { kind: "token", name: "example", fields: { value: "synthetic sealed fixture" } };
    const record = { v: 1, ws: "team", request, at: 1000 };
    const tag = deny ? TAG.deny : TAG.grant;
    if (!deny) {
      Object.assign(record, { vault: "shared", item: "api", mode: "env", hosts: [], scope,
        exp: 1003, secret: seal(box, Buffer.from(JSON.stringify(secret)), grantContext("team", request)) });
      if (scope !== "once") record.timeout = { kind: request === "locked-idle" ? "idle" : "fixed", seconds: 3 };
    }
    const sig = { key: id, alg: "Ed25519", sig: sign(null, signedBytes(record, tag), key).toString("hex") };
    child.stdin.write(JSON.stringify({ ...record, at: 800, sig }) + "\n");
    child.stdin.write(JSON.stringify({ ...record, sig }) + "\n");
    seen.push(request);
  }
  assert.equal((await ended)[0], 0);
  assert.equal(seen.length, 5);
  console.log("Node-signed fixed, idle, one-use, denied and member-revoked grants passed");
} finally {
  child.stdin.end();
  if (child.exitCode === null && child.signalCode === null) child.kill();
}
