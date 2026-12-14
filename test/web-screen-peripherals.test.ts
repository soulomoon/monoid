import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { DEAD_ZONE, MIC_SAMPLES, PAD_MS, PcmChunker, ScreenPeripherals, ScreenViews, padDue, padGone, padInput, resample, type PadRead } from "../web/src/mbui/screen-peripherals.ts";

const opened = (v: ScreenViews, id = 7, view = "mbui-1") => v.fromApp({ id, call: "screen.view", params: { station: "ws/st", screen: "desktop", view } });
const state = (v: ScreenViews, s: Record<string, unknown>, id = 7) => v.fromCore({ id, value: { state: { phase: "live", control: true, ...s } } });
const mic = (active: boolean, epoch = 3) => ({ available: true, active, epoch });

test("the microphone goes to a view only while it drives, is shared and something there records it", () => {
  const v = new ScreenViews();
  opened(v);
  assert.equal(v.micFor(), null);
  state(v, { mic: mic(true) });
  // not shared yet
  assert.equal(v.micFor(), null);
  assert.equal(v.fromApp({ id: 8, call: "screen.micOn", params: { view: "mbui-1", on: true } }), true);
  assert.deepEqual(v.micFor(), { view: "mbui-1", epoch: 3 });
  // its recording over
  state(v, { mic: mic(false) });
  assert.equal(v.micFor(), null);
  state(v, { mic: mic(true, 4) });
  assert.deepEqual(v.micFor(), { view: "mbui-1", epoch: 4 });
  // only looking (the core says no mic then)
  state(v, { control: false });
  assert.equal(v.micFor(), null);
  state(v, { mic: mic(true, 4) });
  assert.ok(v.micFor());
  // not live
  state(v, { phase: "reconnecting", mic: mic(true, 4) });
  assert.equal(v.micFor(), null);
  state(v, { mic: mic(true, 4) });
  // a virtual microphone not available is never active
  state(v, { mic: { available: false, active: true, epoch: 4 } });
  assert.equal(v.micFor(), null);
  state(v, { mic: mic(true, 4) });
  // unshared
  v.fromApp({ id: 9, call: "screen.micOn", params: { view: "mbui-1", on: false } });
  assert.equal(v.micFor(), null);
  v.fromApp({ id: 10, call: "screen.micOn", params: { view: "mbui-1", on: true } });
  assert.ok(v.micFor());
  // the view's call cancelled (out of sight) or answered (ended): gone
  v.fromApp({ id: 7, cancel: true });
  assert.equal(v.micFor(), null);
  opened(v, 11);
  v.fromApp({ id: 12, call: "screen.micOn", params: { view: "mbui-1", on: true } });
  state(v, { mic: mic(true) }, 11);
  assert.ok(v.micFor());
  assert.equal(v.fromCore({ id: 11, ok: null }), true);
  assert.equal(v.micFor(), null);
  // another call's values change nothing
  assert.equal(v.fromCore({ id: 99, value: { state: { phase: "live", control: true } } }), false);
});

test("the page opens the microphone as it is wanted and lets go of it in the same turn as it is not", async () => {
  const stopped: string[] = [];
  const asked: unknown[] = [];
  const track = { stop: () => stopped.push("track") };
  const nav = globalThis.navigator as unknown as { mediaDevices?: unknown };
  const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let resolve: (s: unknown) => void = () => undefined;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { ...nav, mediaDevices: { getUserMedia: (c: unknown) => (asked.push(c), new Promise((r) => (resolve = r))) } },
  });
  try {
    const posted: unknown[] = [];
    const p = new ScreenPeripherals({ post: (m) => posted.push(m), canvas: () => null });
    p.fromApp({ id: 7, call: "screen.view", params: { view: "mbui-1" } });
    p.fromCore({ id: 7, value: { state: { phase: "live", control: true, mic: mic(true) } } });
    assert.equal(asked.length, 0);
    p.fromApp({ id: 8, call: "screen.micOn", params: { view: "mbui-1", on: true } });
    assert.equal(asked.length, 1);
    assert.equal(p.micView, "mbui-1");
    // the recording over before the browser answered: let go of; what comes after is stopped as it comes
    p.fromCore({ id: 7, value: { state: { phase: "live", control: true, mic: mic(false) } } });
    assert.equal(p.micView, null);
    resolve({ getTracks: () => [track] });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.deepEqual(stopped, ["track"]);
    assert.equal(posted.length, 0);
  } finally {
    if (had) Object.defineProperty(globalThis, "navigator", had);
  }
});

