// The station's logins to command-line tools as a part of the station (parts.ts): each told on
// the event streams as it changes, its screen followed by the pages; one an agent started tells that agent as it asks
// something and as it ends, its cards closed. Its routes (machine-logins) and the agents' `login` tool. A login on
// another station of the workspace (the tool's `station`) is that station's, asked over the station transport
// (`login.call`); it tells the agent here as it asks something and as it ends (`login.told`). A login's page, and a
// profile's sign-in's, opened in the station's own browser for a person to finish there (pages.ts).
import { Effect, Layer } from "effect";
import { pageRoutes, routes } from "../api/routes/logins.ts";
import { Browser } from "../browser/service.ts";
import { Refused } from "../mesh/bus.ts";
import { nameOf, peerNamed } from "../mesh/peer-http.ts";
import { log } from "../ops/log.ts";
import { Agents } from "../sessions/agents.ts";
import { sender } from "../sessions/messages.ts";
import { sees } from "../store/rows.ts";
import { ControlPlane, Events, Parts, Paths, Peers, Readers, ScreenRegistry, Store } from "../services.ts";
import { act, againNotice, endedNotice, loginTools, promptNotice, type Where } from "./tool.ts";
import { Logins, slackPage, type Starter } from "./index.ts";
import { LoginPages } from "./pages.ts";
import { wireLoginCards } from "./card-sync.ts";
import { Fibers } from "../ops/fibers.ts";

