// Monoid Hub streams-v1. Each encoded frame is a single WebSocket binary message.
export const STREAMS_V1 = "streams-v1";
export const FLAG_FIN = 1;
export const FLAG_ZSTD = 2;
export const FLAG_SSE_PRIO = 4;
export const HUB_STREAM_HEAD_MAX = 65_536;
export const HUB_STREAM_CHUNK_MAX = 32_768;
export const HUB_STREAM_TARGETS_MAX = 1024;
export const HUB_STREAM_WINDOW = 262_144;
export const HUB_STREAM_DECOMPRESSED_MAX = 2_097_152;
export const HUB_STREAM_COMPRESS_MIN = 1024;
export const HUB_STREAM_ID_MAX = 0xffff_ffff;
export const HUB_CONNECTOR_STREAM_START = 0x8000_0000;
export const EMPTY_HUB_BODY = new Uint8Array(0);

export const HUB_RESET = {
  CANCEL: 0,
  STATION_OFFLINE: 1,
  CLIENT_GONE: 2,
  AUTH_REVOKED: 3,
  WORKSPACE_LOCKED: 4,
  FORBIDDEN: 5,
  UNSUPPORTED: 6,
  PROTOCOL_ERROR: 7,
  OVERFLOW: 8,
  INTERNAL_ERROR: 9,
} as const;
export type HubResetCode = (typeof HUB_RESET)[keyof typeof HUB_RESET];
export type HubOpenMeta = {
  method: string;
  path: string;
  headers: [string, string][];
  credential?: string;
  sse: boolean;
};
export type HubResMeta = { status: number; headers: [string, string][] };
export type HubStreamFrame = { id: number; flags: number } & (
  | { kind: "OPEN"; workspace: string; station: string; meta: HubOpenMeta; body: Uint8Array }
  | { kind: "RES"; meta: HubResMeta; body: Uint8Array }
  | { kind: "DATA"; body: Uint8Array }
  | { kind: "MDATA"; targets: number[]; body: Uint8Array }
  | { kind: "WIN"; credit: number }
  | { kind: "RST"; code: HubResetCode; reason: string }
);
type ConnectorMeta = { method: string; params: unknown };
export type HubConnectorStreamFrame = Exclude<HubStreamFrame, { kind: "OPEN" | "RES" }> | (
  { id: number; flags: number; body: Uint8Array } & (
    | { kind: "OPEN"; workspace: string; station: string; meta: ConnectorMeta }
    | { kind: "RES"; meta: Record<string, unknown> }
  )
);

const kinds = ["OPEN", "RES", "DATA", "MDATA", "WIN", "RST"] as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// Hermes' TextDecoder predates the fatal option. The round trip is needed only on that host.
const fatalUtf8 = (() => {
  try { decoder.decode(Uint8Array.of(255)); return false; } catch { return true; }
})();
function streamText(bytes: Uint8Array): string {
  const value = decoder.decode(bytes);
  if (!fatalUtf8) {
    const written = encoder.encode(value);
    if (written.length !== bytes.length || !written.every((byte, i) => byte === bytes[i])) throw new Error("invalid UTF-8 in Hub frame");
  }
  return value;
}
const idOf = (id: number) => Number.isInteger(id) && id > 0 && id <= HUB_STREAM_ID_MAX;
const validFlags = (flags: number) => Number.isInteger(flags) && flags >= 0 && flags <= 7;

function headersOf(v: unknown): v is [string, string][] {
  return Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string");
}

function openMeta(v: unknown): v is HubOpenMeta {
  if (v === null || typeof v !== "object") return false;
  const m = v as Partial<HubOpenMeta>;
  return typeof m.method === "string" && typeof m.path === "string" && headersOf(m.headers)
    && (m.credential === undefined || typeof m.credential === "string") && typeof m.sse === "boolean";
}

function resMeta(v: unknown): v is HubResMeta {
  if (v === null || typeof v !== "object") return false;
  const m = v as Partial<HubResMeta>;
  return typeof m.status === "number" && Number.isInteger(m.status) && m.status >= 100 && m.status < 600 && headersOf(m.headers);
}

// Also supplies an id for resetting a malformed frame with a recognizable header.
export function hubStreamAddress(bytes: Uint8Array): { id: number; flags: number } | null {
  if (bytes.length < 8 || bytes[0] !== 1) return null;
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { flags: fields.getUint16(2), id: fields.getUint32(4) };
}

export function decodeHubStream(bytes: Uint8Array): HubStreamFrame | null {
  return decodeStream(bytes, false) as HubStreamFrame | null;
}

export function decodeHubConnectorStream(bytes: Uint8Array): HubConnectorStreamFrame | null {
  return decodeStream(bytes, true) as HubConnectorStreamFrame | null;
}

