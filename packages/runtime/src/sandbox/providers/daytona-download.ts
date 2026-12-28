import { Readable } from "node:stream";
import type { FileSystem } from "@daytonaio/sdk";
import { failWhenStalled } from "@opengeni/network/stalled-read";

/** How long a download may go without receiving anything. It ends at most a
 * quarter later. */
const DOWNLOAD_STALL_MS = 60_000;

/** The message never names the file or the sandbox. */
class DownloadStalledError extends Error {
  constructor(limitMs: number) {
    super(`the sandbox sent nothing for ${limitMs / 1000} seconds during a file download`);
    this.name = "TimeoutError";
  }
}

type DownloadApi = {
  downloadFiles(
    request: unknown,
    options?: object,
  ): Promise<{ data: AsyncIterable<Uint8Array>; headers: unknown }>;
};

/** Download one file, and end the request once nothing has arrived for a while.
 * The SDK pipes the response into its parser and waits for the parser alone, so
 * a body that stops or breaks midway would never end the call. A slow download
 * that still moves may take as long as it needs. */
export async function downloadDaytonaFile(
  native: () => Promise<FileSystem>,
  path: string,
  timeoutSec?: number,
  limitMs = DOWNLOAD_STALL_MS,
): Promise<Buffer> {
  return await failWhenStalled(
    limitMs,
    async (read) => {
      const files = await native();
      read.signal.throwIfAborted();
      const api = (files as unknown as { apiClient: DownloadApi }).apiClient;
      let body: Readable | undefined;
      try {
        return await new Promise<Buffer>((resolve, reject) => {
          const downloadFiles: DownloadApi["downloadFiles"] = async (request, options) => {
            const response = await api.downloadFiles(request, { ...options, signal: read.signal });
            body = Readable.from(read.follow(response.data), { objectMode: false });
            body.on("error", reject);
            return { ...response, data: body };
          };
          // The same SDK call, with this download's own request underneath.
          const call = Object.create(files, {
            apiClient: { value: Object.create(api, { downloadFiles: { value: downloadFiles } }) },
          }) as FileSystem;
          call.downloadFile(path, timeoutSec).then(resolve, reject);
        });
      } catch (error) {
        body?.destroy();
        throw error;
      }
    },
    (limit) => new DownloadStalledError(limit),
  );
}
