// Markdown (as agents write it) to Telegram's MarkdownV2 (https://core.telegram.org/bots/api#markdownv2-style), which
// rejects a whole message for one character left unescaped: so everything not read as markup is escaped, and what is
// read as markup is a small fixed set. The Pion station repeats this byte for byte (test/fixtures/telegram-vectors.json).
//
// Blocks, line by line: a fenced code block (``` with an optional language of [A-Za-z0-9_+#.-], closed by a bare ``` or
// the end), `#`..`######` headings (a bold line), `>` quotes (each line keeps its `>`); a table or any other line is text.
// Inline, left to right: `\` + punctuation (that character, escaped); a backtick run closed by the same run on the line
// (code); `[text](url)` (a link: the url has no spaces); `**x**` (bold: `*x*`); `*x*` and `_x_` (italic: `_x_`; `_` not
// inside a word); `~~x~~` (`~x~`); anything else a character at a time. `*` or `_` or `~` not opening one of those is
// text. Inside bold the italic and bold markers are text; headings do not nest bold either.
import { splitForSlack } from "../sessions/chat.ts";

/// Where a character goes: in text, in code (a code span or block), in a link's url.
export type Place = "text" | "code" | "url";

const TEXT_SPECIAL = new Set([..."_*[]()~`>#+-=|{}.!\\"]);

export function escapeV2(text: string, place: Place = "text"): string {
  let out = "";
  for (const c of text) {
    const special = place === "text" ? TEXT_SPECIAL.has(c) : place === "code" ? c === "`" || c === "\\" : c === ")" || c === "\\";
    out += special ? `\\${c}` : c;
  }
  return out;
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/// The index of `delim` closing an opener at `from` (after the opening one), or -1.
function closing(s: string, from: number, delim: string): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s.startsWith(delim, i) && !isSpace(s[i - 1]) && i > from) {
      if (delim === "*" && (s[i + 1] === "*" || s[i - 1] === "*")) continue;
      if (delim === "_" && (isWord(s[i + 1]) || s[i + 1] === "_" || s[i - 1] === "_")) continue;
      return i;
    }
  }
  return -1;
}

type Flags = { bold: boolean; links: boolean };

/// One line's inline markup.
function inline(s: string, flags: Flags): string {
  let out = "";
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length && /[!-/:-@[-`{-~]/.test(s[i + 1]!)) {
      out += escapeV2(s[i + 1]!);
      i += 2;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const fence = "`".repeat(n);
      const end = s.indexOf(fence, i + n);
      if (end > i + n && s[end + n] !== "`") {
        out += `\`${escapeV2(s.slice(i + n, end), "code")}\``;
        i = end + n;
        continue;
      }
      out += escapeV2(fence);
      i += n;
      continue;
    }
    if (c === "[" && flags.links) {
      const mid = s.indexOf("](", i + 1);
      if (mid > i + 1) {
        let depth = 1;
        let end = -1;
        for (let j = mid + 2; j < s.length; j++) {
          if (s[j] === "(") depth++;
          else if (s[j] === ")" && --depth === 0) {
            end = j;
            break;
          }
        }
        const url = end < 0 ? "" : s.slice(mid + 2, end);
        if (url !== "" && !/\s/.test(url)) {
          out += `[${inline(s.slice(i + 1, mid), { ...flags, links: false })}](${escapeV2(url, "url")})`;
          i = end + 1;
          continue;
        }
      }
    }
    if (s.startsWith("**", i) && !isSpace(s[i + 2]) && !flags.bold) {
      const end = closing(s, i + 2, "**");
      if (end > 0) {
        out += `*${inline(s.slice(i + 2, end), { ...flags, bold: true })}*`;
        i = end + 2;
        continue;
      }
    }
    if (s.startsWith("~~", i) && !isSpace(s[i + 2])) {
      const end = closing(s, i + 2, "~~");
      if (end > 0) {
        out += `~${inline(s.slice(i + 2, end), flags)}~`;
        i = end + 2;
        continue;
      }
    }
    if ((c === "*" || c === "_") && !flags.bold && s[i + 1] !== c && !isSpace(s[i + 1]) && !(c === "_" && isWord(s[i - 1]))) {
      const end = closing(s, i + 1, c);
      if (end > 0) {
        out += `_${inline(s.slice(i + 1, end), { ...flags, bold: true })}_`;
        i = end + 1;
        continue;
      }
    }
    out += escapeV2(c);
    i++;
  }
  return out;
}

