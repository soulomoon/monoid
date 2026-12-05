import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const [binary, helper] = process.argv.slice(2);
assert.ok(binary, "pass the compiled macOS station binary");
const simctl = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl";
const exec = promisify(execFile);
const sim = async (...args) => (await exec(simctl, args, { timeout: 120000 })).stdout.trim();

async function verifyInstall(data, folder, address, request) {
  const fixture = join(data, "Payload", "ScreenFixture.app");
  const source = join(data, "fixture.m");
  const app = "test.stillfail.screenfixture";
  await mkdir(fixture, { recursive: true });
  await writeFile(source, `#import <UIKit/UIKit.h>
@interface FixtureDelegate : UIResponder <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *window;
@end
@implementation FixtureDelegate
- (BOOL)application:(UIApplication *)app didFinishLaunchingWithOptions:(NSDictionary *)options {
  self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
  self.window.rootViewController = [UIViewController new];
  [self.window makeKeyAndVisible];
  return YES;
}
@end
int main(int argc, char **argv) {
  @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(FixtureDelegate.class)); }
}
`);
  const plist = join(data, "fixture.json");
  const info = {
    CFBundleIdentifier: app, CFBundlePackageType: "APPL", CFBundleExecutable: "ScreenFixture",
    CFBundleName: "ScreenFixture", CFBundleVersion: "1", CFBundleShortVersionString: "1.0",
    CFBundleSupportedPlatforms: ["iPhoneSimulator"], MinimumOSVersion: "17.0", UIDeviceFamily: [1],
  };
  await writeFile(plist, JSON.stringify(info));
  await exec("/usr/bin/plutil", ["-convert", "xml1", "-o", join(fixture, "Info.plist"), plist]);
  const cpu = arch() === "arm64" ? "arm64" : "x86_64";
  await exec("/usr/bin/xcrun", ["--sdk", "iphonesimulator", "clang", "-target", `${cpu}-apple-ios17.0-simulator`,
    "-fobjc-arc", "-framework", "UIKit", source, "-o", join(fixture, "ScreenFixture")]);
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", fixture]);
  const outside = join(data, "fixture.zip");
  await exec("/usr/bin/ditto", ["-c", "-k", "--keepParent", join(data, "Payload"), outside]);
  await request(address + "/install", "POST", { path: outside }, 400);
  const upload = join(folder, `parity4-${randomBytes(12).toString("hex")}.zip`);
  await writeFile(upload, await readFile(outside), { flag: "wx", mode: 0o600 });
  try {
    assert.deepEqual(await request(address + "/install", "POST", { path: upload }), { app });
    await assert.rejects(access(upload), { code: "ENOENT" });
    assert.equal((await request(address + "/apps")).apps.some(item => item.id === app), true);
    await request(address + "/relaunch", "POST", { app });
    await request(address + "/uninstall", "POST", { app });
    assert.deepEqual((await request(address + "/apps")).apps, []);
  } finally {
    await rm(upload, { force: true });
  }

  await writeFile(plist, JSON.stringify({ ...info, CFBundleExecutable: "MissingExecutable" }));
  await exec("/usr/bin/plutil", ["-convert", "xml1", "-o", join(fixture, "Info.plist"), plist]);
  const failedUpload = join(folder, `parity4-${randomBytes(12).toString("hex")}.zip`);
  try {
    await exec("/usr/bin/ditto", ["-c", "-k", "--keepParent", join(data, "Payload"), failedUpload]);
    await request(address + "/install", "POST", { path: failedUpload }, 502);
    await assert.rejects(access(failedUpload), { code: "ENOENT" });
    assert.deepEqual((await request(address + "/apps")).apps, []);
  } finally {
    await rm(failedUpload, { force: true });
  }
}

