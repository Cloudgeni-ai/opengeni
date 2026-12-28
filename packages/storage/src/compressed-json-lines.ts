import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { constants as zlibConstants, createZstdCompress, createZstdDecompress } from "node:zlib";
import type { WorkspaceArchiveSpool } from "./workspace-archive-spool";

/**
 * zstd window for archive files: 2^27 bytes (128 MiB), with long-distance
 * matching. A session history repeats itself far apart (the same tool output,
 * file body or prompt reappears many megabytes later), which the default
 * level 9 window of a few MiB cannot see. Measured on a real 210 MB bundle:
 * 31.7 MB at level 9 today, 25.4 MB with this window, at the same CPU and
 * about 90 MiB more compressor memory while a large file is written (memory
 * grows with the input, so small sessions cost nothing extra). 2^27 is also
 * the largest window a default zstd decoder accepts, so every reader of an
 * existing or new file keeps working unchanged.
 */
export const COMPRESSED_JSON_LINES_WINDOW_LOG = 27;

/**
 * Stream JSON lines through zstd into a private file, metering the compressed
 * bytes. The session archive writes its bundle and transcript this way, and
 * the secret history scrub rewrites them the same way.
 */
export async function writeCompressedJsonLines(
  path: string,
  produce: (write: (line: string) => Promise<void>) => Promise<void>,
): Promise<WorkspaceArchiveSpool> {
  const zstd = createZstdCompress({
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: 9,
      [zlibConstants.ZSTD_c_windowLog]: COMPRESSED_JSON_LINES_WINDOW_LOG,
      [zlibConstants.ZSTD_c_enableLongDistanceMatching]: 1,
    },
  });
  const hash = createHash("sha256");
  let byteSize = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      byteSize += chunk.length;
      callback(null, chunk);
    },
  });
  const piping = pipeline(zstd, meter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  // A failure reaches the caller through write() or the await below; this keeps
  // it from counting as unhandled while `produce` is still busy elsewhere.
  piping.catch(() => undefined);
  const write = async (line: string) => {
    // Once the file has failed, no "drain" will come: fail the write instead.
    if (zstd.destroyed) throw zstd.errored ?? new Error("compressed JSON lines stream closed");
    if (!zstd.write(`${line}\n`)) await once(zstd, "drain");
  };
  try {
    await produce(write);
    zstd.end();
    await piping;
  } catch (error) {
    zstd.destroy(error instanceof Error ? error : new Error(String(error)));
    await piping.catch(() => undefined);
    await rm(path, { force: true });
    throw error;
  }
  return {
    path,
    byteSize,
    sha256: hash.digest("hex"),
    open: () => createReadStream(path),
    dispose: async () => rm(path, { force: true }),
  };
}

/**
 * Read the lines of a zstd-compressed JSON lines file, without the newlines.
 * Only "\n" ends a line, as the writer above puts it: `node:readline` also
 * breaks at U+2028 and U+2029, which JSON text may contain unescaped.
 */
export async function* readCompressedJsonLines(path: string): AsyncGenerator<string> {
  const file = createReadStream(path);
  const input = createZstdDecompress({
    params: { [zlibConstants.ZSTD_d_windowLogMax]: COMPRESSED_JSON_LINES_WINDOW_LOG },
  });
  // pipe() does not pass on a failed read, which would leave the loop waiting.
  file.on("error", (error) => input.destroy(error));
  file.pipe(input);
  const decoder = new StringDecoder("utf8");
  // The pieces of a line still being read, so a very long one is joined once.
  let pending: string[] = [];
  try {
    for await (const chunk of input) {
      const text = decoder.write(chunk as Buffer);
      let start = 0;
      for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
        pending.push(text.slice(start, end));
        const line = pending.join("");
        pending = [];
        start = end + 1;
        yield line;
      }
      if (start < text.length) pending.push(text.slice(start));
    }
    pending.push(decoder.end());
    const last = pending.join("");
    if (last) yield last;
  } finally {
    file.destroy();
    input.destroy();
  }
}