test("the microphone's samples go as 20 ms packets of 48 kHz mono s16le, clipped", () => {
  const out: Uint8Array[] = [];
  const c = new PcmChunker((b) => out.push(b));
  c.push(new Float32Array(MIC_SAMPLES - 1).fill(0.5));
  assert.equal(out.length, 0);
  c.push(new Float32Array([2, -2, Number.NaN]));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.length, 1920);
  const d = new DataView(out[0]!.buffer);
  assert.equal(d.getInt16(0, true), Math.round(0.5 * 0x7fff));
  assert.equal(d.getInt16((MIC_SAMPLES - 1) * 2, true), 0x7fff);
  // the rest begins the next one
  c.push(new Float32Array(MIC_SAMPLES - 2));
  assert.equal(out.length, 2);
  assert.equal(new DataView(out[1]!.buffer).getInt16(0, true), -0x8000);
  assert.equal(resample(new Float32Array(441), 44_100).length, 480);
});

test("an active microphone epoch change drops the partial packet and sends new samples without waiting", async (t) => {
  type Processor = { connect(): void; onaudioprocess?: (e: { inputBuffer: { getChannelData(): Float32Array } }) => void };
  let processor: Processor | undefined;
  const globals = {
    navigator: {
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    },
    AudioContext: class {
      sampleRate = 48_000;
      destination = {};
      createMediaStreamSource() {
        return { connect: (node: { connect(): void }) => node };
      }
      createScriptProcessor() {
        processor = { connect: () => undefined };
        return processor;
      }
      async close() {}
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const packets: { withBytes: { params: { epoch: number } }; bytes: Uint8Array }[] = [];
  const page = new ScreenPeripherals({ post: (m) => packets.push(m as typeof packets[number]), canvas: () => null });
  const say = (epoch: number) => page.fromCore({ id: 7, value: { state: { phase: "live", control: true, mic: mic(true, epoch) } } });
  const audio = (length: number, sample: number) => {
    const samples = new Float32Array(length).fill(sample);
    processor!.onaudioprocess!({ inputBuffer: { getChannelData: () => samples } });
  };
  opened(page.views);
  page.fromApp({ id: 8, call: "screen.micOn", params: { view: "mbui-1", on: true } });
  say(3);
  await Promise.resolve();
  audio(MIC_SAMPLES - 1, 0.5);
  assert.equal(packets.length, 0);
  say(4);
  audio(1, -0.5);
  assert.equal(packets.length, 0, "samples from the previous epoch must not complete this packet");
  audio(MIC_SAMPLES - 1, -0.25);
  assert.deepEqual(packets.map((p) => p.withBytes.params.epoch), [4]);
  const pcm = new DataView(packets[0]!.bytes.buffer);
  assert.equal(pcm.getInt16(0, true), -0x4000, "the first sample after the change is kept");
  for (let at = 2; at < pcm.byteLength; at += 2) assert.equal(pcm.getInt16(at, true), -0x2000);
  page.stop();
});

for (const failure of ["context", "fallback", null] as const) {
  const title = failure === null
    ? "a rejected microphone worklet releases its URL and uses the fallback"
    : `the page releases the microphone when its ${failure} setup fails`;
  test(title, async (t) => {
    const stream = Promise.withResolvers<{ getTracks(): { stop(): void }[] }>();
    let stopped = 0;
    let closed = 0;
    let connected = false;
    let moduleUrl: string | undefined;
    const revoked = t.mock.method(URL, "revokeObjectURL");
    const globals = {
      navigator: { mediaDevices: { getUserMedia: () => stream.promise } },
      AudioContext: class {
        constructor() {
          if (failure === "context") throw new Error("AudioContext unavailable");
        }
        destination = {};
        audioWorklet = {
          async addModule(url: string) {
            moduleUrl = url;
            throw new Error("AudioWorklet module unavailable");
          },
        };
        createMediaStreamSource() {
          return { connect: (node: { connect(): void }) => node };
        }
        createScriptProcessor() {
          if (failure === "fallback") throw new Error("ScriptProcessor unavailable");
          return { connect: () => { connected = true; } };
        }
        async close() { closed++; }
      },
    };
    for (const [name, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { configurable: true, value });
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, name, previous);
        else Reflect.deleteProperty(globalThis, name);
      });
    }
    const page = new ScreenPeripherals({ post: () => undefined, canvas: () => null });
    opened(page.views);
    page.fromApp({ id: 8, call: "screen.micOn", params: { view: "mbui-1", on: true } });
    page.fromCore({ id: 7, value: { state: { phase: "live", control: true, mic: mic(true) } } });
    assert.equal(page.micView, "mbui-1");
    stream.resolve({ getTracks: () => [{ stop: () => { stopped++; } }] });
    await new Promise<void>((done) => setImmediate(done));

    if (failure !== "context") {
      assert.ok(moduleUrl);
      assert.deepEqual(revoked.mock.calls.map((call) => call.arguments), [[moduleUrl]]);
    }
    if (failure === null) {
      assert.equal(connected, true);
      assert.equal(page.micView, "mbui-1");
      assert.equal(stopped, 0);
      assert.equal(closed, 0);
      page.stop();
    }
    assert.equal(page.micView, null);
    assert.equal(stopped, 1);
    assert.equal(closed, failure === "context" ? 0 : 1);
  });
}

