// Telegram bot connects as a part of the agents' side (connects/part.ts): overview entry and pairing codes, the
// connect, pairing and token routes, and connect lifecycle.
import { Effect, Layer } from "effect";
import { telegramEntry, telegramRoutes } from "../api/routes/telegram.ts";
import { connectsPart } from "../connects/part.ts";
import { Agents } from "../sessions/agents.ts";
import { Parts, Paths, StationConfig } from "../services.ts";
import { makeTelegram } from "./index.ts";

export const TelegramLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const config = yield* StationConfig;
    const parts = yield* Parts;
    const agents = yield* Agents;
    const telegram = yield* connectsPart((options) => makeTelegram({ ...options, station: () => agents.place()?.name ?? "" }), {
      kind: "telegram",
      shown: (t, c) => t.shown(c),
      entry: telegramEntry,
    });
    // Tell clients this station supports Telegram bot connects.
    parts.overview("telegram", () => true);
    // The pairing codes a member asked for: only they see them.
    parts.overview("telegramPairings", (viewer) => telegram.pairings.of(viewer.email, viewer.workspace || null));
    parts.routes(
      telegramRoutes({
        telegram,
        config,
        data,
        hub: () => agents.hub,
        overview: (viewer, lang) => agents.overview(viewer, lang),
        place: () => agents.place(),
        heldBy: agents.heldBy,
        busy: (id) => agents.workspaceConnects?.busy(id) ?? false,
        claimedElsewhere: (ws, id) => agents.workspaceConnects?.claimedElsewhere(ws, id) ?? null,
      }),
    );
  }),
);
