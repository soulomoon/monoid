// The path-style S3 target used by the stations in copies-handoff. A request sees the
// previous object's tag and replaces its bytes in the same turn of the event loop.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { escapeXml, extractAllXmlTags } from "../../../../station/src/replica/s3.ts";

const tag = (bytes: Buffer) => `"${createHash("sha256").update(bytes).digest("hex")}"`;

export async function memoryS3(allow?: (req: IncomingMessage) => boolean) {
  const objects = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const key = decodeURIComponent(url.pathname).replace(/^\/[^/]+\/?/, "");
    const parts: Buffer[] = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => {
      const xml = (status: number, text: string) => res.writeHead(status, { "content-type": "application/xml" }).end(text);
      if (allow && !allow(req)) return xml(403, "<Error><Code>AccessDenied</Code><Message>Denied here</Message></Error>");
      const current = objects.get(key);
      const match = req.headers["if-match"];
      const create = req.headers["if-none-match"];
      if ((match !== undefined && (!current || match !== tag(current))) || (create === "*" && current)) {
        return xml(412, "<Error><Code>PreconditionFailed</Code></Error>");
      }
      if (req.method === "PUT") {
        if (key.endsWith("/fence.enc") && !match && create !== "*") return xml(400, "<Error><Code>InvalidRequest</Code></Error>");
        const body = Buffer.concat(parts);
        objects.set(key, body);
        return res.writeHead(200, { etag: tag(body) }).end();
      }
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const rows = keys.map((k) => `<Contents><Key>${escapeXml(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`);
        return xml(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${rows.join("")}</ListBucketResult>`);
      }
      if (req.method === "POST" && url.searchParams.has("delete")) {
        const keys = extractAllXmlTags(Buffer.concat(parts).toString(), "Key");
        for (const k of keys) objects.delete(k);
        return xml(200, `<DeleteResult>${keys.map((k) => `<Deleted><Key>${escapeXml(k)}</Key></Deleted>`).join("")}</DeleteResult>`);
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return res.writeHead(204).end();
      }
      if (!current) return xml(404, "<Error><Code>NoSuchKey</Code></Error>");
      const size = current.length;
      const etag = tag(current);
      if (req.method === "HEAD") return res.writeHead(200, { etag, "content-length": size }).end();
      if (req.method !== "GET") return res.writeHead(405).end();
      if (!req.headers.range) return res.writeHead(200, { etag, "content-length": size }).end(current);
      const range = /^bytes=(\d*)-(\d+)$/.exec(req.headers.range);
      const start = range?.[1] ? Number(range[1]) : Math.max(0, size - Number(range?.[2]));
      const end = range?.[1] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (!range || start > end) return res.writeHead(416, { "content-range": `bytes */${size}` }).end();
      res.writeHead(206, { etag, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 }).end(current.subarray(start, end + 1));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, objects, close: () => server.close() };
}
