import {
  decodeHubConnectorStream, EMPTY_HUB_BODY, encodeHubStream, FLAG_FIN, HUB_CONNECTOR_STREAM_START, HUB_RESET,
  HUB_STREAM_CHUNK_MAX, HUB_STREAM_ID_MAX, HUB_STREAM_WINDOW, hubStreamAddress, type HubConnectorStreamFrame, type HubResetCode,
} from "../../../shared/hub-stream-frame.ts";
import { wall } from "../ops/fibers.ts";
import type { HubClient } from "./hub-client.ts";

export const CONNECTOR_FILE_MAX = 50_000_000;
const STREAM_LIMIT = 8;
const IDLE_MS = 30_000;

type Output = { meta: Record<string, unknown>; bytes: Buffer };
type Transfer = {
  id: number;
  workspace: string;
  sendCredit: number;
  sending: boolean;
  recvCredit: number;
  received: number;
  chunks: Uint8Array[];
  meta: Record<string, unknown> | null;
  wake: (() => void) | null;
  stopDeadline: (() => void) | null;
  resolve: (value: Output) => void;
  reject: (error: Error) => void;
};

export class HubConnectorStreams {
  readonly #hub: HubClient;
  readonly #transfers = new Map<number, Transfer>();
  #next = HUB_CONNECTOR_STREAM_START;

  constructor(hub: HubClient) {
    this.#hub = hub;
    hub.onBinaryFrame((frame) => this.#hear(frame));
    hub.onDisconnected(() => {
      for (const transfer of this.#transfers.values()) this.#fail(transfer, "The Hub connection closed during the file transfer");
      this.#next = HUB_CONNECTOR_STREAM_START;
    });
  }

  open(workspace: string, connectId: string, method: string, params: unknown, body?: AsyncIterable<Uint8Array>): Promise<Output> {
    if (!this.#hub.carriesConnectors(workspace)) return Promise.reject(new Error("This workspace's Hub is not serving connectors"));
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(connectId)) return Promise.reject(new Error("Invalid Hub connector ID"));
    if (this.#transfers.size >= STREAM_LIMIT || this.#next > HUB_STREAM_ID_MAX) return Promise.reject(new Error("The Hub connector has no file streams available"));
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const transfer: Transfer = {
        id, workspace, resolve, reject, sendCredit: HUB_STREAM_WINDOW, sending: body !== undefined, recvCredit: HUB_STREAM_WINDOW, received: 0, chunks: [],
        meta: null, wake: null, stopDeadline: null,
      };
      this.#transfers.set(id, transfer);
      this.#deadline(transfer);
      try {
        this.#send({ kind: "OPEN", id, workspace, station: `$connect:${connectId}`, flags: body ? 0 : FLAG_FIN, meta: { method, params }, body: EMPTY_HUB_BODY });
      } catch (error) {
        this.#fail(transfer, (error as Error).message);
        return;
      }
      if (body !== undefined) void this.#upload(transfer, body).catch((error: Error) => this.#fail(transfer, error.message, HUB_RESET.CANCEL));
    });
  }

  async #upload(transfer: Transfer, body: AsyncIterable<Uint8Array>): Promise<void> {
    const id = transfer.id;
    let total = 0;
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > CONNECTOR_FILE_MAX) throw new Error("The Hub connector file exceeds 50 MB");
      for (let offset = 0; offset < chunk.byteLength;) {
        if (!this.#active(transfer)) return;
        if (transfer.sendCredit === 0) {
          await new Promise<void>((wake) => { transfer.wake = wake; });
          if (!this.#active(transfer)) return;
        }
        const n = Math.min(chunk.byteLength - offset, transfer.sendCredit, HUB_STREAM_CHUNK_MAX);
        transfer.sendCredit -= n;
        this.#send({ kind: "DATA", id, flags: 0, body: chunk.subarray(offset, offset + n) });
        offset += n;
      }
    }
    if (this.#active(transfer)) {
      transfer.sending = false;
      this.#send({ kind: "DATA", id, flags: FLAG_FIN, body: EMPTY_HUB_BODY });
    }
  }

