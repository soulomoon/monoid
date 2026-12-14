// Stop during the actual first adb-on put. A second transaction deleting a synthetic
// marker queues behind it on the same object store, even when the first rolls back.
const check = (ok, message) => { if (!ok) throw new Error(message) };

function removeMarker(mem, shell) {
  const encode = new TextEncoder();
  const name = encode.encode("storage.delete\0");
  const args = encode.encode('{"key":"stop-marker"}');
  const size = BigInt(args.length);
  const ptr = mem.alloc(BigInt(name.length) + size);
  try {
    mem.view(ptr, BigInt(name.length)).set(name);
    const json = ptr + BigInt(name.length);
    mem.view(json, size).set(args);
    shell.bsh_call(2n ** 60n, ptr, json, size, 0n, 0n, 0);
  } finally { mem.free(ptr) }
}

export async function stopDuringWrite(session, abort, frames) {
  const events = [];
  const stopped = Promise.withResolvers();
  const proto = IDBObjectStore.prototype;
  const { put, delete: remove } = proto;
  let cause, verified = false;
  proto.delete = function (key) {
    const req = remove.call(this, key);
    if (key === "stop-marker") {
      events.push("delete");
      this.transaction.addEventListener("complete", () => events.push("delete.complete"));
    }
    return req;
  };
  try {
    await session(async (core, mem, shell, start) => {
      await start();
      proto.put = function (value, key) {
        const req = put.call(this, value, key);
        if (key === "adb-on" && this.name === "values") {
          events.push("put");
          const tx = this.transaction;
          tx.addEventListener("complete", () => events.push("tx.complete"));
          tx.addEventListener("abort", () => events.push("tx.abort"));
          if (abort) req.addEventListener("success", () => {
            // Deliberately violate key uniqueness in this transaction after put succeeds.
            const conflict = this.add(value, key);
            conflict.onerror = () => { cause = conflict.error; events.push("tx.error") };
          });
          removeMarker(mem, shell.imports);
          events.push("stop.request");
          core.stop().then(
            () => { events.push("stop.return"); stopped.resolve() },
            error => { events.push("stop.reject"); stopped.resolve(error) },
          );
        }
        return req;
      };
      await core.send(JSON.stringify({id:81,call:"client.syncAuth"}));
      check(frames.some(f => f.id === 81 && f.ok === null), "syncAuth");
      events.push("syncAuth");
      shell.notify();
      const error = await stopped.promise;
      if (abort) check(cause?.name === "ConstraintError" && error === cause, "lost IDB error");
      else if (error) throw error;
      const terminal = abort ? "tx.abort" : "tx.complete";
      const stop = abort ? "stop.reject" : "stop.return";
      check(events.indexOf(terminal) > events.indexOf("stop.request") &&
        events.indexOf("delete.complete") > events.indexOf(terminal) &&
        events.indexOf(stop) > events.indexOf("delete.complete"), "early stop " + events);
      verified = true;
    }, events).then(() => {
      check(!abort, "owner swallowed the rejected stop");
      events.push("lock.request.resolved");
    }, error => {
      if (!verified || !abort || error !== cause) throw error;
      events.push("lock.request.rejected");
    });
    return { events, abort, cause:cause?.name };
  } finally {
    proto.put = put;
    proto.delete = remove;
  }
}
