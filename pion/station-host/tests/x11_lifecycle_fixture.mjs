import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { FrameReader, followScreens } from "./member_screen.mjs";

async function bounded(read, label) {
  const stop = new AbortController();
  try {
    return await Promise.race([read, delay(5000, null, { ref: false, signal: stop.signal }).then(() => assert.fail(label))]);
  } finally { stop.abort(); }
}

export async function verifyX11Lifecycle(member, display, pid) {
  const rss = () => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim());
  const captures = () => {
    try {
      return execFileSync("ps", ["-o", "args=", "--ppid", String(pid)], { encoding: "utf8" }).split("\n")
        .filter(line => /stillfail-screen-linux view|linux-x11\.py/.test(line));
    } catch (error) {
      if (error.status === 1) return [];
      throw error;
    }
  };
  const screens = await followScreens(member);
  const hasViews = n => rows => rows.some(row => row.id === "desktop" && row.views.length === n);
  const ready = async codec => {
    const stream = await member.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/desktop/view",
      screen: { codecs: [codec], control: false, maxWidth: 320, maxHeight: 240, fps: 15 } }) + "\n"));
    const head = await bounded(reader.head(), codec + " view did not answer");
    assert.equal(head.status, 200, JSON.stringify(head));
    const config = JSON.parse(await bounded(reader.until(1), codec + " stream did not configure"));
    assert.equal(config.codec, codec);
    assert.ok((await bounded(reader.until(2), codec + " stream did not send a frame")).length > 100);
    return { stream, reader };
  };
  await screens(hasViews(0));
  const start = rss();
  let peak = start;
  const drain = async stream => {
    await bounded((async () => { while ((await stream.read()) != null) {} })(), "closed view left pending reads");
  };
  for (const codec of ["jpeg", "h264"]) {
    for (let index = 0; index < 20; index++) {
      const { stream } = await ready(codec);
      await screens(hasViews(1));
      const pending = drain(stream);
      await stream.finish();
      await pending;
      await screens(hasViews(0));
      peak = Math.max(peak, rss());
    }
  }
  for (let i = 0; i < 30 && captures().length > 0; i++) await delay(50);
  assert.deepEqual(captures(), []);
  assert.ok(peak - start < 256 * 1024, "capture views grew RSS by over 256 MiB");
  console.log("20 JPEG and 20 H.264 views closed without capture processes; peak RSS growth " + ((peak - start) / 1024).toFixed(1) + " MiB");

  const views = await Promise.all(["jpeg", "h264"].map(ready));
  await screens(hasViews(2));
  await display.close();
  for (const { reader, stream } of views) {
    const got = await bounded(reader.until(3, raw => Boolean(JSON.parse(raw).ended)), "display exit left pending frame reads");
    assert.ok(JSON.parse(got).ended);
    await stream.finish();
  }
  await screens(rows => rows.every(row => row.id !== "desktop" || row.views.length === 0));
  const failed = await member.openBi();
  const failedReader = new FrameReader(failed);
  await failed.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/desktop/view", screen: { codecs: ["jpeg"] } }) + "\n"));
  assert.equal((await bounded(failedReader.head(), "screen offer did not fail after display exit")).status, 503);
  await failed.finish();
  console.log("A terminated X server ended both live codecs and refused new capture");
}
