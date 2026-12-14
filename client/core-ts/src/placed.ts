// The files an agent's message places in its text (`![](shot.png)`, `[the report](report.pdf)`), by the file name its
// links and images give (views.ts drawn(): a message's `placed`), and the images beside one a chat's preview shows, in
// the order its page shows them (the `imageNear` view): told only for the one open, not the chat's every image.

/** The file a link or image in the text names, by its file name (the last part of its path): `shot.png`, `/w/shot.png`, `file:///w/shot.png`. */
export function nameOf(url: string): string {
  let u = url.trim().replace(/^file:\/\//, "");
  try { u = decodeURIComponent(u); } catch { /* kept as written */ }
  return u.slice(u.lastIndexOf("/") + 1);
}

/**
 * Which of a message's files its text places, by the name its links and images give, in the order it names them, and
 * the rest, shown below the text. Code is passed over: a name in it places nothing.
 */
export function placeFiles<F extends { name: string }>(text: string, files: F[] | undefined): { placed: Map<string, F>; rest: F[] } {
  const placed = new Map<string, F>();
  if (!files?.length || !text) return { placed, rest: files ?? [] };
  const prose = text.replace(/^ {0,3}(`{3,}|~{3,})[^]*?(^ {0,3}\1|(?![^]))/gm, "").replace(/(`+)[^]*?\1/g, "");
  for (const [, url] of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
    const name = nameOf(url!);
    const file = files.find((f) => f.name === name);
    if (file) placed.set(name, file);
  }
  const used = new Set<F>(placed.values());
  return { placed, rest: files.filter((f) => !used.has(f)) };
}

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;

/** A file the preview shows as an image (and steps between). */
export const isImage = (name: string): boolean => IMAGE.test(name);

// deno-lint-ignore no-explicit-any
type J = any;

type Picture = { file: J; row: string; suffix: string; seq?: number };
type Near = { before?: J; after?: J; beforeAt?: string; afterAt?: string; index?: number; count: number };
type Delivery = {
  outgoing(seq: number): string | undefined;
  sent(): Iterable<[number, string]>;
  upload(path: unknown): string | undefined;
};
const key = (path: string, place: string) => `${path.length}:${path}${place}`;

/// One retained order per chat. Only sent identities change as the bounded
/// delivery map turns over, so resolve them at lookup, including duplicate ts.
export class ImageOrder {
  readonly #images: Picture[] = [];
  readonly #first = new Map<string, number>();
  readonly #places = new Map<string, number[]>();
  readonly #sent = new Map<string, number>();

  append(m: J): void {
    const row = typeof m?.outgoing === "string" && m.outgoing !== "" ? `o:${m.outgoing}` : `m:${m?.ts ?? ""}`;
    this.#message(m, row, typeof m?.seq === "number" ? m.seq : undefined);
  }

  #message(m: J, row: string, seq?: number): void {
    const add = (files: J[], suffix: string) => {
      for (const file of files) {
        if (!file || typeof file !== "object" || typeof file.name !== "string" || typeof file.owner !== "string" || !isImage(file.name)) continue;
        const i = this.#images.length;
        this.#images.push({ file, row, suffix, seq });
        const path = file.path;
        if (typeof path !== "string") continue;
        if (!this.#first.has(path)) this.#first.set(path, i);
        const at = key(path, row + suffix);
        const hits = this.#places.get(at);
        if (hits) hits.push(i);
        else this.#places.set(at, [i]);
        if (seq !== undefined) {
          const sent = key(path, seq + suffix);
          if (!this.#sent.has(sent)) this.#sent.set(sent, i);
        }
      }
    };
    const files: J[] = Array.isArray(m?.attachments) ? m.attachments : [];
    const quotes: J[] = Array.isArray(m?.quotes) ? m.quotes : [];
    const quoted = new Set<string>();
    quotes.forEach((q, i) => {
      if (typeof q?.file !== "string" || q.file === "") return;
      quoted.add(q.file);
      const file = files.find((f) => f?.name === q.file);
      if (file !== undefined) add([file], `/q:${i}`);
    });
    // Quotes precede the files placed in the text, then the remaining files below it.
    const beside = files.filter((f) => !quoted.has(f?.name));
    const placed: string[] = Array.isArray(m?.placed) ? m.placed : [];
    const first = placed.flatMap((n) => beside.filter((f) => f?.name === n).slice(0, 1));
    add(first, "/f");
    add(beside.filter((f) => !first.includes(f)), "/f");
  }

  #find(path: string, at?: string, delivery?: Delivery): number | undefined {
    if (at === undefined) return this.#first.get(path);
    let index = this.#places.get(key(path, at))?.find((i) => {
      const seq = this.#images[i]!.seq;
      return seq === undefined || !delivery?.outgoing(seq);
    });
    if (delivery && at.startsWith("o:")) {
      for (const [seq, id] of delivery.sent()) {
        if (!id || !at.startsWith(`o:${id}/`)) continue;
        const i = this.#sent.get(key(path, seq + at.slice(id.length + 2)));
        if (i !== undefined && (index === undefined || i < index)) index = i;
      }
    }
    return index;
  }

  near(path: string, at: string | undefined, outbox: unknown, delivery?: Delivery): Near {
    const tail = new ImageOrder();
    if (Array.isArray(outbox)) for (const o of outbox) tail.#message(o, `o:${o?.id ?? ""}`);
    const n = this.#images.length;
    const count = n + tail.#images.length;
    let index = this.#find(path, at, delivery);
    if (index === undefined) {
      const i = tail.#find(path, at);
      if (i === undefined) return { count };
      index = n + i;
    }
    const item = (i: number) => {
      const entry = i < n ? this.#images[i] : tail.#images[i - n];
      if (!entry) return undefined;
      const { file, row, suffix, seq } = entry;
      const id = seq === undefined ? undefined : delivery?.outgoing(seq);
      const upload = i < n ? delivery?.upload(file.path) : undefined;
      return { file: upload === undefined ? file : { ...file, upload }, at: (id ? `o:${id}` : row) + suffix };
    };
    const before = item(index - 1);
    const after = item(index + 1);
    return {
      ...(before === undefined ? {} : { before: before.file, ...(at === undefined ? {} : { beforeAt: before.at }) }),
      ...(after === undefined ? {} : { after: after.file, ...(at === undefined ? {} : { afterAt: after.at }) }),
      index, count,
    };
  }
}

export function near(chat: J, path: string, at?: string): Near {
  const order = new ImageOrder();
  for (const m of Array.isArray(chat?.messages) ? chat.messages : []) order.append(m);
  return order.near(path, at, chat?.outbox);
}
