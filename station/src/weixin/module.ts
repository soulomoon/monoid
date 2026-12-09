// WeChat (ClawBot / iLink) connects as a part of the agents' side (connects/part.ts):
// overview entry, live registrations list, QR login & re-bind routes, and connect lifecycle.
import { Effect, Layer } from "effect";
import { weixinEntry, weixinRoutes } from "../api/routes/weixin.ts";
import { connectsPart } from "../connects/part.ts";
import { Agents } from "../sessions/agents.ts";
import { Parts, Paths, StationConfig } from "../services.ts";
import { makeWeixin } from "./index.ts";

export const WeixinLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const config = yield* StationConfig;
    const parts = yield* Parts;
    const agents = yield* Agents;
    const weixin = yield* connectsPart(makeWeixin, { kind: "weixin", shown: (w, c) => w.shown(c), entry: weixinEntry });
    yield* Effect.promise(() => weixin.registrations.ready());
    // Tell clients this station supports personal WeChat iLink connects.
    parts.overview("weixin", () => true);
    parts.overview("weixinRegistrations", (viewer) => weixin.registrations.of(viewer.email, viewer.workspace));
    parts.routes(
      weixinRoutes({
        weixin,
        config,
        data,
        hub: () => agents.hub,
        overview: (viewer, lang) => agents.overview(viewer, lang),
        place: () => agents.place(),
        heldBy: agents.heldBy,
      }),
    );
  }),
);
