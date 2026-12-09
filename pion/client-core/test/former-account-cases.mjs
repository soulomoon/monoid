import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

export function formerAccountCases(Core, Loopback, signedIn, untilFile, keptWorkspace) {
  const imported = (dir, sub, core) => untilFile(
    path.join(dir, encodeURIComponent("former-imported/account-" + sub)),
    text => JSON.parse(text).kind === "imported", core,
  );
  test("former account records and Rust history chunks survive an offline migration only once", { timeout: 40_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "former-accounts-"));
    const processes = [];
    t.after(async () => {
      await Promise.all(processes.map(p => p.stop()));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    signedIn(dir, new Loopback());
    const accounts = JSON.parse(fs.readFileSync(path.join(dir, "accounts")));
    accounts.push({ ...accounts[0], sub: "second", email: "second@example.com" });
    const save = (key, val) => fs.writeFileSync(path.join(dir, encodeURIComponent(key)), JSON.stringify(val));
    save("accounts", accounts);
    const source = new DatabaseSync(path.join(dir, "core.db"));
    source.exec("CREATE TABLE records (tbl TEXT, key TEXT, value BLOB, PRIMARY KEY(tbl,key))");
    const insert = source.prepare("INSERT INTO records VALUES (?,?,?)");
    const put = (tbl, key, value) => insert.run(tbl, key, Buffer.from(JSON.stringify(value)));
    const key = (...parts) => parts.join("\x01");
    try {
      put("me", "u-live", { workspaces: [{id:"w1"}] });
      put("me", "second", { workspaces: [{id:"w1"},{id:"w2"}] });
      for (const [station, ids] of [["w1/a", ["b","a"]], ["w2/b", ["z"]]]) {
        const ws = station.split("/")[0];
        put("workspace", ws, { id: ws, stations: [] });
        put("list", key("row",station), ids);
        for (const id of ids) put("row", key(station,id), { id, title:id });
      }
      put("confirmed", key("list","row","w1/a"), 1234);
      put("draft", key("w1/a","new"), {text:"half written"});
      put("choice", "ws:w1:last", "a");
      put("prefs", "device", { appearance:"dark" });
      for (let n=1; n<=130; n++) put("entry", key("w1/a",7,String(n).padStart(12,"0")), {n});
      put("transcript", key("w1/a","s","000000000000"), {kind:"former"});
    } finally { source.close(); }
    const thread = "thread/w1/a/7", broken = "thread/w1/a/8", transcript = "transcript/w1/a/s";
    save("kept", Object.fromEntries([thread,broken,transcript].map(k => [k,{station:"w1/a"}])));
    save(thread + "/meta",{first:250,last:300});
    save(thread + "/0",Array.from({length:7},(_,i)=>({n:i+250})));
    save(thread + "/1",Array.from({length:44},(_,i)=>({n:i+257})));
    save(broken + "/meta",{first:1,last:2});
    save(broken + "/0",[{n:1},{n:5}]);
    save(transcript + "/meta",{first:0,last:2});
    save(transcript + "/0",[{kind:"user"},{kind:"assistant"},{kind:"result"}]);
    const boot = async () => {
      const p = new Core(dir,"");
      processes.push(p);
      const frame = await p.waitFor(m => m.auth || m.fatal);
      assert.ok(frame.auth, JSON.stringify(frame));
      return p;
    };
    const close = async p => { p.proc.stdin.end(); await p.exited; };
    const check = (sub, examine) => {
      const db = new DatabaseSync(path.join(dir,"databases","account-" + sub + ".db"), {readOnly:false});
      try { examine(db); } finally { db.close(); }
    };
    const p = await boot();
    await p.call(1,"account.switch",{account:"second"});
    await Promise.all(["u-live","second"].map(sub => imported(dir,sub,p)));
    await close(p);
    check("u-live", db => {
      assert.deepEqual(db.prepare("SELECT id FROM chat ORDER BY ord").all().map(r=>r.id),["b","a"]);
      assert.equal(db.prepare("SELECT confirmed FROM list WHERE list='chats'").get()?.confirmed,1234);
      assert.equal(db.prepare("SELECT json FROM draft").get()?.json,'{"text":"half written"}');
      assert.equal(db.prepare("SELECT json FROM workspace_pref WHERE key='choice:last'").get()?.json,'"a"');
      assert.equal(db.prepare("SELECT count(*) n FROM entry WHERE thread=7").get().n,181);
      assert.equal(db.prepare("SELECT count(*) n FROM entry WHERE thread=8").get().n,0);
      assert.deepEqual(db.prepare("SELECT json FROM transcript ORDER BY i").all().map(r=>JSON.parse(r.json).kind),["former","assistant","result"]);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key='imported'").get()?.value,"former records");
      db.exec("DELETE FROM chat WHERE id='b'");
    });
    check("second", db => assert.deepEqual(db.prepare("SELECT id FROM chat").all().map(r=>r.id),["z"]));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,encodeURIComponent("device/prefs")))).device.appearance,"dark");
    await close(await boot());
    check("u-live", db => assert.equal(db.prepare("SELECT count(*) n FROM chat").get().n,1));
    assert.ok(fs.existsSync(path.join(dir,encodeURIComponent(thread + "/0"))));
  });
  async function revokedHistory(t, scenario) {
    const restartOffline = scenario !== "live";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "former-revoked-"));
    const cloud = await new Loopback().listen();
    signedIn(dir, cloud);
    const storage = key => path.join(dir, encodeURIComponent(key));
    const [account] = JSON.parse(fs.readFileSync(storage("accounts")));
    const roster = await fetch(cloud.origin + "/v1/workspaces/" + keptWorkspace, {
      headers: { Authorization: "Bearer " + account.access },
    });
    assert.equal(roster.status, 200);
    const [keptStation] = (await roster.json()).stations;
    // The kept station remains in the authoritative roster during the import.
    cloud.cloudDown = true;
    const removed = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const gone = removed + "/" + keptStation.id, kept = keptWorkspace + "/" + keptStation.id;
    const source = new DatabaseSync(path.join(dir, "core.db"));
    source.exec("CREATE TABLE records(tbl TEXT,key TEXT,value BLOB,PRIMARY KEY(tbl,key))");
    const insert = source.prepare("INSERT INTO records VALUES(?,?,?)");
    const put = (tbl, key, value) => insert.run(tbl, key, Buffer.from(JSON.stringify(value)));
    source.exec("BEGIN");
    put("me", "u-live", {sub: "u-live", workspaces: [{id: removed}, {id: keptWorkspace}]});
    for (const station of [gone, kept]) {
      const ws = station.split("/")[0];
      put("workspace", ws, {id: ws, stations: [{id: keptStation.id}]});
      for (let n = 1; n <= 129; n++) put("entry", [station, "7", n].join("\x01"), {n});
      put("transcript", [station, "s", 0].join("\x01"), {kind: "user"});
    }
    source.exec("COMMIT");
    source.close();
    const logs = [gone, kept].map(station => "transcript/" + station + "/s");
    fs.writeFileSync(storage("kept"), JSON.stringify({[logs[0]]:{station: gone}, [logs[1]]:{station: kept}}));
    for (const log of logs) fs.writeFileSync(storage(log + "/meta"), JSON.stringify({first: 1, last: 129}));
    const items = JSON.stringify(Array.from({length: 129}, () => ({kind: "assistant"})));
    fs.writeFileSync(storage(logs[1] + "/0"), items);
    // Hold the revoked station's chunk until /v1/me has committed the removal.
    const fifo = storage(logs[0] + "/0");
    execFileSync("mkfifo", [fifo]);
    let core = new Core(dir, scenario === "pendingMe" ? "" : cloud.origin);
    core.signal = t.signal;
    let writer;
    t.after(async () => {
      if (writer !== undefined) fs.closeSync(writer);
      await core.stop();
      await cloud.close();
      fs.rmSync(dir, {recursive: true, force: true});
    });
    assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
    let id = 20;
    while (writer === undefined) {
      try {
        writer = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      } catch (e) {
        if (e.code !== "ENXIO") throw e;
        await core.call(id++, "prefs.get");
      }
    }
    if (scenario !== "pendingMe") {
      cloud.cloudDown = false;
      assert.equal((await core.call(id++, "cloud.sync", {workspace: keptWorkspace})).ok?.email, "lin@example.com");
    }
    const accountFile = path.join(dir, "databases", "account-u-live.db");
    if (restartOffline) {
      await core.stop();
      const interrupted = new DatabaseSync(accountFile, {readOnly: true});
      try {
        const meta = interrupted.prepare("SELECT value FROM meta WHERE key=?");
        assert.ok(meta.get("formerRows"));
        assert.equal(meta.get("imported"), undefined);
        const revoked = meta.get("membership:revoked_workspaces");
        assert.deepEqual(revoked ? JSON.parse(revoked.value).revoked : [], scenario === "pendingMe" ? [] : [removed]);
      } finally { interrupted.close(); }
      fs.unlinkSync(fifo);
      fs.writeFileSync(fifo, items);
    } else {
      fs.writeFileSync(writer, items);
    }
    fs.closeSync(writer);
    writer = undefined;
    if (scenario === "pendingMe") {
      cloud.cloudDown = false;
      const response = await fetch(cloud.origin + "/v1/me", {headers: {Authorization: "Bearer " + account.access}});
      assert.equal(response.status, 200);
      const file = storage("device/choice");
      const choice = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
      choice.pendingMe = {[account.sub]: await response.json()};
      choice.pendingMeSessions = {[account.sub]: account.session};
      fs.writeFileSync(file, JSON.stringify(choice));
    }
    if (restartOffline) {
      core = new Core(dir, "");
      core.signal = t.signal;
      assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
    }
    await imported(dir, "u-live", core);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(accountFile, {readOnly: true});
    const counts = station => ["entry", "transcript"].map(tbl =>
      db.prepare("SELECT count(*) AS n FROM " + tbl + " WHERE station=?").get(station).n);
    try {
      assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM meta WHERE key='membership:revoked_workspaces'").get().value).revoked, [removed]);
      assert.deepEqual(counts(gone), [0, 0]);
      assert.deepEqual(counts(kept), [129, 130]);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key='imported'").get()?.value, "former records");
    } finally { db.close(); }
  }
  test("workspace revocation during former history import keeps removed rows out of SQLite",
    { timeout: 40_000 }, t => revokedHistory(t, "live"));
  test("offline restart of an interrupted former history import respects committed workspace revocation",
    { timeout: 40_000 }, t => revokedHistory(t, "restart"));
  test("offline mount replays pendingMe before former history writes revoked workspace rows",
    { timeout: 40_000 }, t => revokedHistory(t, "pendingMe"));
  test("sign-out, password sign-in and cold open keep a former account's records deleted", {timeout: 40_000}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"former-signed-out-"));
    const cloud = await new Loopback().listen();
    const account = { email:"lin@example.com", name:"Lin", password:"example-password-012345" };
    cloud.passwordAccounts = [account];
    const procs = [];
    t.after(async () => {
      await Promise.all(procs.map(p => p.stop()));
      await cloud.close();
      fs.rmSync(dir,{recursive:true,force:true});
    });
    const boot = async origin => {
      const p = new Core(dir,origin);
      procs.push(p);
      assert.ok((await p.waitFor(m => m.auth || m.fatal)).auth);
      return p;
    };
    const close = async p => { p.proc.stdin.end(); await p.exited; };
    const login = p => p.call(1,"auth.password",{email:account.email,password:account.password});
    const first = await boot(cloud.origin);
    const sub = (await login(first)).ok.account.sub;
    await close(first);
    const source = new DatabaseSync(path.join(dir,"core.db"));
    const ws = "old-workspace";
    const st = ws + "/st";
    try {
      source.exec("CREATE TABLE records(tbl TEXT,key TEXT,value BLOB,PRIMARY KEY(tbl,key))");
      const put = source.prepare("INSERT INTO records VALUES(?,?,?)");
      for (const [tbl,key,v] of [
        ["me",sub,{sub,workspaces:[{id:ws}]}],["workspace",ws,{id:ws,stations:[]}],
        ["draft",st+"\x01c",{text:"former"}],["outbox",st+"\x017",{text:"former"}],
        ["pending",st+"\x01p",{text:"former"}],
      ]) put.run(tbl,key,Buffer.from(JSON.stringify(v)));
    } finally { source.close(); }
    const old = await boot("");
    const files = fs.readdirSync(path.join(dir,"databases")).filter(f => /^account-.*\.db$/.test(f));
    assert.equal(files.length,1);
    const file = path.join(dir,"databases",files[0]);
    const counts = () => {
      const db = new DatabaseSync(file,{readOnly:true});
      try {
        return ["workspace","draft","outbox","pending"].map(tbl => db.prepare("SELECT count(*) n FROM " + tbl + " WHERE " + (tbl==="workspace"?"id":"station")+"=?").get(tbl==="workspace"?ws:st).n);
      } finally { db.close(); }
    };
    await imported(dir,files[0].slice("account-".length,-3),old);
    await close(old);
    assert.deepEqual(counts(),[1,1,1,1]);
    // Keep live membership reconciliation from removing the fixture workspace during sign-out.
    cloud.cloudDown = true;
    const signingOut = await boot(cloud.origin);
    const guard = path.join(dir,encodeURIComponent("former-imported/" + files[0].slice(0,-3)));
    const damageFlag = path.join(dir,encodeURIComponent("db-damaged/" + files[0].slice(0,-3)));
    fs.mkdirSync(damageFlag); // The host cannot unlink a directory as a storage key.
    assert.ok(!(await signingOut.call(2,"auth.signOut",{account:sub})).error);
    await close(signingOut);
    assert.equal(fs.existsSync(file), false);
    fs.rmdirSync(damageFlag);
    assert.equal(JSON.parse(fs.readFileSync(guard)).kind, "signed_out");
    cloud.cloudDown = false;
    const again = await boot(cloud.origin);
    assert.equal((await login(again)).ok?.account?.sub,sub);
    await close(again);
    await close(await boot(""));
    assert.equal(JSON.parse(fs.readFileSync(guard)).kind,"signed_out");
    assert.ok(fs.existsSync(path.join(dir,"core.db")));
    assert.deepEqual(counts(),[0,0,0,0]);
    const db = new DatabaseSync(file,{readOnly:true});
    try { assert.ok(!db.prepare("SELECT json FROM account_doc WHERE name='me'").get()?.json.includes(ws)); }
    finally { db.close(); }
  });

}
