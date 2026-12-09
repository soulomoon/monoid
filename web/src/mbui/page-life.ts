// A page of the app hidden and shown again (src/mbui/core.ts): as it is hidden (`pagehide`) it lets go of what it asked
// of the core (`bye`: the worker drops its client, and the core its subscriptions); kept by the browser (its
// back/forward cache) and shown again (`pageshow` with `persisted`), the same page, its app still holding what it had
// asked, asks the core again (`rejoin`), as it does when another tab's worker takes the core over. A page shown again
// that never said goodbye (the core not started) asks nothing again.

/** What a page does as it is hidden (`bye`: true when it let go of the core) and shown again from the cache. */
export interface PageLife {
  bye(): boolean;
  rejoin(): void;
}

export function pageLife(page: Pick<EventTarget, "addEventListener">, life: PageLife): void {
  let gone = false;
  page.addEventListener("pagehide", () => {
    if (life.bye()) gone = true;
  });
  page.addEventListener("pageshow", (event) => {
    if (!(event as PageTransitionEvent).persisted || !gone) return;
    gone = false;
    life.rejoin();
  });
}
