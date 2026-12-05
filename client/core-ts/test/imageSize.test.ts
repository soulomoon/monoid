import assert from "node:assert/strict";
import { test } from "node:test";
import { headerSize, shownSize } from "../src/imageSize.ts";
import { exif, film, jpeg } from "./media-bytes.ts";

const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p));
const be32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, n >>> 8];

/// The size `b` is shown at, read as a phone's core reads a picked file: a part at a time, counting the parts.
async function shown(b: Uint8Array) {
  let reads = 0;
  const size = await shownSize(async (start, end) => { reads++; return b.slice(start, end); }, b.length);
  return { size, reads };
}

test("an_image_size_is_read_from_its_header", () => {
  assert.deepEqual(headerSize(bytes([0x89], "PNG\r\n\x1a\n", be32(13), "IHDR", be32(2880), be32(1800))), { width: 2880, height: 1800 });
  assert.deepEqual(headerSize(bytes("GIF89a", le16(320), le16(200))), { width: 320, height: 200 });
  // WebP: lossy, lossless and extended.
  assert.deepEqual(headerSize(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 ", [0, 0, 0, 0], [0, 0, 0], [0x9d, 0x01, 0x2a], le16(640), le16(480))), { width: 640, height: 480 });
  const bits = (100 - 1) | ((50 - 1) << 14);
  assert.deepEqual(headerSize(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8L", [0, 0, 0, 0], [0x2f], [bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, bits >>> 24], [0, 0, 0, 0, 0])), { width: 100, height: 50 });
  assert.deepEqual(headerSize(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", [0, 0, 0, 0], [0, 0, 0, 0], [999 & 255, 999 >> 8, 0], [499 & 255, 499 >> 8, 0])), { width: 1000, height: 500 });
  // Cut short, or no size: nothing.
  assert.equal(headerSize(bytes([0x89], "PNG\r\n\x1a\n", be32(13), "IHDR")), null);
  assert.equal(headerSize(bytes("GIF89a", le16(0), le16(200))), null);
});

test("a_jpeg_is_shown_at_its_frame_size_turned_as_its_exif_says", async () => {
  // A phone's screenshot, upright: its frame as it is.
  assert.deepEqual((await shown(jpeg(1140, 2616))).size, { width: 1140, height: 2616 });
  // A phone's photo kept on its side (orientation 6, 8: a quarter turn; 3: a half), in either byte order.
  assert.deepEqual((await shown(jpeg(4032, 3024, exif(6, true)))).size, { width: 3024, height: 4032 });
  assert.deepEqual((await shown(jpeg(4032, 3024, exif(8, false)))).size, { width: 3024, height: 4032 });
  assert.deepEqual((await shown(jpeg(4032, 3024, exif(3, true)))).size, { width: 4032, height: 3024 });
  // Its EXIF note with a thumbnail in it, the frame past the first part read: read on to it.
  assert.deepEqual((await shown(jpeg(4032, 3024, exif(6, true, 70_000)))).size, { width: 3024, height: 4032 });
  // No frame before its data: nothing.
  assert.equal((await shown(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 16], "JFIF\0", [1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xda, 0, 2]))).size, null);
});

test("a_film_is_shown_at_its_picture_track_size_turned_as_its_matrix_says", async () => {
  // A phone's screen recording: its data first, its header at its end, read from there.
  const recording = await shown(film(1140, 2616, { at: "end" }));
  assert.deepEqual(recording.size, { width: 1140, height: 2616 });
  assert.ok(recording.reads <= 3, `${recording.reads} reads`);
  // Recorded on its side, turned a quarter (and three quarters) by its matrix.
  assert.deepEqual((await shown(film(1920, 1080, { turn: 90 }))).size, { width: 1080, height: 1920 });
  assert.deepEqual((await shown(film(1920, 1080, { turn: 270, version: 1 }))).size, { width: 1080, height: 1920 });
  // Its sound track first (0 by 0), then the picture's; a 64-bit data box.
  assert.deepEqual((await shown(film(640, 360, { sound: true, large: true }))).size, { width: 640, height: 360 });
  // A non-video track (e.g. subtitle) with non-zero tkhd dimensions before the video track is skipped.
  assert.deepEqual((await shown(film(720, 1652, { subtitle: [300, 50], at: "end" }))).size, { width: 720, height: 1652 });
  // A video track whose tkhd is 0x0 falls back to stsd visual sample entry dimensions (with tkhd rotation applied).
  assert.deepEqual((await shown(film(0, 0, { stsd: [1920, 1080], turn: 90, at: "end" }))).size, { width: 1080, height: 1920 });
  // Slightly rounded quarter-turn matrix (non-zero cosine rounding) still swaps dimensions.
  assert.deepEqual((await shown(film(1920, 1080, { matrix: [1, 0x10000, 0xffff0000, 1] }))).size, { width: 1080, height: 1920 });
  // Sound alone: nothing.
  assert.equal((await shown(film(0, 0))).size, null);
});

test("an_avif_is_shown_at_its_primary_ispe_size_turned_by_irot", async () => {
  const box = (kind: string, body: Uint8Array) => bytes(be32(8 + body.length), kind, [...body]);
  const ftyp = box("ftyp", bytes("avif", be32(0)));
  // Plain 160x240 AVIF.
  const plain = bytes([...ftyp], [...box("meta", bytes([0, 0, 0, 0], [...box("iprp", box("ipco", box("ispe", bytes([0, 0, 0, 0], be32(160), be32(240)))))]))]);
  assert.deepEqual((await shown(plain)).size, { width: 160, height: 240 });
  // Thumbnail ispe (80x60, prop 1) before primary ispe (1200x800, prop 2) + irot 90deg (prop 3), linked via pitm=2 + ipma.
  const pitm = box("pitm", bytes([0, 0, 0, 0, 0, 2]));
  const ipco = box("ipco", bytes(
    [...box("ispe", bytes([0, 0, 0, 0], be32(80), be32(60)))],
    [...box("ispe", bytes([0, 0, 0, 0], be32(1200), be32(800)))],
    [...box("irot", bytes([1]))],
  ));
  const ipma = box("ipma", bytes(
    [0, 0, 0, 0], be32(2),
    [0, 1, 1, 0x81],       // item 1 -> prop 1 (thumbnail 80x60)
    [0, 2, 2, 0x82, 0x83], // item 2 (primary) -> prop 2 (1200x800) + prop 3 (irot 90deg)
  ));
  const multi = bytes([...ftyp], [...box("meta", bytes([0, 0, 0, 0], [...pitm], [...box("iprp", bytes([...ipco], [...ipma]))]))]);
  assert.deepEqual((await shown(multi)).size, { width: 800, height: 1200 });
  // Cropped + rotated AVIF (matching libavif clap_irot_imir_non_essential: ispe 12x34 -> clap 8x10 -> irot 90deg => 10x8).
  const clapIpco = box("ipco", bytes(
    [...box("ispe", bytes([0, 0, 0, 0], be32(12), be32(34)))],
    [...box("clap", bytes(be32(8), be32(1), be32(10), be32(1), be32(0), be32(1), be32(0), be32(1)))],
    [...box("irot", bytes([1]))],
  ));
  const clapIpma = box("ipma", bytes([0, 0, 0, 0], be32(1), [0, 1, 3, 0x81, 0x02, 0x03]));
  const cropped = bytes([...ftyp], [...box("meta", bytes([0, 0, 0, 0], [...box("pitm", bytes([0, 0, 0, 0, 0, 1]))], [...box("iprp", bytes([...clapIpco], [...clapIpma]))]))]);
  assert.deepEqual((await shown(cropped)).size, { width: 10, height: 8 });
  // Fractional clap cannot be resolved exactly -> returns null rather than wrong encoded dimensions.
  const badClapIpco = box("ipco", bytes(
    [...box("ispe", bytes([0, 0, 0, 0], be32(12), be32(34)))],
    [...box("clap", bytes(be32(15), be32(2), be32(10), be32(1), be32(0), be32(1), be32(0), be32(1)))],
  ));
  const badClapIpma = box("ipma", bytes([0, 0, 0, 0], be32(1), [0, 1, 2, 0x81, 0x02]));
  const badCropped = bytes([...ftyp], [...box("meta", bytes([0, 0, 0, 0], [...box("pitm", bytes([0, 0, 0, 0, 0, 1]))], [...box("iprp", bytes([...badClapIpco], [...badClapIpma]))]))]);
  assert.equal((await shown(badCropped)).size, null);
  // Primary item beyond the 256-entry ipma cap must return null rather than falling back to another item's 80x60 ispe.
  const entries: number[] = [];
  for (let id = 1; id <= 256; id++) entries.push(id >> 8, id & 255, 1, 0x81);
  entries.push(257 >> 8, 257 & 255, 2, 0x82, 0x83);
  const cappedIpma = box("ipma", bytes([0, 0, 0, 0], be32(257), entries));
  const capped = bytes([...ftyp], [...box("meta", bytes([0, 0, 0, 0], [...box("pitm", bytes([0, 0, 0, 0, 1, 1]))], [...box("iprp", bytes([...ipco], [...cappedIpma]))]))]);
  assert.equal((await shown(capped)).size, null);
});
