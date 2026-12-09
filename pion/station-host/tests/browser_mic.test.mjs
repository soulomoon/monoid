import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../host_connects/src/chrome_screen_mic_hook.pion", import.meta.url), "utf8");
const hook = source.split("\n").filter(line => line.startsWith('"'))
  .map(line => JSON.parse(line.endsWith("+") ? line.slice(0, -1) : line)).join("");
assert.ok(hook.startsWith("((BINDING, GLOBAL, owner)"), "load the production Pion page hook");
const install = hook + "('fixtureBinding','fixtureHook','fixture')";
const device = "stillfail-mic";

function page() {
  const context = createContext({ atob, btoa, Promise, JSON, Float32Array, Set, Array, Object, Reflect });
  const run = s => runInContext(s, context);
  run(`globalThis.window = globalThis;
    window.listeners = {};
    window.addEventListener = (type, f) => { (listeners[type] ??= []).push(f); };
    window.fire = (type) => { for (const f of listeners[type] ?? []) f(); };
    window.nativeAsked = [];
    class MediaStreamTrack {
      constructor(kind) { this.kind = kind; this.readyState = "live"; this.ended = []; }
      stop() { this.readyState = "ended"; }
      addEventListener(type, f) { if (type === "ended") this.ended.push(f); }
    }
    window.MediaStreamTrack = MediaStreamTrack;
    class MediaStream {
      constructor(tracks) { this.tracks = tracks; }
      getAudioTracks() { return this.tracks.filter(t => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter(t => t.kind === "video"); }
      getTracks() { return this.tracks; }
      addTrack(t) { this.tracks.push(t); }
    }
    window.MediaStream = MediaStream;
    window.MediaDeviceInfo = class MediaDeviceInfo {};
    window.contexts = [];
    window.AudioContext = class {
      constructor(o) { this.sampleRate = o.sampleRate; this.state = "running"; contexts.push(this); }
      createScriptProcessor(size, i, o) {
        const node = { size, connected: [], connect(d) { this.connected.push(d); }, disconnect() { this.connected = []; } };
        this.node = node;
        return node;
      }
      createMediaStreamDestination() { return { stream: new MediaStream([new MediaStreamTrack("audio")]) }; }
      resume() { return Promise.resolve(); }
      close() { this.state = "closed"; return Promise.resolve(); }
    };
    window.navigator = { mediaDevices: {
      enumerateDevices: async () => [{ deviceId: "built-in", kind: "audioinput", label: "MacBook Microphone", groupId: "g" }],
      getUserMedia: async (c) => { nativeAsked.push(JSON.stringify(c)); return new MediaStream(c.video ? [new MediaStreamTrack("video")] : [new MediaStreamTrack("audio")]); },
    } };
    window.process = (n) => {
      const out = new Float32Array(n);
      contexts[0].node.onaudioprocess({ outputBuffer: { getChannelData: () => out } });
      return Array.from(out);
    };
  `);
  const said = [];
  context.fixtureBinding = payload => said.push(JSON.parse(payload));
  run(install);
  const audio = async (constraints = "{audio:true}") => {
    await run(`navigator.mediaDevices.getUserMedia(${constraints}).then(s => window.recording = s)`);
  };
  const feed = (samples, epoch = run("fixtureHook.state().epoch")) => {
    const pcm = Buffer.alloc(samples.length * 2);
    for (const [index, sample] of samples.entries()) pcm.writeInt16LE(sample, index * 2);
    return run(`fixtureHook.feed("${pcm.toString("base64")}",${epoch})`);
  };
  return { run, audio, feed, said };
}

test("the production mic hook lists the virtual device before the browser devices", async () => {
  const { run } = page();
  await run("navigator.mediaDevices.enumerateDevices().then(l => window.devices = l)");
  assert.equal(run("devices[0] instanceof MediaDeviceInfo"), true);
  assert.deepEqual(JSON.parse(run("JSON.stringify(devices[0])")), {
    deviceId: device, kind: "audioinput", label: "still.fail Microphone", groupId: "stillfail-audio",
  });
  assert.equal(run("devices[1].deviceId"), "built-in");
});

