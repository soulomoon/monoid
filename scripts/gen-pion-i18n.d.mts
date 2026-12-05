// What scripts/gen-pion-i18n.mjs exports, for test/gen-pion-i18n.test.ts.

/// A key's words: plain, or a plural's `{one, other}`.
export type Words = string | { one?: string; other: string };
export interface Product {
  name: string;
  test: string;
  id: string;
  reverse: string;
}
export interface Brand {
  stillfail: Product;
  products: { zones: string[]; product: Product }[];
}
export interface Catalog {
  /// The parts' names (each `<part>.json`), sorted.
  parts: string[];
  /// Each language's words by key, every part merged.
  merged: Record<string, Record<string, Words>>;
  /// Each key's part.
  partOf: Record<string, string>;
}
export interface Token {
  kind: "str" | "ident" | "punct";
  value: string;
  line: number;
}
export interface Source {
  path: string;
  src: string;
  test: boolean;
}
export type Target = "station" | "client-core";

export const ROOT: string;
export const LANGS: string[];
export const STATION_OUT: string;
export const CLIENT_CORE_OUT: string;
export const CLIENT_CORE_PACKAGES: string;
export const CLIENT_CORE_KEYS_PER_FILE: number;
export function isClientCoreCatalog(name: string): boolean;
export const CLIENT_CORE_STATION_CODES_OUT: string;
export const TARGETS: Record<
  Target,
  { out: string; generate: (root?: string) => string; files?: (root?: string) => { out: string; text: string }[] }
>;

export function pionStr(s: string): string;
export function parseBrand(src: string): Brand;
export function loadCatalog(root?: string): Catalog;
export function tokenize(src: string, file?: string): Token[];
export function scanSource(
  src: string,
  file: string,
  parts: string[],
): { literals: { key: string; line: number }[]; calls: { key: string | null; line: number; fn: string }[] };
export function clientCoreSources(root?: string): Source[];
export function clientCoreKeys(catalog: Catalog, sources: Source[]): string[];
export function generateStation(root?: string): string;
/// What `client/i18n/notice-codes.json` says of each notice key, checked against the catalog.
export function noticeCodes(catalog: Catalog, root?: string): Record<string, Record<string, unknown>>;
export function stationCodeKeys(catalog: Catalog, table: Record<string, Record<string, unknown>>): string[];
export function generateClientCore(root?: string, sources?: Source[]): string;
export function generateClientCoreFiles(root?: string, sources?: Source[]): { out: string; text: string }[];
export function run(options: { targets: Target[]; check: boolean; root?: string }): string[];
export function main(argv: string[]): number;