const devices = JSON.parse(await sim("list", "-j", "devicetypes")).devicetypes;
const runtimes = JSON.parse(await sim("list", "-j", "runtimes")).runtimes;
const runtime = runtimes.find(x => x.isAvailable && x.identifier.includes(".iOS-"));
assert.ok(runtime, "the fixture needs a simulator iOS runtime");
const model = runtime.supportedDeviceTypes?.find(x => /^iPhone/.test(x.name)) ?? devices.find(x => /^iPhone 17/.test(x.name));
assert.ok(model, "the fixture needs an iPhone type compatible with the installed iOS runtime");
const data = await mkdtemp(join(tmpdir(), "pion-simulator-screen-"));
const run = join(data, "run");
await mkdir(run);
await writeFile(join(data, "BUILD"), "0\n");
await writeFile(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: join(data, "account") }] }));
const name = "Pion screen fixture";
let udid;
let child;
let exited;
let helperChild;
let helperExited;
try {
  udid = await sim("create", name, model.identifier, runtime.identifier);
  await sim("boot", udid);
  await sim("bootstatus", udid, "-b");
  if (helper) {
    const folder = join(data, "helper");
    await mkdir(folder);
    const socket = join(folder, "helper.sock");
    const token = randomBytes(32).toString("hex");
    await writeFile(join(folder, "token"), token, { mode: 0o600 });
    const notices = watch(folder, { signal: AbortSignal.timeout(12000) });
    helperChild = spawn(join(helper, "Contents/MacOS/stillfail-helper"), [], {
      env: { ...process.env, STILLFAIL_HELPER_SOCKET: socket, STILLFAIL_HELPER_TOKEN: token }, stdio: ["ignore", "ignore", "inherit"],
    });
    helperExited = once(helperChild, "exit");
    try {
      for (;;) {
        try { await access(socket); break; }
        catch (e) { if (e.code !== "ENOENT") throw e; }
        await Promise.race([notices.next(), helperExited.then(([code]) => { throw new Error(`Helper exited before opening its socket (${code})`); })]);
      }
    } finally { await notices.return(); }
  }
  const writes = watch(run, { signal: AbortSignal.timeout(12000) });
  let changed = writes.next();
  child = spawn(binary, ["run", "--data", data, "--app", data, "--port", "0"], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", ...(helper ? { STILLFAIL_HELPER: helper } : {}) }, stdio: ["ignore", "ignore", "inherit"],
  });
  exited = once(child, "exit");
  let port;
  try {
    for (;;) {
      try { ({ port } = JSON.parse(await readFile(join(run, "mcp.json"), "utf8"))); break; }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      await changed;
      changed = writes.next();
    }
  } finally { await writes.return(); }
  const request = async (path, method = "GET", args, status = 200) => {
    const res = await fetch(`http://127.0.0.1:${port}/admin-api${path}`, {
      method, ...(args === undefined ? {} : { body: JSON.stringify(args), headers: { "content-type": "application/json" } }),
    });
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body));
    return body;
  };
  const id = "simulator:" + udid;
  const address = "/screens/" + encodeURIComponent(id);
  const screen = (await request("/screens")).screens.find(item => item.id === id);
  assert.equal(screen?.kind, "simulator");
  assert.match(screen.title, /^Pion screen fixture · iOS /);
  assert.equal(screen.debug, true);
  assert.equal(screen.closable, true);
  const { key } = await request("/sessions", "POST", { runtime: "claude", profile: "local", title: name });
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key);
  db.close();
  const mcp = async (name, args) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const result = (await res.json()).result;
    assert.equal(result.isError ?? false, false, result.content[0].text);
    return result.content;
  };
  const [listed] = await mcp("screen", { action: "list", id });
  assert.equal(JSON.parse(listed.text.split("\n\n")[0])[0].id, id);
  if (helper) {
    const [description, image] = await mcp("computer", { screen: id, action: "screenshot" });
    assert.equal(image.mimeType, "image/jpeg");
    assert.deepEqual([...Buffer.from(image.data, "base64").subarray(0, 2)], [255, 216]);
    const [, width, height] = /screenshot (\d+)×(\d+) px/.exec(description.text) ?? [];
    assert.ok(width && height, description.text);
    const [clicked] = await mcp("computer", { screen: id, action: "click", x: Math.floor(width / 2), y: Math.floor(height / 2), screenshot: false });
    assert.match(clicked.text, /[Cc]lick/);
  }
  const settings = await request(address + "/settings");
  assert.match(settings.appearance, /light|dark/);
  assert.equal((await request(address + "/settings", "POST", { name: "appearance", value: "dark" })).appearance, "dark");
  await request(address + "/settings", "POST", { name: "appearance", value: "neon" }, 400);
  assert.deepEqual((await request(address + "/apps")).apps, []);
  assert.ok(screen.install, "the simulator should expose its upload directory");
  await verifyInstall(data, screen.install, address, request);
  assert.deepEqual(await request(address + "/status-bar", "POST", { tidy: true }), {});
  assert.deepEqual(await request(address + "/location", "POST", { at: "25.04,121.56" }), {});
  await request(address + "/location", "POST", { at: "91,0" }, 400);
  await request(address + "/location", "POST", {});
  await request(address + "/biometrics", "POST", { what: "enrol" });
  assert.equal((await request(address + "/settings")).enrolled, true);
  await request(address + "/open-url", "POST", { url: "not a URL" }, 400);
  const { png } = await request(address + "/screenshot", "POST", {});
  const image = Buffer.from(png, "base64");
  assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(image.readUInt32BE(16) > 100 && image.readUInt32BE(20) > 100);
  await request(address + "/close", "POST", {});
  assert.equal((await request("/screens")).screens.some(item => item.id === id), false);
  await request(address + "/settings", "GET", undefined, 404);
} finally {
  try {
    if (child?.exitCode === null) {
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
    }
  } finally {
    if (helperChild?.exitCode === null) { helperChild.kill("SIGTERM"); await helperExited; }
    if (udid) await sim("delete", udid);
    await rm(data, { recursive: true, force: true });
  }
}
