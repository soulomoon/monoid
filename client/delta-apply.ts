// Pure applier for topic deltas (both plain and keyed ops), shared between the core and web clients.

export type Segment = string | number;

export type Op =
  | { path: Segment[]; set: unknown }
  | { path: Segment[]; append: unknown[] | string }
  | { path: Segment[]; remove: true };

/// A key as it goes out: the one field's value, or the fields' values in order.
export type Key = unknown;

export type KeyedOp =
  | { path: Segment[]; key: string[]; put: unknown; before?: Key | null }
  | { path: Segment[]; key: string[]; patch: Key; ops: AnyOp[] }
  | { path: Segment[]; key: string[]; drop: Key }
  | { path: Segment[]; key: string[]; move: Key; before: Key | null };

export type AnyOp = Op | KeyedOp;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/// An item's key: the fields' values (a field missing is null).
export function keyOf(item: unknown, fields: string[]): Key {
  const v = (f: string) => (isObject(item) && item[f] !== undefined ? item[f] : null);
  return fields.length === 1 ? v(fields[0]!) : fields.map(v);
}

const text = (k: Key) => JSON.stringify(k);

/// Applies ops, keyed or not, to a value without changing it: only what is along each op's path is copied, so items
/// that did not change stay the same objects (as the UIs' appliers do). An op that does not fit is skipped.
export function applyKeyed(value: unknown, ops: AnyOp[]): unknown {
  let v = value;
  for (let i = 0; i < ops.length; ) {
    const op = ops[i]!;
    let end = i + 1;
    if ("key" in op) {
      // A run of keyed ops on the same list (a page of rows changed at once) copies the list and the path to it
      // once, and finds items by a key index instead of a walk per op: the same as applying them one by one.
      const where = runOf(op);
      while (end < ops.length && "key" in ops[end]! && runOf(ops[end] as KeyedOp) === where) end++;
    }
    if (end - i === 1) v = applyOne(v, op, 0);
    else {
      const run = ops.slice(i, end) as KeyedOp[];
      v = updateAt(v, op.path, 0, (list) => applyRun(list, run));
    }
    i = end;
  }
  return v;
}

const runOf = (op: KeyedOp) => text([op.path, op.key]);

/// `f` applied to the list at `path`, copying only along it, reaching it as applyOne does a keyed op's.
function updateAt(node: unknown, path: Segment[], depth: number, f: (list: unknown[]) => unknown[]): unknown {
  if (depth === path.length) return Array.isArray(node) ? f(node) : node;
  const key = path[depth];
  if (Array.isArray(node)) {
    if (typeof key !== "number" || key >= node.length) return node;
    const copy = node.slice();
    copy[key] = updateAt(node[key], path, depth + 1, f);
    return copy;
  }
  if (!isObject(node) || typeof key !== "string" || !(key in node)) return node;
  return { ...node, [key]: updateAt(node[key], path, depth + 1, f) };
}

