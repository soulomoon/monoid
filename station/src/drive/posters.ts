// A small JPEG of a video's first frame. A local chat post warms the same cache that GET uses on demand.
// Drive files may change in place (since). Chat uploads are immutable.
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Codecs, hashOf, idOf } from "./thumbs.ts";
import { wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";
import { sizeOf } from "../sessions/image-size.ts";
import type { Attachment } from "../store/rows.ts";

const SIDE = 640;
const MAKING_MS = 30_000;

/// Whether a file is a video a poster is made for, by its name.
export const wanted = (name: string) => [".mp4", ".m4v", ".3gp", ".3g2", ".mov", ".webm", ".ogv", ".mkv", ".avi"].some((e) => name.toLowerCase().endsWith(e));

// Only self-contained movie formats. A playlist or concat script renamed to .mp4 must not open other files or URLs.
const localInput = ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,avi", "-threads", "1"];

function run(file: string, args: string[], until: number): Promise<string | null> {
  const timeout = Math.floor(until - wall.mono());
  if (timeout <= 0) return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    execFile(file, args, { timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout));
  }).catch(() => null);
}

const making = new Map<string, Promise<string | null>>();
export const posterPath = (video: string, thumbs: string) => join(thumbs, `${idOf(video)}.poster.jpg`);
const statOf = (path: string) => lstat(path).catch(() => undefined);

/// Check the JPEG's dimensions and end marker independently of ThumbHash. A missing native codec is
/// no reason to throw away a usable poster. Read only the header and tail, even for a damaged file.
async function usable(path: string, since?: number): Promise<boolean> {
  const st = await statOf(path);
  if (!st?.isFile() || st.size < 4 || (since !== undefined && st.mtimeMs < since)) return false;
  const file = await open(path, "r").catch(() => null);
  if (!file) return false;
  try {
    const head = Buffer.alloc(Math.min(st.size, 64 * 1024));
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    if (head.readUInt16BE() !== 0xffd8 || !sizeOf(head.subarray(0, bytesRead))) return false;
    if (bytesRead === st.size) return head.readUInt16BE(st.size - 2) === 0xffd9;
    return (await file.read(head, 0, 2, st.size - 2)).bytesRead === 2 && head.readUInt16BE() === 0xffd9;
  } catch {
    return false;
  } finally {
    await file.close();
  }
}

/// Only successes are cached. A later request may retry the same upload after a timeout or missing tool.
export async function poster(video: string, thumbs: string, since?: number, until?: number): Promise<string | null> {
  const path = posterPath(video, thumbs);
  if (await usable(path, since)) return path;
  if (!(await statOf(video))?.isFile()) return null;
  const pending = making.get(path);
  if (pending) return until === undefined ? pending : null; // A post never queues behind a long GET.
  const made = make(video, thumbs, path, until ?? wall.mono() + MAKING_MS).finally(() => making.delete(path));
  making.set(path, made);
  return made;
}

async function make(video: string, thumbs: string, path: string, until: number): Promise<string | null> {
  await mkdir(thumbs, { recursive: true });
  const work = await mkdtemp(join(thumbs, ".poster-"));
  try {
    const jpeg = join(work, "poster.jpg");
    let ok = false;
    if (platform.hasQuickLook && (await run("/usr/bin/qlmanage", ["-t", "-s", String(SIDE), "-o", work, video], until)) !== null) {
      // QuickLook writes <name>.png into the directory it is given.
      const png = (await readdir(work)).find((f) => f.endsWith(".png"));
      ok = png !== undefined && (await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", join(work, png), "--out", jpeg], until)) !== null;
    }
    if (!ok) {
      const scale = `scale='min(${SIDE},iw)':'min(${SIDE},ih)':force_original_aspect_ratio=decrease`;
      ok = (await run("ffmpeg", [
        "-nostdin", "-loglevel", "error", "-y", ...localInput, "-i", video, "-map", "0:V:0",
        "-frames:v", "1", "-filter_threads", "1", "-vf", scale, "-threads", "1", "-q:v", "4", jpeg,
      ], until)) !== null;
    }
    if (!ok || !(await usable(jpeg))) return null;
    await rename(jpeg, path);
    return path;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/// Only the local videos of a still.fail post come here. Share one deadline across its files, including cache
/// reads and hashing. At capacity, leave the poster to the first GET instead of queuing the message.
const POST_MS = 2_000;
const WORKERS = 2;
let active = 0;
export async function keepPosters(files: Attachment[], thumbs: string, using?: Codecs | null): Promise<Attachment[]> {
  // GET addresses the upload by its path. A sender may choose a different display name.
  const videos = files.flatMap((f, i) => wanted(f.path) ? [i] : []);
  const count = Math.min(videos.length, WORKERS - active);
  if (!count) return files;
  const until = wall.mono() + POST_MS;
  const out = files.slice();
  let next = 0;
  const worker = async () => {
    active++;
    try {
      while (next < videos.length && wall.mono() < until) {
        const index = next++;
        const i = videos[index];
        const file = files[i];
        if (making.has(posterPath(file.path, thumbs)) || !(await statOf(file.path))?.isFile()) continue;
        // Leave time for another clip if the first one is slow to decode.
        const end = index + count < videos.length ? Math.min(until, wall.mono() + POST_MS / 2) : until;
        if (!file.width || !file.height || !file.duration) out[i] = await probe(out[i], end);
        const jpeg = await poster(file.path, thumbs, undefined, end).catch(() => null);
        const hash = jpeg && wall.mono() < until ? await hashOf(jpeg, using) : null;
        if (hash) out[i] = { ...out[i], thumbhash: hash.hash };
      }
    } finally {
      active--;
    }
  };
  await wall.within(POST_MS, Promise.all(Array.from({ length: count }, worker)), "video previews").catch(() => {});
  // A late read may still complete. Never change a message after it was handed off.
  return out.slice();
}

/// WebM and Matroska in particular have no MP4 header. Read stream metadata only, never count frames by decoding.
async function probe(file: Attachment, until: number): Promise<Attachment> {
  const json = await run("ffprobe", [
    "-v", "error", ...localInput, "-select_streams", "V:0", "-show_entries",
    "stream=width,height,duration,nb_frames:stream_side_data=rotation:format=duration", "-of", "json", "-i", file.path,
  ], Math.min(until, wall.mono() + 500));
  if (!json) return file;
  try {
    const data = JSON.parse(json);
    const stream = data.streams?.[0];
    if (!stream) return file;
    const out = { ...file };
    const { width, height } = stream;
    if ((!file.width || !file.height) && [width, height].every((n) => Number.isInteger(n) && n > 0 && n < 100_000)) {
      const turned = stream.side_data_list?.some((d: { rotation?: number }) => Math.abs(d.rotation ?? 0) % 180 === 90);
      [out.width, out.height] = turned ? [height, width] : [width, height];
    }
    const duration = Math.round((Number(stream.duration) || Number(data.format?.duration)) * 1000);
    if (!file.duration && Number.isSafeInteger(duration) && duration > 0) out.duration = duration;
    const frames = Number(stream.nb_frames);
    if (!file.frames && Number.isInteger(frames) && frames > 0 && frames <= 0xffff_ffff) out.frames = frames;
    return out;
  } catch {
    return file;
  }
}
