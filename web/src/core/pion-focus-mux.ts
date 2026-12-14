// Multiplex each browser tab's `client.focus` window IDs onto disjoint core window IDs (>= 1) so
// multiple tabs sharing one worker never overwrite each other's `window: 0`, and closing/reloading
// a tab cleanly releases its focus windows in the core.
export class FocusWindowMux {
  private nextWindow = 0;
  private readonly byClient = new Map<number, Map<number, number>>();

  rewrite(client: number, msg: Record<string, unknown>): Record<string, unknown> {
    if (msg.call !== "client.focus") return msg;
    const rawParams = msg.params;
    if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== "object" || Array.isArray(rawParams))) {
      return msg;
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;
    const rawWin = params.window;
    if (rawWin !== undefined && rawWin !== null && (typeof rawWin !== "number" || !Number.isSafeInteger(rawWin))) {
      return msg;
    }
    const localWin = typeof rawWin === "number" ? rawWin : 0;
    let coreWin: number;
    if (params.closed === true) {
      const wins = this.byClient.get(client);
      const existing = wins?.get(localWin);
      if (existing !== undefined) {
        wins!.delete(localWin);
        if (wins!.size === 0) this.byClient.delete(client);
        coreWin = existing;
      } else {
        coreWin = ++this.nextWindow;
      }
    } else {
      let wins = this.byClient.get(client);
      if (!wins) {
        wins = new Map();
        this.byClient.set(client, wins);
      }
      const existing = wins.get(localWin);
      if (existing !== undefined) {
        coreWin = existing;
      } else {
        coreWin = ++this.nextWindow;
        wins.set(localWin, coreWin);
      }
    }
    return { ...msg, params: { ...params, window: coreWin } };
  }

  release(client: number): number[] {
    const wins = this.byClient.get(client);
    if (!wins) return [];
    this.byClient.delete(client);
    return Array.from(wins.values());
  }

  clear(): void {
    this.byClient.clear();
  }
}
