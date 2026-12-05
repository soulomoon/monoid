import { constants, zstdCompress, zstdDecompress } from "node:zlib";
import { promisify } from "node:util";
import { FLAG_ZSTD, HUB_STREAM_COMPRESS_MIN, HUB_STREAM_DECOMPRESSED_MAX } from "../../../shared/hub-stream-frame.ts";
import { hubZstdBlocks } from "../../../shared/hub-stream-zstd.ts";

const compressWhole = promisify(zstdCompress);
const params = { [constants.ZSTD_c_compressionLevel]: 3, [constants.ZSTD_c_windowLog]: 20 };
const decompressWhole = promisify(zstdDecompress);

export async function compressHubBody(body: Uint8Array): Promise<{ body: Uint8Array; flags: number }> {
  if (body.length < HUB_STREAM_COMPRESS_MIN) return { body, flags: 0 };
  const packed = await compressWhole(body, { params });
  return packed.length < body.length ? { body: packed, flags: FLAG_ZSTD } : { body, flags: 0 };
}

export async function decompressHubBody(body: Uint8Array): Promise<Buffer> {
  hubZstdBlocks(body);
  return decompressWhole(body, {
    maxOutputLength: HUB_STREAM_DECOMPRESSED_MAX,
    params: { [constants.ZSTD_d_windowLogMax]: 21 },
  });
}