test("a controller's state: its buttons' bits, its sticks past the dead zone, its triggers; sent as it changes, or held off rest", () => {
  const buttons = Array.from({ length: 17 }, (_, i) => ({ pressed: i === 0 || i === 16, value: i === 7 ? 0.75 : i === 0 ? 1 : 0 }));
  const input = padInput({ index: 1, connected: true, mapping: "standard", buttons, axes: [DEAD_ZONE / 2, -0.5, 1.5, 0] });
  assert.deepEqual(input, { t: "gamepad", index: 1, connected: true, buttons: 1 | (1 << 16), lx: 0, ly: -0.5, rx: 1, ry: 0, lt: 0, rt: 0.75 });
  assert.equal(padDue(input, undefined, 0), true);
  const sent = { input: JSON.stringify(input), at: 100 };
  // held off rest: again once PAD_MS went by
  assert.equal(padDue(input, sent, 100 + PAD_MS / 2), false);
  assert.equal(padDue(input, sent, 100 + PAD_MS), true);
  // at rest: only as it changes
  const rest = padInput({ index: 0, connected: true, mapping: "standard", buttons: [], axes: [] });
  assert.equal(padDue(rest, { input: JSON.stringify(rest), at: 0 }, 10_000), false);
  assert.equal(padDue({ ...rest, buttons: 2 }, { input: JSON.stringify(rest), at: 0 }, 1), true);
  assert.deepEqual(padGone(2), { t: "gamepad", index: 2, connected: false, buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 });
});

test("the pointer is held for the view whose app holds it, its controllers go to the view last given input", () => {
  const v = new ScreenViews();
  opened(v, 1, "a");
  opened(v, 2, "b");
  state(v, {}, 1);
  state(v, { pointerLock: true }, 2);
  assert.equal(v.wantsPointerLock("a"), false);
  assert.equal(v.wantsPointerLock("b"), true);
  assert.equal(v.padView(), "b");
  v.fromApp({ id: 3, call: "screen.input", params: { view: "a", input: { t: "pointer", kind: "move", x: 0.25, y: 0.75, buttons: 0 } } });
  assert.equal(v.padView(), "a");
  assert.deepEqual(v.of("a")?.at, { x: 0.25, y: 0.75 });
  state(v, { pointerLock: false }, 2);
  assert.equal(v.wantsPointerLock("b"), false);
  state(v, { control: false }, 1);
  state(v, { control: false }, 2);
  assert.equal(v.padView(), null);
});

const heldPad: PadRead = { index: 0, connected: true, mapping: "standard", buttons: [{ pressed: true, value: 1 }], axes: [] };

for (const lostControl of [true, false]) {
  test(lostControl ? "a pointer lock granted after control ends is released" : "a pointer lock granted to a live view stays held", (t) => {
    let requested = 0;
    let exits = 0;
    const canvas = { requestPointerLock: () => { requested++; } };
    const doc = new class extends EventTarget {
      pointerLockElement: typeof canvas | null = null;
      exitPointerLock(): void {
        exits++;
        this.pointerLockElement = null;
        this.dispatchEvent(new Event("pointerlockchange"));
      }
    }();
    const target = new EventTarget();
    const globals = { document: doc, addEventListener: target.addEventListener.bind(target) };
    for (const [name, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { configurable: true, value });
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, name, previous);
        else Reflect.deleteProperty(globalThis, name);
      });
    }
    const page = new ScreenPeripherals({ post: () => undefined, canvas: () => canvas as unknown as HTMLCanvasElement });
    page.fromApp({ id: 7, call: "screen.view", params: { view: "mbui-1" } });
    page.fromCore({ id: 7, value: { state: { phase: "live", control: true, pointerLock: true } } });
    page.fromApp({ id: 8, call: "screen.input", params: { view: "mbui-1", input: { t: "pointer", kind: "down" } } });
    assert.equal(requested, 1);
    if (lostControl) {
      page.fromApp({ id: 7, cancel: true });
      assert.equal(exits, 0, "the browser has not granted the lock yet");
    }
    doc.pointerLockElement = canvas;
    doc.dispatchEvent(new Event("pointerlockchange"));
    assert.equal(doc.pointerLockElement, lostControl ? null : canvas);
    assert.equal(exits, lostControl ? 1 : 0);
  });
}

