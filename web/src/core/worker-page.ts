// A worker can be busy in SQLite and miss a hello. Its page can still answer a small probe.
// Keep these messages off the channel that carries the core's data.
import { BUILT_AT } from "./built.ts";

export const pageChannel = (tab: string) => new BroadcastChannel(`stillfail-page-${BUILT_AT}-${tab}`);

/** Consume the worker's lock notice here, before the app or the client sees it. */
export function workerPage(worker: Worker, receive: (data: unknown) => void) {
  const events = new AbortController();
  const { signal } = events;
  let tab: string | undefined;
  let channel: BroadcastChannel | undefined;
  let away = false, frozen = false;

  function update() {
    if (away || frozen || signal.aborted) {
      channel?.close();
      channel = undefined;
    } else if (tab && !channel) {
      try {
        const active = channel = pageChannel(tab);
        active.onmessage = ({ data }) => {
          if (active === channel && typeof data?.ask === "string") active.postMessage({ reply: data.ask });
        };
      } catch {
        // The waiting worker can still check the locks without a page reply.
      }
    }
  }

  function stop() {
    events.abort();
    update();
    worker.onmessage = null;
    worker.onerror = null;
  }

  addEventListener("pagehide", () => { away = true; update(); }, { signal });
  addEventListener("pageshow", () => { away = false; update(); }, { signal });
  document.addEventListener("freeze", () => { frozen = true; update(); }, { signal });
  document.addEventListener("resume", () => { frozen = false; update(); }, { signal });
  worker.onmessage = ({ data }) => {
    if (signal.aborted) return;
    if (typeof data?.coreHolder === "string") {
      tab = data.coreHolder;
      update();
      return;
    }
    if (data?.fatal !== undefined || data?.retired) stop();
    receive(data);
  };
  return {
    postMessage: (message: unknown) => worker.postMessage(message),
    terminate() { stop(); worker.terminate(); },
  };
}
