import { Cause, Effect, Queue } from "effect";
import { HostError, type WsFrame } from "../host.ts";

const MAX_FRAMES = 1024;
const MAX_BYTES = 16 * 1024 * 1024;

/// Drain accepted frames in order before reporting the terminal error or end.
export const makeDuplexInbox = Effect.gen(function* () {
  const queue = yield* Queue.bounded<{ frame: WsFrame; bytes: number }, HostError | Cause.Done>(MAX_FRAMES);
  let queuedBytes = 0;
  return {
    push(frame: WsFrame, bytes: number, close: () => void): void {
      if (queuedBytes + bytes <= MAX_BYTES && Queue.offerUnsafe(queue, { frame, bytes })) {
        queuedBytes += bytes;
      } else if (Queue.failCauseUnsafe(queue, Cause.fail(new HostError("websocket incoming queue overflow")))) {
        close();
      }
    },
    end: () => Queue.endUnsafe(queue),
    fail: (error: HostError) => Queue.failCauseUnsafe(queue, Cause.fail(error)),
    take: Queue.take(queue).pipe(
      Effect.map(({ frame, bytes }) => {
        queuedBytes -= bytes;
        return frame;
      }),
      Effect.catchIf(Cause.isDone, () => Effect.succeed(null)),
    ),
  };
});
