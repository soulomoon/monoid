// The client core's `conform` (shared/conform.ts): the same, but a value that already went out through its shape
// (output.ts, views.ts `asShaped`) goes as it went, and most values go through `fit`, which keeps no path and sorts no
// keys, before one that does not is walked to say where and why.
import { conformerOf, defaultOf, INTS, MISFIT, type Conformed, type ShapeDrop, type Ty } from "../../../shared/conform.ts";
import { SHAPES } from "./shapes/schema.ts";
import { shaped, shapedAs } from "./util.ts";
import { walked } from "./work.ts";

export * from "../../../shared/conform.ts";

/// Whether `v` already went out as `ty` (output.ts, views.ts `asShaped`), to go as it went: not one a view shaped as
/// another struct (`shapedAs`), which is shaped as this one.
function wentOut(v: unknown, ty: Ty): boolean {
  if (v === null || typeof v !== "object" || !shaped.has(v)) return false;
  const as = shapedAs.get(v);
  return as === undefined || as === ty;
}

/// What a value a view shaped as one struct was made as another, by that one (`fit`): made once while it is the same.
const reshaped = new WeakMap<object, Map<string, unknown>>();

/// What `v` goes out as through struct `ty`, made beside it once and kept with it (`shapedBeside`), else undefined.
export function keptShape(v: unknown, ty: Ty): unknown {
  return v !== null && typeof v === "object" && typeof ty === "string" ? beside.get(v)?.get(ty) : undefined;
}

/// `out`, what `v` goes out as through struct `ty`, made beside it (views.ts: a chat list's row, as it was kept beside
/// its record, db/kept.ts KEPT.listRow): taken as it is where `v` goes out as `ty` (output.ts), neither shaped nor
/// walked again, and marked as gone out. `v` itself is not marked: it goes out otherwise elsewhere (a search's ChatItem).
export function shapedBeside(v: object, ty: string, out: object): void {
  let by = beside.get(v);
  if (by === undefined) beside.set(v, (by = new Map()));
  by.set(ty, out);
  shaped.add(out);
  shapedAs.set(out, ty);
}
const beside = new WeakMap<object, Map<string, unknown>>();

const core = conformerOf({ wentOut, fit });

/// The value through the shape `ty`, or why not (`path: what`).
export function conform(ty: Ty, value: unknown): Conformed {
  return core.conform(ty, value);
}

/// `conform` of a value found at `at` (its errors say where in the whole it is). Most values fit: they go through
/// `fit`, which keeps no path and sorts no keys; only one that does not is walked again to say where and why.
export function conformTy(ty: Ty, value: unknown, at = "", onDrop?: ShapeDrop): Conformed {
  return core.conformTy(ty, value, at, onDrop);
}

const has = Object.prototype.hasOwnProperty;

/// `walk` for a value that fits, making the same value: every topic's every change goes through it whole, and walking
/// it (a path written for every field, every object's keys sorted) was much of what the core did on a phone
/// (2026-10-19). Anything that does not fit is MISFIT, for `walk` to say. What went out as it is, or was made of the
/// very object as this shape before (`shapedBeside`, `reshaped`), is taken with one lookup by the object, nothing of it
/// walked (`same`); `fitted` counts what is walked.
function fit(v: unknown, ty: Ty): unknown {
  if (typeof ty === "object" && "opt" in ty) return v === null || v === undefined ? null : fit(v, ty.opt);
  if (wentOut(v, ty)) {
    walked.same++;
    return v;
  }
  if (typeof ty === "string" && v !== null && typeof v === "object") {
    // (one with what it goes out as made beside it: as it was made)
    const made = beside.get(v)?.get(ty);
    // (one a view shaped as another struct: as this one once, kept as it went out)
    const kept = made ?? (shaped.has(v) ? reshaped.get(v)?.get(ty) : undefined);
    if (kept !== undefined) {
      walked.same++;
      return kept;
    }
  }
  walked.fitted++;
  if (typeof ty === "object") {
    if ("vec" in ty) {
      if (!Array.isArray(v)) throw MISFIT;
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = fit(v[i], ty.vec);
      return out;
    }
    if ("tuple" in ty) {
      if (!Array.isArray(v) || v.length !== ty.tuple.length) throw MISFIT;
      return ty.tuple.map((t, i) => fit(v[i], t));
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw MISFIT;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) out[k] = fit((v as Record<string, unknown>)[k], ty.map);
    return out;
  }
  switch (ty) {
    case "Value":
      return v === undefined ? null : v;
    case "String":
      if (typeof v !== "string") throw MISFIT;
      return v;
    case "bool":
      if (typeof v !== "boolean") throw MISFIT;
      return v;
    case "f64":
    case "f32":
      if (typeof v !== "number") throw MISFIT;
      return v;
  }
  const ints = INTS[ty];
  if (ints) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < ints[0] || v > ints[1]) throw MISFIT;
    return v;
  }
  const shape = SHAPES[ty];
  if (!shape) throw new Error(`no shape ${ty}`);
  if (shape.kind === "enum") {
    if (typeof v !== "string" || !shape.values.includes(v)) throw MISFIT;
    return v;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw MISFIT;
  const obj = v as Record<string, unknown>;
  if (shape.kind === "tagged") {
    const tag = obj[shape.tag];
    if (typeof tag !== "string" || !has.call(shape.variants, tag) || !(shape.content in obj)) throw MISFIT;
    return { [shape.tag]: tag, [shape.content]: fit(obj[shape.content], shape.variants[tag]) };
  }
  // (one a view shaped as another struct: made as this one once, kept as it went out)
  const other = shaped.has(obj);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < shape.fields.length; i++) {
    const f = shape.fields[i]!;
    const fty = f.ty;
    let value: unknown;
    if (has.call(obj, f.name)) {
      const raw = obj[f.name];
      if (fty === "String") {
        if (typeof raw !== "string") throw MISFIT;
        value = raw;
      } else if (fty === "bool") {
        if (typeof raw !== "boolean") throw MISFIT;
        value = raw;
      } else if (typeof fty === "object" && "opt" in fty) {
        if (raw === null || raw === undefined) value = null;
        else if (fty.opt === "String") {
          if (typeof raw !== "string") throw MISFIT;
          value = raw;
        } else if (fty.opt === "bool") {
          if (typeof raw !== "boolean") throw MISFIT;
          value = raw;
        } else {
          value = fit(raw, fty.opt);
        }
      } else {
        value = fit(raw, fty);
      }
    } else if (f.default || shape.default) value = defaultOf(fty);
    else if (typeof fty === "object" && "opt" in fty) value = null;
    else throw MISFIT;
    if (value === null && f.skipNone) continue;
    out[f.name] = value;
  }
  if (other) {
    let by = reshaped.get(obj);
    if (by === undefined) reshaped.set(obj, (by = new Map()));
    by.set(ty, out);
    shaped.add(out);
    shapedAs.set(out, ty);
  }
  return out;
}
