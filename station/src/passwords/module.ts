// Third-party password-manager part of the station (beside `vault/module.ts`, not inside it).
import { Effect, Layer } from "effect";
import type { LockState } from "../../../shared/lock.ts";
import { routes as passwordRoutes } from "../api/routes/passwords.ts";
import { seenDevicesOf } from "../cloud/state.ts";
import { wall } from "../ops/fibers.ts";
import { Agents } from "../sessions/agents.ts";
import { sender } from "../sessions/messages.ts";
import { ControlPlane, Events, Parts, Paths, Previous, Store } from "../services.ts";
import { type BoxCert, certOk } from "../vault/crypto.ts";
import { vaultStore } from "../vault/store.ts";
import { Passwords } from "./passwords.ts";
import { passwordTools } from "./tool.ts";

export const PasswordsLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const store = yield* Store;
    const events = yield* Events;
    const parts = yield* Parts;
    const plane = yield* ControlPlane;
    const cloud = plane.state;
    const { hub, cardOutcomes } = yield* Agents;
    // Read-only view of the station's vault store for personal-lock selection outside safe mode
    // (same `VaultsHeld` singleton as `vault/module.ts`; no vault storage is written here).
    const vaults = vaultStore(store.db, (yield* Previous).pid === null);
    const held = {
      version: () => vaults.version(),
      vaults: (w: string) => vaults.vaults(w),
      boxes: (w: string) => vaults.boxes(w),
      certOk: (l: LockState, c: BoxCert) => certOk(l, c) === null,
    };
    const lock = (ws: string, viewer?: { workspace: string; sub: string; email: string; role?: string }): LockState | null => {
      if (viewer !== undefined) seenDevicesOf(cloud).remember(viewer.workspace, viewer.sub, viewer.email.toLowerCase(), viewer.role);
      return cloud.vaultLock(ws, held);
    };
    const passwords = new Passwords({
      db: store.db,
      data,
      home: () => cloud.home(),
      now: () => wall.now(),
      cardOutcomes,
      hub,
      title: (session) => sender(hub, session)[0] ?? null,
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => passwords.close()));
    parts.carry(
      "passwords",
      () => passwords.carried(),
      (what) => passwords.carry(what),
    );
    passwords.listen((r) => {
      events.tell("password-request", r, `password-request\0${r.id}`, { workspace: r.ws, email: r.owner });
    });
    parts.routes(passwordRoutes({ passwords, lock }));
    parts.tools(passwordTools(passwords, (k) => store.getSession(k)?.workspace ?? null));
  }),
);
