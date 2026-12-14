// The worker's IndexedDB, shared by the Pion shell and the Effect WebHost. A request may
// succeed just before its transaction aborts. Return even a read only after completion.
const DATABASE = "stillfail-core";
const VERSION = 2;
const STORE = "values";
const RECORDS = "records";

type Message = (key: `core-misc.host.idb.${"failed" | "missing" | "unopened" | "unwritten"}`) => string;
const bytesOf = (v: unknown): Uint8Array => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v as ArrayLike<number>));

export class WebStorage {
  readonly #message: Message;
  #db: Promise<IDBDatabase> | undefined;

  constructor(message: Message) {
    this.#message = message;
  }

  #openAt(create: boolean): Promise<IDBDatabase | null> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, VERSION);
      let absent = false;
      request.onupgradeneeded = event => {
        if (event.oldVersion === 0 && !create) {
          absent = true;
          request.transaction!.abort();
          return;
        }
        // Version 1 made values. Version 2 adds records without replacing existing data.
        const db = request.result;
        for (const store of [STORE, RECORDS]) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        if (absent) resolve(null);
        else reject(request.error ?? new Error(this.#message("core-misc.host.idb.failed")));
      };
    });
  }

  async #open(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") throw new Error(this.#message("core-misc.host.idb.missing"));
    const db = (await this.#openAt(false)) ?? (await this.#openAt(true));
    if (!db) throw new Error(this.#message("core-misc.host.idb.unopened"));
    db.onversionchange = () => db.close();
    return db;
  }

  #connection(): Promise<IDBDatabase> {
    if (this.#db) return this.#db;
    const opening = this.#open();
    opening.catch(() => {
      if (this.#db === opening) this.#db = undefined;
    });
    this.#db = opening;
    return opening;
  }

  async #transaction(store: string, mode: IDBTransactionMode, durability?: "strict"): Promise<IDBTransaction> {
    const begin = (db: IDBDatabase) => durability
      ? db.transaction(store, mode, { durability })
      : db.transaction(store, mode);
    const opening = this.#connection();
    const db = await opening;
    let tx: IDBTransaction;
    try {
      tx = begin(db);
    } catch (e) {
      // Only a closed connection can be replaced. Never retry an issued request.
      if (!(e instanceof DOMException && e.name === "InvalidStateError") || !this.#db) throw e;
      if (this.#db === opening) this.#db = undefined;
      tx = begin(await this.#connection());
    }
    if (durability && tx.durability !== durability) {
      // Some engines ignore the third parameter. Abort before issuing any request.
      const done = this.#complete(tx);
      tx.abort();
      await done;
      throw new Error("Strict IndexedDB transactions unavailable");
    }
    return tx;
  }

  #complete(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      // A request error bubbles before the transaction has finished rolling back.
      let cause: DOMException | null = null;
      tx.onerror = event => { cause ??= (event.target as IDBRequest).error ?? tx.error };
      tx.oncomplete = () => cause ? reject(cause) : resolve();
      tx.onabort = () => reject(cause ?? tx.error ?? new Error(this.#message(
        tx.mode === "readonly" ? "core-misc.host.idb.failed" : "core-misc.host.idb.unwritten",
      )));
    });
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const tx = await this.#transaction(STORE, "readonly");
    const request = tx.objectStore(STORE).get(key);
    await this.#complete(tx);
    return request.result === undefined ? undefined : bytesOf(request.result);
  }

  // Ordered after older transactions on values, without changing the record. This
  // cannot upgrade earlier writes made with the browser's default durability.
  async barrier(key: string): Promise<void> {
    const tx = await this.#transaction(STORE, "readwrite", "strict");
    tx.objectStore(STORE).getKey(key);
    return this.#complete(tx);
  }

  async set(key: string, value: Uint8Array, durability?: "strict"): Promise<void> {
    const tx = await this.#transaction(STORE, "readwrite", durability);
    tx.objectStore(STORE).put(value, key);
    return this.#complete(tx);
  }

  async delete(key: string, durability?: "strict"): Promise<void> {
    const tx = await this.#transaction(STORE, "readwrite", durability);
    tx.objectStore(STORE).delete(key);
    return this.#complete(tx);
  }

  async legacyRead(range: { table: string; from: string; to: string }): Promise<[string, Uint8Array][]> {
    const tx = await this.#transaction(RECORDS, "readonly");
    const store = tx.objectStore(RECORDS);
    const bounds = IDBKeyRange.bound([range.table, range.from], [range.table, range.to], false, true);
    const keys = store.getAllKeys(bounds);
    const values = store.getAll(bounds);
    await this.#complete(tx);
    return keys.result.map((key, i) => [String((key as IDBValidKey[])[1]), bytesOf(values.result[i])]);
  }

  async close(): Promise<void> {
    const opening = this.#db;
    this.#db = undefined;
    // The caller that requested the connection owns any open error.
    if (opening) await opening.then(db => db.close(), () => {});
  }
}
