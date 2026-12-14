import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { hasBrotliCopy } from "./src/web-assets.ts";

const compress = promisify(brotliCompress);

/** Compress the boot files in parallel after Vite writes the core and copies the app. */
export async function packWeb(dir: string): Promise<void> {
  const paths = ["mbui", "assets"].flatMap((folder) => {
    const root = join(dir, folder);
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((name) => hasBrotliCopy(`/${folder}/${name}`)).map((name) => join(root, name));
  });
  await Promise.all(paths.map(async (path) => {
    const bytes = await readFile(path);
    const packed = await compress(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 10,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    });
    await writeFile(path + ".br", packed);
  }));
}