export const LoginsLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const store = yield* Store;
    const events = yield* Events;
    const readers = yield* Readers;
    const plane = yield* ControlPlane;
    const parts = yield* Parts;
    const bus = yield* Peers;
    const cloud = plane.state;
    const { hub, place, pages: pageBase, accounts } = yield* Agents;
    const browser = yield* Browser;
    const screens = yield* ScreenRegistry;
    const pages = new LoginPages(browser.station, (changed) => screens.watch(() => changed()));
    const logins = yield* Effect.acquireRelease(
      // (its history read before the station serves)
      Effect.promise(async () => {
        const made = new Logins({ data, clock: hub.clock, pages });
        await made.ready();
        return made;
      }),
      (l) => Effect.promise(() => l.close()),
    );
    accounts.logins.attach(pages);
    const loginLink = (session: string | null, id: string) => {
      const at = session ? store.sessionWs(session) : null;
      const s = pageBase(at);
      if (!s) return null;
      const ws = at ?? s.workspace;
      return `${s.origin}/w/${ws}/s/${s.station}/login/${encodeURIComponent(id)}`;
    };
    /// The logins whose agent was told they ask something (once a time they do).
    const asking = new Set<string>();
    /// This station as an agent on another one is told of a login here.
    const here = (): Where => {
      const id = place()?.station ?? "";
      return { station: id, name: nameOf(cloud, id) };
    };
    // Its cards kept only while their login runs (card-sync.ts): told again until heard, asked of the station they
    // wait on as it is heard from, closed as the one they wait on leaves the workspace.
    const cards = wireLoginCards({
      cards: hub.systemCards,
      fibers: new Fibers("login-cards", hub.clock),
      here: () => place()?.station ?? cloud.state?.station ?? "",
      login: (id) => logins.get(id),
      workspaceOf: (session) => store.sessionWs(session) ?? null,
      cloud,
      bus,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => cards.close()));
    const cardSync = cards.sync;
    /// What a login another station's agent started tells it (its session there): as it asks something, as it ends.
    const tellPeer = (starter: Starter, id: string, text: string, ended: boolean) => {
      const peer = starter.peer;
      if (!peer) return;
      cardSync.tell(peer.station, { method: "login.told", workspace: starter.workspace, session: peer.session, login: id, ended, text });
    };
    /// The ends told here by other stations lately (one told again after its answer was lost is told its agent once).
    const toldEnded = new Set<string>();
    const unlisten = [
      logins.changes((change) => {
        const login = logins.get(change.login);
        if (!login) return;
        events.machineLogins({ login }, { login: Logins.limited(login) }, `login\0${login.id}`, login.workspace ?? null);
        // Asking something again after its person's browser step (az picking a subscription, say): its agent answers. An
        // agent whose call waits on it is told by that call.
        const asks = login.waiting && login.paste !== true && login.endedAt === undefined && logins.hadBrowserStep(login.id);
        const tell = asks && !asking.has(login.id) && !logins.heard(login.id);
        if (tell && login.chat) {
          try {
            hub.notify(login.chat, promptNotice(logins, login, loginLink(login.chat, login.id)));
          } catch (error) {
            log.warn("logins", "an agent was not told its login asks something", { login: login.id, error: (error as Error).message });
          }
        }
        const starter = logins.starterOf(login.id);
        if (tell && starter?.peer) tellPeer(starter, login.id, promptNotice(logins, login, loginLink(null, login.id), here()), false);
        if (asks) asking.add(login.id);
        else asking.delete(login.id);
      }),
      // Started again by a person from its card: the agent it is for answers what it asks, its card already following it.
      logins.onAgain(({ from, login, starter, by, byCode }) => {
        if (starter.peer) return tellPeer(starter, login.id, againNotice(from, login, by, here(), byCode), false);
        if (!starter.chat) return;
        try {
          hub.notify(starter.chat, againNotice(from, login, by, null, byCode));
        } catch (error) {
          log.warn("logins", "an agent was not told its login was started again", { login: login.id, error: (error as Error).message });
        }
      }),
      // Told: the agent that started it, and each that posted its card (one may post a card for a login under way).
      logins.onEnded((login, starter) => {
        // Another station's agent started it: told there, where its cards are.
        if (starter.peer) return tellPeer(starter, login.id, endedNotice(login, loginLink(null, login.id), here()), true);
        let carded: string[] = [];
        try {
          carded = store.closeLoginCards(login.id);
        } catch (error) {
          log.warn("logins", "a login's cards were not closed", { login: login.id, error: (error as Error).message });
        }
        // Switched to its code-pasting login from its card: its agent is told of that one (onAgain), its card follows it.
        if (login.state === "cancelled" && login.again !== undefined) return;
        for (const session of new Set([...(starter.chat ? [starter.chat] : []), ...carded])) {
          try {
            hub.notify(session, endedNotice(login, loginLink(session, login.id)));
          } catch (error) {
            log.warn("logins", "an agent was not told a login ended", { login: login.id, session, error: (error as Error).message });
          }
        }
      }),
    ];
    // A Slack login card: shown only for a login waiting for a code from its page or entered on a device code's page,
    // that page and the device code on it (its field handed to the login).
    hub.logins = {
      page: (id) => {
        const login = logins.get(id);
        return login ? slackPage(login) : null;
      },
      answer: (id, code, by) => void logins.answer(id, code, by),
      deadline: (id) => logins.deadline(id),
      live: cards.live,
    };
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      unlisten.forEach((stop) => stop());
      hub.logins = null;
    }));
    // A login's screen, followed on the event streams (`login=`).
    events.follow({ loginScreen: (id, send, viewer) => {
      const login = logins.get(id);
      return login !== null && sees(viewer, login.workspace ?? null) ? logins.follow(id, send) : () => {};
    } });
    parts.routes(routes(() => logins));
    parts.routes(pageRoutes(() => logins, () => accounts));
    // The chat's starter: whom the agent works for.
    const starterOf = (session: string): Starter => {
      const row = store.getSession(session);
      // (a platform's starter, `slack:<connect>:<user>`, by the email it said of them: sessions/starter.ts)
      const email = hub.memberEmailOf(session) ?? row?.createdBy ?? "";
      // Its chat's name, as the chat list calls it (sender).
      let chatTitle: string | null = null;
      try {
        chatTitle = sender(hub, session)[0];
      } catch {}
      if (chatTitle === session) chatTitle = null;
      return { by: { email, name: readers.names.get(email) ?? "" }, workspace: row?.ws ?? place()?.workspace ?? null, chat: session, chatTitle };
    };
    // Another station's agent logging this one in: its call acted on here, on the logins it started; and a login of
    // this station's agents on another one telling them of it.
    bus.on("login.", async (peer, request, workspace) => {
      if (request?.method === "login.call") {
        const args = request.args && typeof request.args === "object" ? (request.args as Record<string, unknown>) : {};
        const session = typeof request.session === "string" ? request.session : "";
        const by = request.by && typeof request.by.email === "string" ? { email: String(request.by.email), name: String(request.by.name ?? "") } : { email: "", name: "" };
        const chatTitle = typeof request.chatTitle === "string" ? request.chatTitle : null;
        const starter = (): Starter => ({ by, workspace: workspace ?? null, chat: null, chatTitle, peer: { station: peer, session } });
        try {
          const text = await act(logins, args, { starter, link: (id) => loginLink(null, id), where: here(), mine: (id) => logins.starterOf(id)?.peer?.station === peer });
          return { text };
        } catch (error) {
          throw new Refused((error as Error).message);
        }
      }
      if (request?.method === "login.state") {
        // What a login here says of itself to a station whose cards wait on it (card-sync.ts).
        return { state: cards.state(request.login, workspace ?? null) };
      }
      if (request?.method === "login.told") {
        const session = typeof request.session === "string" ? request.session : "";
        if (!store.getSession(session) || typeof request.text !== "string") throw new Refused("no such session");
        if (request.ended === true && typeof request.login === "string") {
          const key = `${peer}\0${request.login}\0${session}`;
          if (toldEnded.has(key)) return {};
          toldEnded.add(key);
          if (toldEnded.size > 256) toldEnded.delete(toldEnded.values().next().value!);
          try {
            store.closeLoginCards(request.login);
          } catch (error) {
            log.warn("logins", "a login's cards were not closed", { login: request.login, error: (error as Error).message });
          }
        }
        hub.notify(session, request.text);
        return {};
      }
      throw new Refused(`unknown method ${String(request?.method)}`);
    });
    parts.tools(
      loginTools({
        logins: () => logins,
        starter: starterOf,
        link: (session, id) => loginLink(session, id),
        remote: async (station, session, args) => {
          const { id } = peerNamed(cloud, station);
          const starter = starterOf(session);
          const { station: _, ...rest } = args;
          try {
            const answer = await bus.ask(id, { method: "login.call", workspace: starter.workspace, session, by: starter.by, chatTitle: starter.chatTitle ?? null, args: rest, wake: true });
            if (typeof answer?.text !== "string") throw new Error(`${nameOf(cloud, id)} gave no answer`);
            return answer.text;
          } catch (error) {
            // A station from before this has no `login.call`: told so, not as the login's own failure.
            if (error instanceof Refused && /unknown|not found|no such method/i.test(error.message) && /login/i.test(error.message)) throw new Error(`${nameOf(cloud, id)} runs a still.fail that cannot be logged in from another station yet: update it, or log in on it from a chat of its own`);
            throw error;
          }
        },
      }),
    );
  }),
);
