// A page can freeze with or without entering the back/forward cache. Release the worker
// on the first event and wait for both conditions to clear before starting another.
export interface PageLife {
  leave(): void;
  suspend(): void;
  resume(): void;
}

type Events = Pick<EventTarget, "addEventListener">;

export function pageLife(page: Events, doc: Events, life: PageLife): () => boolean {
  let cached = false, frozen = false;
  const suspended = () => cached || frozen;

  function update(inCache: boolean, isFrozen: boolean) {
    const was = suspended();
    cached = inCache;
    frozen = isFrozen;
    if (was === suspended()) return;
    if (was) life.resume();
    else life.suspend();
  }

  doc.addEventListener("freeze", () => update(cached, true));
  doc.addEventListener("resume", () => update(cached, false));
  page.addEventListener("pagehide", (event) => {
    if ((event as PageTransitionEvent).persisted) update(true, frozen);
    else if (!suspended()) life.leave();
  });
  page.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) update(false, frozen);
  });
  return suspended;
}
