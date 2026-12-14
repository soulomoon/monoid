// Conditional writes and byte ranges for the in-memory S3 servers.
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Catalog } from "../src/replica/catalog.ts";
import { LiveView } from "../src/replica/live-roots.ts";
import type { S3Place } from "../src/replica/s3.ts";

const tag = (body: Buffer) => '"' + createHash("sha256").update(body).digest("hex") + '"';

export function liveObject(req: IncomingMessage, res: ServerResponse, objects: Map<string, Buffer>, key: string, body: Buffer, puts?: string[]) {
  const old = objects.get(key);
  if (req.method === "PUT") {
    const expected = req.headers["if-match"];
    if ((old && req.headers["if-none-match"] === "*") || (expected && (!old || expected !== tag(old)))) {
      res.writeHead(412).end();
      return;
    }
    objects.set(key, body);
    puts?.push(key);
    res.writeHead(200, { etag: tag(body) }).end();
    return;
  }
  if (!old) {
    res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
    return;
  }
  const range = /^bytes=(\d*)-(\d+)$/.exec(req.headers.range ?? "");
  const start = range ? range[1] ? Number(range[1]) : old.length - Number(range[2]) : 0;
  const end = range?.[1] ? Number(range[2]) + 1 : old.length;
  if (range) res.setHeader("content-range", `bytes ${start}-${end - 1}/${old.length}`);
  res.writeHead(range ? 206 : 200, { etag: tag(old), "content-length": end - start });
  res.end(req.method === "HEAD" ? undefined : old.subarray(start, end));
}

export async function liveHeld(place: S3Place, ws: string, origin: string) {
  const cat = await Catalog.open(place.client, ws, origin, null);
  const view = new LiveView(place.client, ws, origin, cat);
  const gens = [...(await view.all()).values()];
  const files = new Set<string>();
  for (const h of gens) {
    for (const hash of [...h.chunks, ...Object.keys(h.head.files)]) {
      for await (const _ of await view.read(h, null, hash)) { /* verify each frame */ }
      files.add(hash);
    }
  }
  return { gens, files: [...files] };
}
