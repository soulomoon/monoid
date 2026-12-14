// Bounded in-memory LRU cache for conditional GET ETag / 304 validation.
// Keyed by `(station, scope, path)` where `scope` captures account epoch and workspace auth generation.
// Domain-agnostic; 1:1 with `pion/client-core/packages/sync/src/etag_cache.pion`.

/// Maximum number of cached GET entries.
export const ETAG_CACHE_MAX_ENTRIES = 512;
/// Maximum total cached UTF-8 payload bytes (8 MiB).
export const ETAG_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/// Maximum single cached entry size in bytes (1 MiB); larger responses are not cached.
export const ETAG_CACHE_MAX_ENTRY_BYTES = 1024 * 1024;

export interface EtagCacheEntry {
  readonly etag: string;
  readonly answer: unknown;
  readonly bytes: number;
}

export function etagCacheKey(station: string, scope: string, path: string): string {
  return `${station}\n${scope}\n${path}`;
}

export class GetEtagCache {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
  readonly #entries = new Map<string, EtagCacheEntry>();
  #totalBytes = 0;

  constructor(
    maxEntries = ETAG_CACHE_MAX_ENTRIES,
    maxBytes = ETAG_CACHE_MAX_BYTES,
    maxEntryBytes = ETAG_CACHE_MAX_ENTRY_BYTES,
  ) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  /// Look up without modifying LRU order.
  peek(key: string): EtagCacheEntry | undefined {
    return this.#entries.get(key);
  }

  /// Promote an existing key to most-recently-used.
  touch(key: string): boolean {
    const entry = this.#entries.get(key);
    if (entry === undefined) return false;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return true;
  }

  /// Store or update an entry, evicting oldest entries when over entry or byte caps.
  /// Entries exceeding `maxEntryBytes` or with empty ETag are not stored (and evict any prior entry for `key`).
  set(key: string, etag: string, answer: unknown, bytes: number): boolean {
    this.delete(key);
    if (etag === "" || bytes < 0 || bytes > this.maxEntryBytes || this.maxEntries <= 0 || this.maxBytes <= 0) {
      return false;
    }
    this.#entries.set(key, { etag, answer, bytes });
    this.#totalBytes += bytes;
    this.#evict();
    return this.#entries.has(key);
  }

  delete(key: string): boolean {
    const prev = this.#entries.get(key);
    if (prev === undefined) return false;
    this.#entries.delete(key);
    this.#totalBytes -= prev.bytes;
    return true;
  }

  deleteWhere(match: (key: string) => boolean): void {
    for (const key of [...this.#entries.keys()]) {
      if (match(key)) this.delete(key);
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#totalBytes = 0;
  }

  #evict(): void {
    while (this.#entries.size > this.maxEntries || this.#totalBytes > this.maxBytes) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }
}
