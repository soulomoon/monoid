import { createHash } from "node:crypto";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const permutations = [
  "0123456789", "1576283094", "5803796142", "8916043527",
  "9453126870", "4286573901", "2793806415", "7046913258",
];

// A 128-bit ULID uses only three bits of the first Base32 digit.
export function sessionBytes(id: string): Buffer | undefined {
  if (id.length !== 26 || id[0] > "7") return;
  let value = 0n;
  for (const char of id) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return;
    value = (value << 5n) | BigInt(digit);
  }
  return Buffer.from(value.toString(16).padStart(32, "0"), "hex");
}

// Match transcript_io's mar_sequence. The two check digits cover the sequence and the session.
function marSequence(sessionId: Buffer, first16: string): bigint | undefined {
  if (!/^[0-9]{16}$/.test(first16)) return;
  const seq = BigInt(first16.slice(0, 14));
  if (seq === 0n) return;

  // Verhoeff includes all 14 digits, including the leading zeros.
  let check = 0;
  for (let i = 1; i <= 14; i++) {
    const a = Number(permutations[i % 8][Number(first16[14 - i])]);
    const r = check < 5 ? a : 10 - a;
    check = (check + r) % 5 + 5 * (Math.floor(check / 5) ^ Math.floor(a / 5));
  }
  if (first16[14] !== "0432156789"[check]) return;

  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(seq);
  const digest = createHash("sha256").update("monoid-agent:event-id:v1\0").update(sessionId).update(bytes).digest();
  let digit = 0;
  for (const byte of digest) digit = (digit * 256 + byte) % 10;
  return digit === Number(first16[15]) ? seq : undefined;
}

export function isMarOwnedFile(sessionId: Buffer, part: "segments" | "artifacts", name: string, includeTmp: boolean): boolean {
  if (part === "artifacts") {
    return name.startsWith("live-") && name.endsWith(".log") && sessionBytes(name.slice(5, -4)) !== undefined;
  }
  const suffix = name.slice(16);
  if (suffix !== ".jsonl" && suffix !== ".jsonl.zst" && !(includeTmp && suffix === ".jsonl.zst.tmp")) return false;
  return marSequence(sessionId, name.slice(0, 16)) !== undefined;
}