const FENCE_OPEN = /^ {0,3}```([A-Za-z0-9_+#.-]*)[^`]*$/;
const FENCE_CLOSE = /^ {0,3}```\s*$/;

export function toMarkdownV2(md: string): string {
  const lines = md.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = FENCE_OPEN.exec(line);
    if (open) {
      const body: string[] = [];
      for (i++; i < lines.length && !FENCE_CLOSE.test(lines[i]!); i++) body.push(lines[i]!);
      out.push(`\`\`\`${open[1]}\n${escapeV2(body.join("\n"), "code")}\n\`\`\``);
      continue;
    }
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const text = inline(heading[1]!, { bold: true, links: true });
      out.push(text === "" ? "" : `*${text}*`);
      continue;
    }
    const quote = /^ {0,3}>\s?(.*)$/.exec(line);
    out.push(quote ? `>${inline(quote[1]!, { bold: false, links: true })}` : inline(line, { bold: false, links: true }));
  }
  return out.join("\n");
}

/// Where fences stand at the end of `text`: the line that opened the one still open, or null.
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    if (open === null) {
      if (FENCE_OPEN.test(line)) open = line.trim();
    } else if (FENCE_CLOSE.test(line)) open = null;
  }
  return open;
}

/// `md` in pieces of at most `limit` characters, a code block a cut falls in closed there and opened again after.
function pieces(md: string, limit: number): string[] {
  const out: string[] = [];
  let open: string | null = null;
  for (const raw of splitForSlack(md, limit)) {
    const text = open === null ? raw : `${open}\n${raw}`;
    open = openFence(text);
    out.push(open === null ? text : `${text}\n\`\`\``);
  }
  return out;
}

export const MAX_CHUNK = 3_500;
export const MAX_SENT = 4_096;

/// What goes out for `md`: each message's markdown (what is sent as plain text if Telegram refuses its markup) and its
/// MarkdownV2, the latter at most `MAX_SENT` long (an escape doubles a character: a piece that grows too long is cut again).
export function markdownChunks(md: string, limit = MAX_CHUNK): { md: string; v2: string }[] {
  const out: { md: string; v2: string }[] = [];
  for (const piece of pieces(md, limit)) {
    if (piece.trim() === "") continue;
    const v2 = toMarkdownV2(piece);
    if (v2.length <= MAX_SENT || limit <= 1) out.push({ md: piece, v2 });
    else out.push(...markdownChunks(piece, Math.max(1, Math.floor(Array.from(piece).length / 2))));
  }
  return out;
}

/// What goes out in place of a keyboard's chunk (the last of `chunks`) once Telegram refuses the keyboard: that chunk
/// again with every option numbered at its end. `options` are the card's numbered lines, `printed` those its text already
/// ends with. Where the chunk ends with all of them they are said again in order, among the rest; where their cut
/// leaves them partly in earlier chunks, only the others follow it. Only the last chunk is made again, so no earlier part
/// is ever sent twice, whatever the cut of the words.
export function fallbackChunks(chunks: readonly { md: string; v2: string }[], options: readonly { line: string; printed: boolean }[], limit = MAX_CHUNK): { md: string; v2: string }[] {
  const tail = chunks.at(-1)?.md ?? "";
  const printed = options.filter((o) => o.printed).map((o) => o.line).join("\n");
  const whole = printed === "" || tail.endsWith(printed);
  const head = whole && printed !== "" ? tail.slice(0, tail.length - printed.length).replace(/\n+$/, "") : tail;
  const lines = options.filter((o) => whole || !o.printed).map((o) => o.line).join("\n");
  return markdownChunks([head, lines].filter((p) => p !== "").join("\n\n"), limit);
}