/// A page whose canvas holds the pointer for view "mbui-1" (the browser granted it), the pointer's events dispatched as
/// the window gets them and the inputs sent kept.
function lockedPage(t: TestContext, twoViews = false) {
  const canvas = { requestPointerLock: () => undefined };
  const doc = new class extends EventTarget {
    pointerLockElement: typeof canvas | null = null;
    exitPointerLock(): void {
      this.pointerLockElement = null;
      this.dispatchEvent(new Event("pointerlockchange"));
    }
  }();
  const target = new EventTarget();
  const globals = { document: doc, addEventListener: target.addEventListener.bind(target) };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const inputs: Array<{ view: string; input: Record<string, unknown> }> = [];
  const page = new ScreenPeripherals({
    post: (message) => {
      const m = message as { call: string; params: { view: string; input: Record<string, unknown> } };
      if (m.call === "screen.input") inputs.push(m.params);
    },
    canvas: () => canvas as unknown as HTMLCanvasElement,
  });
  if (twoViews) {
    page.fromApp({ id: 6, call: "screen.view", params: { view: "mbui-other" } });
    page.fromCore({ id: 6, value: { state: { phase: "live", control: true, pointerLock: true } } });
  }
  page.fromApp({ id: 7, call: "screen.view", params: { view: "mbui-1" } });
  page.fromCore({ id: 7, value: { state: { phase: "live", control: true, pointerLock: true } } });
  page.fromApp({ id: 8, call: "screen.input", params: { view: "mbui-1", input: { t: "pointer", kind: "down", x: 0.5, y: 0.5, buttons: 1 } } });
  page.fromApp({ id: 9, call: "screen.input", params: { view: "mbui-1", input: { t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0 } } });
  doc.pointerLockElement = canvas;
  doc.dispatchEvent(new Event("pointerlockchange"));
  return {
    inputs, page,
    held: () => doc.pointerLockElement === canvas,
    pointer: (type: string, buttons: number, button = -1, movementX = 0) =>
      target.dispatchEvent(Object.assign(new Event(type), { button, buttons, movementX, movementY: 0 })),
    /// the browser lets the lock go by itself (Esc, the window out of focus)
    lost: () => {
      doc.pointerLockElement = null;
      doc.dispatchEvent(new Event("pointerlockchange"));
    },
  };
}

test("the pointer stays with the screen that acquired it while another screen also requests a lock", (t) => {
  const p = lockedPage(t, true);
  assert.equal(p.held(), true);
  p.page.fromCore({ id: 6, value: { state: { phase: "live", control: true, pointerLock: true } } });
  assert.equal(p.held(), true);
  p.pointer("pointerdown", 1);
  assert.equal(p.inputs.at(-1)?.view, "mbui-1");
  assert.equal(p.inputs.at(-1)?.input.relative, true);

  p.page.fromCore({ id: 7, value: { state: { phase: "live", control: true, pointerLock: false } } });
  assert.equal(p.held(), false);
  assert.equal(p.inputs.at(-1)?.view, "mbui-1");
  assert.equal(p.inputs.at(-1)?.input.kind, "up");
});

test("buttons pressed while the pointer is held are sent up as the browser lets the lock go before their up", (t) => {
  const p = lockedPage(t);
  p.pointer("pointerdown", 2);
  p.pointer("pointermove", 6, 1);
  assert.deepEqual(p.inputs.map((i) => [i.input.kind, i.input.buttons]), [["down", 2], ["down", 6]]);
  p.lost();
  assert.deepEqual(p.inputs.slice(2), [4, 0].map((buttons) => ({
    view: "mbui-1", input: { t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons, relative: true },
  })));
  // (their own up come after, the lock gone: the app's, nothing of #held's sent; lost again, nothing)
  p.pointer("pointerup", 0);
  p.lost();
  assert.equal(p.inputs.length, 4);
});

test("the locked pointer sends chorded button changes and relative movement", (t) => {
  const p = lockedPage(t);
  p.pointer("pointerdown", 1);
  p.pointer("pointermove", 3, 2);
  p.pointer("pointermove", 1, 2, 5);
  p.pointer("pointermove", 1);
  p.pointer("pointerup", 0);
  assert.deepEqual(p.inputs.map(({ input }) => [input.kind, input.buttons, input.dx]), [
    ["down", 1, undefined],
    ["down", 3, undefined],
    ["up", 1, undefined],
    ["move", 1, 5],
    ["up", 0, undefined],
  ]);
});