  #hear(bytes: Uint8Array): void {
    const address = hubStreamAddress(bytes);
    if (address === null || address.id < HUB_CONNECTOR_STREAM_START) return;
    const transfer = this.#transfers.get(address.id);
    if (transfer === undefined) return;
    if (!this.#hub.carriesConnectors(transfer.workspace)) {
      this.#fail(transfer, "This workspace's Hub connector is no longer available", HUB_RESET.AUTH_REVOKED);
      return;
    }
    const frame = decodeHubConnectorStream(bytes);
    if (frame === null || frame.flags > FLAG_FIN) {
      this.#fail(transfer, "Invalid Hub connector stream frame", HUB_RESET.PROTOCOL_ERROR);
      return;
    }
    try {
      this.#receive(transfer, frame);
    } catch (error) {
      this.#fail(transfer, (error as Error).message, HUB_RESET.PROTOCOL_ERROR);
    }
  }

  #receive(transfer: Transfer, frame: HubConnectorStreamFrame): void {
    if (frame.kind === "RST") return this.#fail(transfer, frame.reason || `The Hub reset the connector stream (${frame.code})`);
    this.#deadline(transfer);
    if (frame.kind === "WIN") {
      if (frame.flags !== 0 || frame.credit === 0 || transfer.sendCredit + frame.credit > HUB_STREAM_WINDOW) throw new Error("Invalid Hub connector stream credit");
      transfer.sendCredit += frame.credit;
      const wake = transfer.wake;
      transfer.wake = null;
      wake?.();
      return;
    }
    if (frame.kind === "RES" && transfer.meta === null) transfer.meta = frame.meta;
    else if (frame.kind !== "DATA" || transfer.meta === null) throw new Error("Unexpected Hub connector response frame");
    const length = frame.body.byteLength;
    const fin = (frame.flags & FLAG_FIN) !== 0;
    if (length > transfer.recvCredit || transfer.received + length > CONNECTOR_FILE_MAX) throw new Error("The Hub connector response exceeds its file or window limit");
    transfer.recvCredit -= length;
    transfer.received += length;
    if (length > 0) transfer.chunks.push(frame.body);
    if (fin) {
      if (transfer.sending) {
        return this.#fail(transfer, typeof transfer.meta.error === "string" ? transfer.meta.error : "The Hub ended the upload before the file was sent", HUB_RESET.CANCEL);
      }
      this.#finish(transfer);
      transfer.resolve({ meta: transfer.meta, bytes: Buffer.concat(transfer.chunks, transfer.received) });
      return;
    }
    if (transfer.recvCredit <= HUB_STREAM_WINDOW / 2) {
      const credit = HUB_STREAM_WINDOW - transfer.recvCredit;
      transfer.recvCredit += credit;
      this.#send({ kind: "WIN", id: transfer.id, flags: 0, credit });
    }
  }

  #send(frame: HubConnectorStreamFrame): void {
    if (!this.#hub.sendBinary(encodeHubStream(frame))) throw new Error("Hub connector streams are unavailable");
  }

  #deadline(transfer: Transfer): void {
    transfer.stopDeadline?.();
    // timer: expire a connector file transfer after a Hub frame stops making progress.
    transfer.stopDeadline = wall.after(IDLE_MS, () => this.#fail(transfer, "The Hub connector file transfer timed out", HUB_RESET.CANCEL));
  }

  #active(transfer: Transfer): boolean {
    return this.#transfers.get(transfer.id) === transfer;
  }

  #finish(transfer: Transfer): void {
    this.#transfers.delete(transfer.id);
    transfer.stopDeadline?.();
    transfer.wake?.();
  }

  #fail(transfer: Transfer, message: string, reset?: HubResetCode): void {
    if (!this.#active(transfer)) return;
    this.#finish(transfer);
    transfer.reject(new Error(message));
    if (reset !== undefined) {
      this.#hub.sendBinary(encodeHubStream({ kind: "RST", id: transfer.id, flags: 0, code: reset, reason: "" }));
    }
  }
}
