// The files going up into a drive a part at a time that the page's host holds (`blob.hostFile`: its File, web/host.js
// H.heldFile, taken of it once), kept here by that id from the first part till the upload lets it go
// (`drive.upload.release`), as the native engines' bridge keeps a FileSource for each (client/core-ts/src/hosts/bridge.ts).

/// A drive's `drive.upload.part` or `drive.upload.release`, as the page's app sends it.
export interface DriveCall { call?: unknown; params?: { blob?: { hostFile?: unknown } } }

export class DriveHeld {
  readonly #files = new Map<number, Blob>();

  /// The call as the web's core takes it: its `blob` the host's File (none where the host has it no more: refused by the
  /// core as a part with nothing beside it); a release takes the File off the host even before any part went.
  take(m: DriveCall, heldFile: (id: number) => Blob | null): unknown {
    const id = m.params?.blob?.hostFile as number;
    let file = this.#files.get(id) ?? null;
    if (file === null) {
      file = heldFile(id);
      if (file !== null && m.call === "drive.upload.part") this.#files.set(id, file);
    }
    if (m.call === "drive.upload.release") this.#files.delete(id);
    const out = structuredClone(m) as { params: Record<string, unknown> };
    if (file !== null) out.params.blob = file;
    else delete out.params.blob;
    return out;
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
