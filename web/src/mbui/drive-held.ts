// Page-to-worker file staging for the Pion Wasm core (`composer.add`, `drive.upload.part`, `drive.upload.release`):
// small/pasted files keep `blob: {hostBytes, type}` untouched with `bytes` beside the call; host-held files
// (`blob.hostFile`, taken once from web/host.js `H.heldFile`) keep `blob: {hostFile, size, type}` intact and carry
// their `Blob`s beside the call (`pickedFiles`) for `pion-worker.ts` to serve `pion_core_picked_{read,hash,release}`.
// Drive uploads reuse one `hostFile` across many `drive.upload.part` calls until `drive.upload.release`, so `DriveHeld`
// retains each drive file on the page until release (also surviving worker leader handovers).

/// A drive's `drive.upload.part` or `drive.upload.release`, as the page's app sends it.
export interface DriveCall { call?: unknown; params?: { blob?: { hostFile?: unknown } } }

export type PickedFileEntry = readonly [number, Blob];

export interface DriveTaken {
  message: unknown;
  pickedFiles: PickedFileEntry[];
}

export class DriveHeld {
  readonly #files = new Map<number, Blob>();

  /// Resolves a drive upload's `blob.hostFile` without replacing the JSON shape the Pion core expects: returns the
  /// held `Blob` in `pickedFiles` on `drive.upload.part` (or removes `blob` when the host has it no more, so the core
  /// refuses the part cleanly), and drops it on `drive.upload.release` (draining `heldFile` even before any part went).
  take(m: DriveCall, heldFile: (id: number) => Blob | null): DriveTaken {
    const id = m.params?.blob?.hostFile as number;
    let file = this.#files.get(id) ?? null;
    if (file === null) {
      file = heldFile(id);
      if (file !== null && m.call === "drive.upload.part") this.#files.set(id, file);
    }
    if (m.call === "drive.upload.release") {
      this.#files.delete(id);
      return { message: m, pickedFiles: [] };
    }
    if (file !== null) return { message: m, pickedFiles: [[id, file]] };
    const out = structuredClone(m) as { params: Record<string, unknown> };
    delete out.params.blob;
    return { message: out, pickedFiles: [] };
  }

  /// Whether a file of the host's is held for id `id`.
  has(id: number): boolean {
    return this.#files.has(id);
  }

  /// Every file held let go of (the page's core stopped).
  clear(): void {
    this.#files.clear();
  }
}

/// Packages a core call from the app for the web core worker (`worker.ts` `unwrap`): preserves `blob.hostBytes` and
/// `blob.hostFile` JSON for the Pion Wasm core, attaching `bytes` and any host-held `Blob`s in `{ withBytes, ... }`.
export function prepareCoreMessage(
  message: unknown,
  bytes: Uint8Array | null,
  driveHeld: DriveHeld,
  heldFile: (id: number) => Blob | null,
): unknown {
  const m = message as { call?: unknown; params?: { files?: unknown; blob?: { hostFile?: unknown } } } | null;
  let out: unknown = message;
  let pickedFiles: PickedFileEntry[] = [];

  if ((m?.call === "drive.upload.part" || m?.call === "drive.upload.release") && typeof m.params?.blob?.hostFile === "number") {
    const taken = driveHeld.take(m, heldFile);
    out = taken.message;
    pickedFiles = taken.pickedFiles;
  } else if (m?.call === "composer.add" && Array.isArray(m.params?.files)) {
    const files = m.params.files as { blob?: { hostBytes?: unknown; hostFile?: unknown } }[];
    let cloned: ({ params: { files: { blob?: { hostBytes?: unknown; hostFile?: unknown } }[] } }) | null = null;
    const seen = new Map<number, Blob | null>();
    for (let i = 0; i < files.length; i++) {
      const b = files[i]?.blob;
      if (!b || b.hostBytes !== undefined || typeof b.hostFile !== "number") continue;
      const id = b.hostFile;
      let file: Blob | null;
      if (seen.has(id)) {
        file = seen.get(id)!;
      } else {
        file = heldFile(id);
        seen.set(id, file);
        if (file !== null) pickedFiles.push([id, file]);
      }
      if (file === null) {
        cloned ??= structuredClone(m) as { params: { files: { blob?: { hostBytes?: unknown; hostFile?: unknown } }[] } };
        delete cloned.params.files[i]!.blob;
      }
    }
    if (cloned !== null) out = cloned;
  }

  if (bytes !== null || pickedFiles.length > 0) {
    return {
      withBytes: out,
      ...(bytes !== null ? { bytes } : {}),
      ...(pickedFiles.length > 0 ? { pickedFiles } : {}),
    };
  }
  return out;
}