test("buttons pressed and let go while the pointer is held: nothing more sent as the lock goes", (t) => {
  const p = lockedPage(t);
  p.pointer("pointerdown", 2);
  p.pointer("pointerup", 0);
  p.lost();
  assert.deepEqual(p.inputs.map((i) => [i.input.kind, i.input.buttons]), [["down", 2], ["up", 0]]);
});

function gamepadPage(t: TestContext) {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  let pads = [heldPad];
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const window = new EventTarget();
  const globals = {
    document,
    addEventListener: window.addEventListener.bind(window),
    navigator: { getGamepads: () => pads },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const inputs: Array<{ view: string; input: unknown }> = [];
  const page = new ScreenPeripherals({
    post: (message) => {
      const m = message as { call: string; params: { view: string; input: unknown } };
      if (m.call === "screen.input") inputs.push(m.params);
    },
    canvas: () => null,
  });
  return {
    inputs, page, frames,
    open: (id: number, view: string) => {
      page.fromApp({ id, call: "screen.view", params: { view } });
      page.fromCore({ id, value: { state: { phase: "live", control: true } } });
    },
    pointAt: (view: string) => {
      page.fromApp({ id: 3, call: "screen.input", params: { view, input: { t: "pointer", kind: "move", x: 0.5, y: 0.5, buttons: 0 } } });
    },
    visibility: (state: "visible" | "hidden") => {
      document.visibilityState = state;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    unplug: () => { pads = []; },
    frame: (at: number) => {
      const ready = [...frames.values()];
      frames.clear();
      for (const callback of ready) callback(at);
    },
  };
}

test("switching driven screens releases the controller and sends its held buttons to the new screen", (t) => {
  const g = gamepadPage(t);
  g.open(1, "a");
  g.open(2, "b");
  g.frame(0);
  g.pointAt("a");
  g.frame(1);
  g.frame(2);
  assert.deepEqual(g.inputs, [
    { view: "b", input: padInput(heldPad) },
    { view: "b", input: padGone(0) },
    { view: "a", input: padInput(heldPad) },
  ]);
});

test("unplugging while changing screens releases the last screen that received the controller", (t) => {
  const g = gamepadPage(t);
  g.open(1, "a");
  g.open(2, "b");
  g.frame(0);
  g.pointAt("a");
  g.unplug();
  g.frame(1);
  assert.deepEqual(g.inputs.at(-1), { view: "b", input: padGone(0) });
});

test("stopping releases the controller's screen before any pointer input", (t) => {
  const g = gamepadPage(t);
  g.open(1, "a");
  g.frame(0);
  g.page.stop();
  assert.deepEqual(g.inputs.at(-1), { view: "a", input: padGone(0) });
  assert.equal(g.frames.size, 0);
});

test("hiding the tab releases its gamepad and showing it reads the current state", (t) => {
  const g = gamepadPage(t);
  g.open(1, "a");
  g.frame(0);
  g.visibility("hidden");
  assert.deepEqual(g.inputs, [
    { view: "a", input: padInput(heldPad) },
    { view: "a", input: padGone(0) },
  ]);
  assert.equal(g.frames.size, 0);
  g.open(2, "b");
  assert.equal(g.frames.size, 0, "view updates do not restart controller reads while hidden");
  g.visibility("visible");
  g.frame(1);
  assert.deepEqual(g.inputs.slice(2), [{ view: "b", input: padInput(heldPad) }]);
});

test("the core stopped or the page hidden: the views gone, the microphone let go of", () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const nav = globalThis.navigator as unknown as object;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { ...nav, mediaDevices: { getUserMedia: () => new Promise(() => undefined) } } });
  try {
    const p = new ScreenPeripherals({ post: () => undefined, canvas: () => null });
    p.fromApp({ id: 7, call: "screen.view", params: { view: "mbui-1" } });
    p.fromApp({ id: 8, call: "screen.micOn", params: { view: "mbui-1", on: true } });
    p.fromCore({ id: 7, value: { state: { phase: "live", control: true, mic: mic(true) } } });
    assert.equal(p.micView, "mbui-1");
    p.stop();
    assert.equal(p.micView, null);
    assert.equal(p.views.byCall.size, 0);
  } finally {
    if (had) Object.defineProperty(globalThis, "navigator", had);
  }
});