test("the first microphone user starts one epoch and the last to stop ends it", async () => {
  const { run, audio, said } = page();
  await audio();
  run("window.first = recording");
  await audio(`{audio:{deviceId:{exact:"${device}"}}}`);
  assert.deepEqual(said, [{ owner: "fixture", active: true, epoch: 1 }]);
  assert.equal(run("nativeAsked.length"), 0);
  assert.equal(run("contexts[0].sampleRate"), 48000);
  run("first.getAudioTracks()[0].stop()");
  assert.equal(said.length, 1);
  run("recording.getAudioTracks()[0].stop()");
  assert.equal(run("recording.getAudioTracks()[0].readyState"), "ended");
  assert.deepEqual(said.at(-1), { owner: "fixture", active: false, epoch: 2 });
  await audio();
  run("for (const ended of recording.getAudioTracks()[0].ended) ended()");
  assert.deepEqual(said.map(({ epoch, active }) => [epoch, active]), [[1,true],[2,false],[3,true],[4,false]]);
});

test("native video and an explicitly selected different microphone use the browser devices", async () => {
  const { run, audio, said } = page();
  for (const constraint of ["{video:true}", '{audio:{deviceId:{exact:"built-in"}}}', '{audio:{deviceId:["built-in"]}}']) {
    await audio(constraint);
  }
  assert.equal(said.length, 0);
  assert.equal(run("nativeAsked.length"), 3);
  await audio("{audio:true,video:true}");
  assert.equal(run("nativeAsked.at(-1)"), '{"video":true}');
  assert.equal(run("recording.getTracks().length"), 2);
  assert.equal(said.at(-1).active, true);
});

test("callers can wrap the native stop and evaluating the same hook again is harmless", async () => {
  const { run, audio, said } = page();
  await audio();
  run(`const stop = MediaStreamTrack.prototype.stop;
    MediaStreamTrack.prototype.stop = function () { window.wrapped = true; return stop.call(this); };
    recording.getAudioTracks()[0].stop();`);
  assert.equal(run("wrapped"), true);
  assert.deepEqual(said.at(-1), { owner: "fixture", active: false, epoch: 2 });
  assert.equal(run("Reflect.set(window,'fixtureHook',null)"), false);
  run(install);
  await audio();
  assert.deepEqual(said.at(-1), { owner: "fixture", active: true, epoch: 3 });
});

test("a mic packet uses current PCM16 in sequence and zeroes an underrun", async () => {
  const { run, audio, feed } = page();
  assert.equal(feed([16384]), 0);
  await audio();
  assert.equal(feed([-16000], 0), 0);
  assert.equal(feed([16384, -16384, 32767, -32768]), 4);
  assert.deepEqual(run("process(6)"), [0.5, -0.5, 32767 / 32768, -1, 0, 0]);
  assert.deepEqual(run("process(4)"), [0, 0, 0, 0]);
  feed([1000]);
  assert.deepEqual(run("process(2)"), [1000 / 32768, 0]);
});

test("a mic buffer holds at most 16384 frames and the next recording starts silent", async () => {
  const { run, audio, feed } = page();
  await audio();
  const count = 16384;
  const sent = Array.from({ length: count + 960 }, (_, i) => i);
  feed(sent);
  const output = run(`process(${count + 2})`);
  assert.equal(output[0] * 32768, 960);
  assert.equal(output[count - 1] * 32768, sent.at(-1));
  assert.deepEqual(output.slice(count), [0, 0]);
  feed([5, 6, 7]);
  run("recording.getAudioTracks()[0].stop()");
  await audio();
  assert.deepEqual(run("process(3)"), [0, 0, 0]);
});

test("page hide and view close end demand and closing restores the native devices", async () => {
  const { run, audio, feed, said } = page();
  await audio();
  run('fire("pagehide")');
  assert.deepEqual(said.at(-1), { owner: "fixture", active: false, epoch: 2 });
  assert.equal(run("recording.getAudioTracks()[0].readyState"), "ended");
  await audio();
  run("fixtureHook.close()");
  assert.deepEqual(said.at(-1), { owner: "fixture", active: false, epoch: 4 });
  assert.equal(run("contexts[0].state"), "closed");
  assert.equal(run("recording.getAudioTracks()[0].readyState"), "ended");
  await audio();
  assert.equal(run("nativeAsked.length"), 1);
  assert.equal(feed([1, 2]), 0);
});
