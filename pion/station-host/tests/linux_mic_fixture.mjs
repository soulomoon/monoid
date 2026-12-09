import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

function microphonePacket(value, epoch) {
  const samples = 1920;
  const frame = Buffer.alloc(10 + samples);
  frame[0] = 23;
  frame.writeUInt32BE(frame.length - 5, 1);
  frame.writeUInt32BE(epoch, 6);
  for (let offset = 10; offset < frame.length; offset += 2) frame.writeInt16LE(value, offset);
  return frame;
}

async function checkRecordedSamples(record) {
  for await (const chunk of record.stdout) {
    assert.equal(chunk.length % 2, 0);
    let heard = false;
    for (let offset = 0; offset < chunk.length; offset += 2) {
      const value = chunk.readInt16LE(offset);
      assert.ok(value > -4000, "a watcher or obsolete microphone epoch reached the recorder");
      if (value > 4000) heard = true;
    }
    if (heard) return;
  }
  assert.fail("PulseAudio recorder closed before hearing the member's samples");
}

export async function verifyLinuxDesktopMicrophone(view, guest, alreadyReady) {
  if (!alreadyReady) await view.reader.until(3, raw => JSON.parse(raw).mic?.available === true);
  const recorder = spawn("parec", ["--device=stillfail_mic", "--format=s16le", "--rate=48000", "--channels=1", "--latency-msec=20"],
    { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(recorder, "close");
  const deadline = setTimeout(() => recorder.kill("SIGTERM"), 8000);
  try {
    await once(recorder, "spawn");
    const active = JSON.parse(await view.reader.until(3, raw => JSON.parse(raw).mic?.active === true)).mic;
    assert.ok(active.epoch > 0);
    await view.stream.write(microphonePacket(-17000, active.epoch));
    await view.stream.write(Buffer.from([22, 0, 0, 0, 1, 1]));
    await view.stream.write(microphonePacket(-17000, active.epoch - 1));
    await guest.stream.write(Buffer.from([22, 0, 0, 0, 1, 1]));
    await guest.stream.write(microphonePacket(-17000, active.epoch));
    for (let i = 0; i < 4; i++) await view.stream.write(microphonePacket(17000, active.epoch));
    await checkRecordedSamples(recorder);
    console.log("PulseAudio recorded only the current driver's microphone epoch");
  } finally {
    clearTimeout(deadline);
    if (recorder.exitCode === null && recorder.signalCode === null) recorder.kill("SIGTERM");
    await exited;
  }
  await view.reader.until(3, raw => JSON.parse(raw).mic?.active === false);
}