function connectorMeta(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function decodeStream(bytes: Uint8Array, connector: boolean): HubStreamFrame | HubConnectorStreamFrame | null {
  const address = hubStreamAddress(bytes);
  const kind = kinds[bytes[1]! - 1];
  if (address === null || kind === undefined || !validFlags(address.flags) || (kind === "MDATA" ? address.id !== 0 : !idOf(address.id))) return null;
  if (connector && address.id < HUB_CONNECTOR_STREAM_START) return null;
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  const sizedText = (lengthBytes: 2 | 4) => {
    const n = lengthBytes === 2 ? fields.getUint16(at) : fields.getUint32(at);
    at += lengthBytes;
    if (n > bytes.length - at) throw new RangeError("hub stream field is truncated");
    const value = streamText(bytes.subarray(at, at + n));
    at += n;
    return value;
  };
  try {
    switch (kind) {
      case "OPEN": {
        if (bytes.length > HUB_STREAM_HEAD_MAX) return null;
        const workspace = sizedText(2);
        const station = sizedText(2);
        const meta: unknown = JSON.parse(sizedText(4));
        if (connector) {
          return connectorMeta(meta) && typeof meta.method === "string" && "params" in meta && station.startsWith("$connect:")
            ? { ...address, kind, workspace, station, meta: { method: meta.method, params: meta.params }, body: bytes.subarray(at) }
            : null;
        }
        return openMeta(meta) ? { ...address, kind, workspace, station, meta, body: bytes.subarray(at) } : null;
      }
      case "RES": {
        if (bytes.length > HUB_STREAM_HEAD_MAX) return null;
        const meta: unknown = JSON.parse(sizedText(4));
        if (connector) return connectorMeta(meta) ? { ...address, kind, meta, body: bytes.subarray(at) } : null;
        return resMeta(meta) ? { ...address, kind, meta, body: bytes.subarray(at) } : null;
      }
      case "DATA":
        return bytes.length - at <= HUB_STREAM_CHUNK_MAX ? { ...address, kind, body: bytes.subarray(at) } : null;
      case "MDATA": {
        const count = fields.getUint16(at);
        at += 2;
        const chunk = bytes.length - at - count * 4;
        if (count < 1 || count > HUB_STREAM_TARGETS_MAX || chunk < 0 || chunk > HUB_STREAM_CHUNK_MAX) return null;
        const targets: number[] = [];
        for (let i = 0; i < count; ++i, at += 4) {
          const target = fields.getUint32(at);
          if (!idOf(target)) return null;
          targets.push(target);
        }
        return { ...address, kind, targets, body: bytes.subarray(at) };
      }
      case "WIN":
        return bytes.length === 12 ? { ...address, kind, credit: fields.getUint32(at) } : null;
      case "RST": {
        const code = fields.getUint16(at) as HubResetCode;
        return code <= 9 && bytes.length <= 266 ? { ...address, kind, code, reason: streamText(bytes.subarray(at + 2)) } : null;
      }
    }
  } catch {
    return null;
  }
}

export function encodeHubStream(frame: HubStreamFrame | HubConnectorStreamFrame): Uint8Array {
  const { kind, id, flags } = frame;
  if (!validFlags(flags) || (kind === "MDATA" ? id !== 0 : !idOf(id))) throw new RangeError("invalid hub stream header");
  const make = (payload: number) => {
    const bytes = new Uint8Array(8 + payload);
    const fields = new DataView(bytes.buffer);
    bytes[0] = 1;
    bytes[1] = kinds.indexOf(kind) + 1;
    fields.setUint16(2, flags);
    fields.setUint32(4, id);
    return { bytes, fields };
  };
  switch (kind) {
    case "OPEN":
    case "RES": {
      const meta = encoder.encode(JSON.stringify(frame.meta));
      const workspace = kind === "OPEN" ? encoder.encode(frame.workspace) : null;
      const station = kind === "OPEN" ? encoder.encode(frame.station) : null;
      const size = 4 + meta.length + frame.body.length + (workspace && station ? 4 + workspace.length + station.length : 0);
      if (8 + size > HUB_STREAM_HEAD_MAX) throw new RangeError("hub stream head too large");
      const { bytes, fields } = make(size);
      let at = 8;
      if (workspace && station) {
        fields.setUint16(at, workspace.length);
        bytes.set(workspace, at + 2);
        at += 2 + workspace.length;
        fields.setUint16(at, station.length);
        bytes.set(station, at + 2);
        at += 2 + station.length;
      }
      fields.setUint32(at, meta.length);
      bytes.set(meta, at + 4);
      bytes.set(frame.body, at + 4 + meta.length);
      return bytes;
    }
    case "DATA":
    case "MDATA": {
      if (frame.body.length > HUB_STREAM_CHUNK_MAX) throw new RangeError("hub stream chunk too large");
      const targets = kind === "MDATA" ? frame.targets : null;
      if (targets && (targets.length < 1 || targets.length > HUB_STREAM_TARGETS_MAX || !targets.every(idOf))) {
        throw new RangeError("invalid hub stream targets");
      }
      const prefix = targets ? 2 + 4 * targets.length : 0;
      const { bytes, fields } = make(prefix + frame.body.length);
      if (targets) {
        fields.setUint16(8, targets.length);
        targets.forEach((target, i) => fields.setUint32(10 + 4 * i, target));
      }
      bytes.set(frame.body, 8 + prefix);
      return bytes;
    }
    case "WIN": {
      if (frame.credit !== 0 && !idOf(frame.credit)) throw new RangeError("invalid hub stream credit");
      const { bytes, fields } = make(4);
      fields.setUint32(8, frame.credit);
      return bytes;
    }
    case "RST": {
      const reason = encoder.encode(frame.reason);
      if (!Number.isInteger(frame.code) || frame.code < 0 || frame.code > 9 || reason.length > 256) throw new RangeError("invalid hub stream reset");
      const { bytes, fields } = make(2 + reason.length);
      fields.setUint16(8, frame.code);
      bytes.set(reason, 10);
      return bytes;
    }
  }
}
