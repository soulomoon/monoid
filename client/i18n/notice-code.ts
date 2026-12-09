// A station's own words as a code (a station catalog key and its values) beside the text it wrote in its own language,
// so a client says them in its reader's language: an entry's `noticeCode` (the station's `entries.notice`, as JSON).
// One declaration for the station (station/src/ops/notice-code.ts) and the client core (client/core-ts/src/notice-code.ts).
//
// Written with its members in this order, an absent one left out (never `null`); `args` in the order the en template
// names its placeholders. A code is valid only whole: `key` is a `station.` key of the station catalog
// (client/i18n/catalog/<lang>/station.json or station.refused.json), `args` names exactly that key's en placeholders, each a string of at most
// 4,000 UTF-16 units, a finite number, a `{list}` of at most 100 strings, or a code itself (at most 4 deep, valid by the
// same rules). A client given one that is not says the station's text as before.
//
// How a client shows a notice of a key (external or reportable, the profile it opens, the software it updates, its
// pill's own words) is client/i18n/notice-codes.json; a nested reason's software and pill there are its notice's only
// when it is the `why` of a `station.notice.cannotStartWhy` (station.updates.codexMissingHostChat makes that Codex's to
// repair).

/// A value a code's words take: a language-neutral one (a name, a path, a URL, a quote of a third party's words), a
/// number (said in the reader's number form), a code (the station's own words, said first in the reader's language),
/// or several neutral values (joined with the reader's `station.list.separator`).
export type NoticeArg = string | number | NoticeCode | { list: string[] };

export type NoticeCode = {
  key: string;
  args?: Record<string, NoticeArg>;
  /// A notice's only: its text begins with "⚠️ ".
  failed?: true;
  /// A notice's only: the UTF-16 offset in its text where words the station quotes as they are follow its own
  /// (a person's note, an agent's last words); `0 < restAt <= text.length`, else unused.
  restAt?: number;
};
