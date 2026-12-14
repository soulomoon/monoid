// Exercise the bytes crossing bsh_ask with the same allocator as the core, including on OPFS.
export function shellAsk(mem, sh, raw = false) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return (name, args) => {
    const op = encoder.encode(name + "\0");
    const input = encoder.encode(JSON.stringify(args));
    const size = BigInt(input.length);
    const bytes = BigInt(op.length);
    const p = mem.alloc(bytes + size + 8n);
    const json = p + bytes;
    const length = json + size;
    function read(reply) {
      if (!reply) return undefined;
      try {
        const view = mem.view(length, 8n);
        const n = new DataView(view.buffer, view.byteOffset, 8).getBigInt64(0, true);
        return raw ? mem.view(reply, n).slice() : JSON.parse(decoder.decode(mem.view(reply, n)));
      } finally { sh.bsh_free(reply) }
    }
    let pending = false;
    try {
      mem.view(p, bytes).set(op);
      mem.view(json, size).set(input);
      const reply = sh.bsh_ask(p, json, size, length);
      if (!(reply instanceof Promise)) return read(reply);
      pending = true;
      return reply.then(read).finally(() => mem.free(p));
    } finally {
      if (!pending) mem.free(p);
    }
  };
}

// The answer's bytes as they are (a `sql.all.bin` frame).
export const shellAskRaw = (mem, sh) => shellAsk(mem, sh, true);

// Finite even if the handler is missing. Long enough for several progress callbacks.
export const heavyRead = "WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<5000) SELECT sum(x) FROM n";
