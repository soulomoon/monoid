// The station's browsers (browser/service.ts) as a part of the station (parts.ts): the agents'
// tool for their chat's, each session's way to it on the agents' door (proxy.ts), and a chat's going with its chat.
// Where config.json names Farview (farview.ts), the tool gives each chat's Farview instead of its Chrome context.
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Helper, Parts, Paths, ScreenRegistry, StationConfig, Store } from "../services.ts";
import { BrowserAgentHold } from "./agent-hold.ts";
import { browserTools } from "./tool.ts";
import { browserDoor } from "./proxy.ts";
import { Browser } from "./service.ts";
import { FarviewTabs, farviewConfig } from "./farview.ts";
import { setFarviewHelper } from "./farview-screen.ts";
import { readOnly, type Viewer } from "../mesh/credential.ts";
import type { Stream } from "../mesh/native.ts";
import { refusalFields } from "../api/request.ts";
import { type NoticeCode, code } from "../ops/notice-code.ts";
import { sessionSeen } from "../api/seen.ts";
import { pipeTcp, reachLocal } from "../mesh/peer-forward.ts";
import { writeLine } from "../mesh/wire.ts";
import { given } from "../read/views.ts";
import { log } from "../ops/log.ts";
import { Agents } from "../sessions/agents.ts";

type FarviewOpen = { viewer: Viewer; head: any; stream: Stream; reader: { carry: Buffer } };

/// A person's client carried to a Farview tab's host (see where `carryFarview` is used); `reach` is how the host's port is
/// reached (a test's own).
export async function carryFarview(
  { viewer, head, stream, reader }: FarviewOpen,
  deps: { farview: Pick<FarviewTabs, "clientTarget">; store: Parameters<typeof sessionSeen>[0]; reach?: typeof reachLocal },
): Promise<void> {
  const refuse = async (status: number, error: string, errorCode?: NoticeCode) => {
    await writeLine(stream, { status, headers: { "content-type": "application/json" } });
    await stream.write(Buffer.from(JSON.stringify(refusalFields(error, errorCode))));
    await stream.finish();
  };
  const id = typeof head.farview?.screen === "string" ? head.farview.screen : "";
  const target = deps.farview.clientTarget(id);
  if (target === null || !sessionSeen(deps.store, viewer, target.session)) return refuse(404, "no such Farview tab: its chat's browser is not running");
  if (readOnly(viewer)) return refuse(403, "a read-only member does not drive a tab", code("station.refused.browser.readOnly"));
  let socket;
  try {
    socket = await (deps.reach ?? reachLocal)(target.port);
  } catch (error) {
    return refuse(503, `the tab's host does not answer: ${(error as Error).message}`, code("station.refused.browser.hostAway"));
  }
  await writeLine(stream, { status: 200, headers: { "content-type": "application/x-farview" } });
  await pipeTcp(socket, stream, reader.carry);
}

export const BrowserLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const parts = yield* Parts;
    const browser = yield* Browser;
    const config = yield* StationConfig;
    const { data } = yield* Paths;
    const screens = yield* ScreenRegistry;
    const store = yield* Store;
    const helper = yield* Helper;
    const { hub } = yield* Agents;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        browser.useHelper(helper);
        setFarviewHelper(helper);
      }),
      () =>
        Effect.sync(() => {
          browser.useHelper(null);
          setFarviewHelper(null);
        }),
    );
    const hold = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const h = new BrowserAgentHold({
          hub: screens,
          name: (session) => {
            const thread = store.sessionHomeThread(session)?.thread ?? store.recentSessionThreads(session, 1).threads[0]?.thread ?? null;
            const title = (thread ? given(thread) : null) ?? store.getSession(session)?.title?.trim() ?? "";
            return `agent: ${title !== "" ? title : session}`;
          },
        });
        const off = store.subscribe((c) => {
          if (c.type === "session" && store.getSession(c.key)?.running !== true) h.releaseSession(c.key);
          else if (c.type === "sessionRemoved") h.releaseSession(c.key);
        });
        return { h, off };
      }),
      ({ h, off }) => Effect.sync(() => { off(); h.close(); }),
    );
    browser.onAgentAct((session, target, method) => hold.h.act(session, target, method));
    browser.onStopped((session) => hold.h.releaseSession(session));
    // Its agent told, as nothing else tells it: the page it was working in is gone (a renderer the kernel killed for
    // memory says `killed`).
    browser.onCrashed((session, tab) => {
      const why = tab.status === "killed" ? "its page's process was killed (most often by the system, the machine out of memory)" : `it crashed (${tab.status || "no reason given"})`;
      try {
        hub.notify(session, `A tab of your chat's browser${tab.url ? ` (${tab.url})` : ""} stopped: ${why}. Reload it or open it again if you still need it.`);
      } catch (error) {
        log.warn("browser", "a crashed tab's agent not told", { session, error: (error as Error).message });
      }
    });
    const farview = yield* Effect.acquireRelease(
      Effect.sync(() => new FarviewTabs({ dir: join(data, "browser", "farview"), config: () => farviewConfig(config.raw()), screens })),
      (f) => Effect.sync(() => f.close()),
    );
    browser.useFarview(farview);
    // (the chats' tabs an earlier station process left running stay among the screens)
    void farview.resume();
    parts.door(
      browserDoor(browser, {
        hasSession: (s) => {
          const row = store.getSession(s);
          return row !== null && row.archivedAt === null;
        },
      }),
    );
    // An app that draws a Farview tab itself: carried to the tab's host, its bytes both ways as they are (Farview's own
    // protocol: the page's drawing, fonts and pictures to it, a person's taps and words from it). One who only looks
    // is not carried: nothing tells their input from the rest on the way.
    parts.streams("farview", (open) => carryFarview(open, { farview, store }));
    parts.sessionEnded((session) => {
      void browser.closeOf(session);
      void farview.closeOf(session);
    });
    parts.tools(browserTools(browser, () => parts.doorUrl(), farview));
  }),
);