/// Keyed ops of one list (one path, one key) on one copy of it. Each item's key text is kept beside it, and a map from
/// key to the first index holding it is built as first needed and again only after items moved, came or went (or a
/// patch changed an item's key): a patch or a put in place keeps it.
function applyRun(list: unknown[], run: KeyedOp[]): unknown[] {
  const fields = run[0]!.key;
  const out = list.slice();
  let keys: string[] | null = null;
  let index: Map<string, number> | null = null;
  let changed = false;
  const keysNow = () => (keys ??= out.map((item) => text(keyOf(item, fields))));
  const find = (k: Key): number => {
    const ks = keysNow();
    if (index === null) {
      index = new Map();
      for (let i = ks.length - 1; i >= 0; i--) index.set(ks[i]!, i);
    }
    return index.get(text(k)) ?? -1;
  };
  const place = (item: unknown, itemKey: string, before: Key | null) => {
    const at = before === null ? -1 : find(before);
    if (at < 0) {
      // At the end no index shifts: the map stays, taking the item unless an earlier one holds its key.
      out.push(item);
      keysNow().push(itemKey);
      if (index !== null && !index.has(itemKey)) index.set(itemKey, out.length - 1);
    } else {
      out.splice(at, 0, item);
      keysNow().splice(at, 0, itemKey);
      index = null;
    }
  };
  for (const op of run) {
    if ("drop" in op) {
      changed = true;
      const i = find(op.drop);
      if (i >= 0) {
        out.splice(i, 1);
        keysNow().splice(i, 1);
        index = null;
      }
    } else if ("patch" in op) {
      changed = true;
      const i = find(op.patch);
      if (i >= 0) {
        out[i] = applyKeyed(out[i], op.ops);
        const now = text(keyOf(out[i], fields));
        if (now !== keysNow()[i]) {
          keysNow()[i] = now;
          index = null;
        }
      }
    } else if ("move" in op) {
      const i = find(op.move);
      if (i < 0) continue;
      changed = true;
      const [item] = out.splice(i, 1);
      const [itemKey] = keysNow().splice(i, 1);
      index = null;
      place(item, itemKey!, op.before);
    } else {
      changed = true;
      const putKey = text(keyOf(op.put, fields));
      const i = find(keyOf(op.put, fields));
      if (i >= 0 && op.before === undefined) out[i] = op.put;
      else {
        if (i >= 0) {
          out.splice(i, 1);
          keysNow().splice(i, 1);
          index = null;
        }
        place(op.put, putKey, op.before ?? null);
      }
    }
  }
  return changed ? out : list;
}

function applyOne(node: unknown, op: AnyOp, depth: number): unknown {
  if (depth === op.path.length) {
    if ("key" in op) return Array.isArray(node) ? applyList(node, op) : node;
    if ("set" in op) return op.set;
    if ("append" in op) {
      // (an array's items to an array, a string's end to a string: anything else is skipped)
      if (Array.isArray(node) && Array.isArray(op.append)) return [...node, ...op.append];
      if (typeof node === "string" && typeof op.append === "string") return node + op.append;
    }
    return node;
  }
  const key = op.path[depth];
  if (Array.isArray(node)) {
    if (typeof key !== "number" || key >= node.length) return node;
    const copy = node.slice();
    copy[key] = applyOne(node[key], op, depth + 1);
    return copy;
  }
  if (!isObject(node) || typeof key !== "string") return node;
  if ("remove" in op && depth === op.path.length - 1) {
    const rest = { ...node };
    delete rest[key];
    return rest;
  }
  if (!(key in node) && !("set" in op && depth === op.path.length - 1)) return node;
  return { ...node, [key]: applyOne(node[key], op, depth + 1) };
}

function applyList(list: unknown[], op: KeyedOp): unknown[] {
  const find = (k: Key) => {
    const want = text(k);
    return list.findIndex((item) => text(keyOf(item, op.key)) === want);
  };
  const out = list.slice();
  const place = (item: unknown, before: Key | null) => {
    const at = before === null ? -1 : out.findIndex((x) => text(keyOf(x, op.key)) === text(before));
    if (at < 0) out.push(item);
    else out.splice(at, 0, item);
  };
  if ("drop" in op) {
    const i = find(op.drop);
    if (i >= 0) out.splice(i, 1);
  } else if ("patch" in op) {
    const i = find(op.patch);
    if (i >= 0) out[i] = applyKeyed(out[i], op.ops);
  } else if ("move" in op) {
    const i = find(op.move);
    if (i < 0) return list;
    const [item] = out.splice(i, 1);
    place(item, op.before);
  } else {
    const i = find(keyOf(op.put, op.key));
    if (i >= 0 && op.before === undefined) out[i] = op.put;
    else {
      if (i >= 0) out.splice(i, 1);
      place(op.put, op.before ?? null);
    }
  }
  return out;
}
