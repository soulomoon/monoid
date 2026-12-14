import assert from "node:assert/strict";
import { test } from "node:test";
import { FEEDS, ORIGINS, publishedOn, verdict } from "../scripts/stable-published.ts";

// FB-138: Publish stable ran twice for 0.1.13817 (2026-12-09); the second run built the Windows app anew and put other
// bytes under the names the first had published. A version on any app's feed of either cloud is never run again.

const fakeFetch = (feeds: Record<string, unknown>, broken: string[] = []) => {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const get = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    if (broken.includes(url)) throw new Error("connect timeout");
    const feed = feeds[url];
    return feed === undefined ? new Response("{}", { status: 404 }) : Response.json(feed);
  }) as unknown as typeof fetch;
  return { get, asked };
};

test("a version on any app's feed of still.fail's or monoid's cloud is refused, naming them and the way to finish it", async () => {
  const { get, asked } = fakeFetch({
    "https://app.still.fail/releases/win/latest.json": { versionCode: 13817, versionName: "0.1.13817" },
    "https://app.monoid.build/releases/win/latest.json": { versionCode: 13817, versionName: "0.1.13817" },
    "https://app.still.fail/releases/mac/latest.json": { versionCode: 13622, versionName: "0.1.13622" },
  });
  const found = await publishedOn(13817, ORIGINS, get);
  assert.equal(asked.length, ORIGINS.length * FEEDS.length, "every stable feed of both clouds");
  assert.ok(asked.every(({ init }) => (init?.headers as Record<string, string>)["cache-control"] === "no-cache"));
  assert.deepEqual(found.published, ["https://app.monoid.build/releases/win/latest.json", "https://app.still.fail/releases/win/latest.json"]);
  const { code, said } = verdict(13817, found);
  assert.equal(code, 1);
  assert.match(said, /0\.1\.13817 is published already on .*app\.still\.fail\/releases\/win\/latest\.json/);
  assert.match(said, /Re-run failed jobs/);
});

test("only one cloud having it is enough; versionName alone counts", async () => {
  const { get } = fakeFetch({ "https://app.monoid.build/releases/android/latest.json": { versionName: "0.1.13817" } });
  assert.equal(verdict(13817, await publishedOn(13817, ORIGINS, get)).code, 1);
});

test("an older version everywhere goes on; a feed not read stops the run rather than guess", async () => {
  const older = Object.fromEntries(ORIGINS.flatMap((o) => FEEDS.map((f) => [`${o}/releases/${f}`, { versionCode: 13622, versionName: "0.1.13622" }])));
  assert.deepEqual(verdict(13817, await publishedOn(13817, ORIGINS, fakeFetch(older).get)), { code: 0, said: "0.1.13817 is on no app's feed yet" });
  const { get } = fakeFetch(older, ["https://app.monoid.build/releases/win-arm64/latest.json"]);
  const v = verdict(13817, await publishedOn(13817, ORIGINS, get));
  assert.equal(v.code, 2);
  assert.match(v.said, /win-arm64\/latest\.json \(connect timeout\)/);
});
