import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { BrowserDownloadExportRequest } from "@opengeni/contracts";
import { InteractionControllerError } from "@opengeni/interaction";

const CONTENT_TYPE = "application/octet-stream";
const MAX_UPLOAD_URL_BYTES = 16 * 1024;
const MAX_UPLOAD_HEADERS = 16;
const MAX_UPLOAD_HEADER_BYTES = 16 * 1024;
/** An upload that moves no byte for this long has stalled and fails. There is
 * no limit on how long a moving upload takes. */
export const DEFAULT_UPLOAD_STALL_TIMEOUT_MS = 2 * 60_000;
/** Parts of one upload in flight at once. */
const PART_CONCURRENCY = 4;
/** Attempts per part; a part is resent on its own after a failure. */
const PART_ATTEMPTS = 3;

type UploadAuthority = BrowserDownloadExportRequest["upload"];
type DownloadFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
type UploadOptions = {
  /** Fail when no byte moves for this long (default two minutes). */
  stallTimeoutMs?: number;
  fetch?: DownloadFetch;
  now?: () => Date;
  /** Told every byte count the upload sends (a resent part counts again). */
  onProgress?: (bytes: number) => void;
};

/** A failed part waits before it is resent: an exponentially growing delay
 * from half to all of 500 ms × 2^attempt, so parts that failed together do
 * not retry together. */
export function partRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = 500 * 2 ** attempt;
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Stream one controller-private, integrity-verified download through a narrow
 * object-store grant: one PUT, or signed part PUTs for a large object. No
 * signed authority is retained or reflected in errors. */
export async function uploadBrowserDownload(
  filePathInput: string,
  authorityInput: UploadAuthority,
  expected: { sizeBytes: number; sha256: string },
  options: UploadOptions = {},
): Promise<void> {
  const authority = validateDownloadUploadAuthority(
    authorityInput,
    expected.sha256,
    options.now?.() ?? new Date(),
  );
  const filePath = resolve(filePathInput);
  const facts = await stat(filePath);
  if (!facts.isFile() || facts.size !== expected.sizeBytes) {
    throw new InteractionControllerError(
      "resource_unavailable",
      "browser download bytes are unavailable",
      true,
    );
  }
  const stallTimeoutMs = boundedStallTimeout(
    options.stallTimeoutMs ?? DEFAULT_UPLOAD_STALL_TIMEOUT_MS,
  );
  const send = options.fetch ?? fetch;
  if ("url" in authority) {
    await putRange(send, filePath, authority.url, authority.requiredHeaders, {
      offset: 0,
      sizeBytes: expected.sizeBytes,
      stallTimeoutMs,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    return;
  }
  const last = authority.parts.at(-1)!;
  if (last.offset + last.sizeBytes !== expected.sizeBytes) {
    throw new Error("browser download upload parts do not cover the file");
  }
  let next = 0;
  let failure: unknown = null;
  const worker = async () => {
    while (failure === null && next < authority.parts.length) {
      const part = authority.parts[next++]!;
      for (let attempt = 1; ; attempt++) {
        try {
          await putRange(send, filePath, part.url, part.requiredHeaders, {
            offset: part.offset,
            sizeBytes: part.sizeBytes,
            stallTimeoutMs,
            ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          });
          break;
        } catch (error) {
          if (attempt >= PART_ATTEMPTS || failure !== null) {
            failure ??= error;
            return;
          }
          await Bun.sleep(partRetryDelayMs(attempt));
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PART_CONCURRENCY, authority.parts.length) }, worker),
  );
  if (failure !== null) throw failure;
}

/** PUT `sizeBytes` of the file from `offset`, failing only when the transfer
 * stops moving for `stallTimeoutMs`. */
async function putRange(
  send: DownloadFetch,
  filePath: string,
  url: string,
  requiredHeaders: Record<string, string>,
  range: {
    offset: number;
    sizeBytes: number;
    stallTimeoutMs: number;
    onProgress?: (bytes: number) => void;
  },
): Promise<void> {
  const controller = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, range.stallTimeoutMs);
    timer.unref?.();
  };
  // A FileBlob request body crashes Bun standalone executables on Linux. The
  // file-backed stream preserves bounded-memory transfer while using the
  // stable fetch body path in both source and compiled browserd. Every chunk
  // the request pulls proves the upload is still moving.
  const source = Bun.file(filePath)
    .slice(range.offset, range.offset + range.sizeBytes)
    .stream();
  const body = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, sink) {
        arm();
        range.onProgress?.(chunk.byteLength);
        sink.enqueue(chunk);
      },
    }),
  );
  arm();
  try {
    let response: Response;
    try {
      response = await send(url, {
        method: "PUT",
        headers: { ...requiredHeaders, "content-length": String(range.sizeBytes) },
        body,
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      throw new InteractionControllerError(
        "resource_unavailable",
        stalled
          ? `browser download publication stalled: no data moved for ${Math.round(range.stallTimeoutMs / 1_000)} seconds`
          : "browser download publication transport failed",
        true,
      );
    }
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      throw new InteractionControllerError(
        "resource_unavailable",
        `browser download publication returned HTTP ${response.status}`,
        true,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

export function validateDownloadUploadAuthority(
  input: UploadAuthority,
  expectedSha256: string,
  now = new Date(),
): UploadAuthority {
  if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
    throw new Error("browser download upload digest is invalid");
  }
  const expiresAt = canonicalTimestamp(input.expiresAt);
  if (expiresAt.valueOf() <= now.valueOf())
    throw new Error("browser download upload grant expired");
  if ("parts" in input) {
    if (!Array.isArray(input.parts) || input.parts.length < 1) {
      throw new Error("browser download upload parts are invalid");
    }
    let offset = 0;
    const parts = input.parts.map((part, index) => {
      if (
        part.partNumber !== index + 1 ||
        part.offset !== offset ||
        !Number.isSafeInteger(part.sizeBytes) ||
        part.sizeBytes < 1
      ) {
        throw new Error("browser download upload parts are invalid");
      }
      offset += part.sizeBytes;
      return {
        partNumber: part.partNumber,
        offset: part.offset,
        sizeBytes: part.sizeBytes,
        // A part carries no content type or digest: the server sets both when
        // it joins the parts.
        url: validUploadUrl(part.url),
        requiredHeaders: validRequiredHeaders(part.requiredHeaders, expectedSha256, 0),
      };
    });
    return { parts, expiresAt: expiresAt.toISOString() };
  }
  const requiredHeaders = validRequiredHeaders(input.requiredHeaders, expectedSha256, 1);
  if (requiredHeaders["content-type"] !== CONTENT_TYPE) {
    throw new Error("browser download upload content type is invalid");
  }
  return {
    url: validUploadUrl(input.url),
    requiredHeaders,
    expiresAt: expiresAt.toISOString(),
  };
}

function validUploadUrl(value: string): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_UPLOAD_URL_BYTES) {
    throw new Error("browser download upload URL is invalid");
  }
  const url = new URL(value);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("browser download upload URL is invalid");
  }
  return url.toString();
}

function validRequiredHeaders(
  input: Record<string, string>,
  expectedSha256: string,
  minimum: number,
): Record<string, string> {
  const entries = Object.entries(input);
  if (entries.length < minimum || entries.length > MAX_UPLOAD_HEADERS) {
    throw new Error("browser download upload header count is invalid");
  }
  const requiredHeaders: Record<string, string> = {};
  let bytes = 0;
  for (const [rawName, value] of entries) {
    const name = rawName.toLowerCase();
    if (
      rawName !== name ||
      !allowedHeader(name) ||
      typeof value !== "string" ||
      /[\r\n]/u.test(value)
    ) {
      throw new Error("browser download upload header is invalid");
    }
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (bytes > MAX_UPLOAD_HEADER_BYTES) {
      throw new Error("browser download upload headers exceed their byte envelope");
    }
    requiredHeaders[name] = value;
  }
  for (const metadataName of ["x-amz-meta-sha256", "x-goog-meta-sha256", "x-ms-meta-sha256"]) {
    const value = requiredHeaders[metadataName];
    if (value !== undefined && value !== expectedSha256) {
      throw new Error("browser download upload metadata digest is invalid");
    }
  }
  return requiredHeaders;
}

function allowedHeader(name: string): boolean {
  return (
    name === "content-type" ||
    name === "x-ms-blob-type" ||
    name === "x-ms-meta-sha256" ||
    name === "x-goog-meta-sha256" ||
    name === "x-amz-meta-sha256"
  );
}

function canonicalTimestamp(value: string): Date {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString() !== value) {
    throw new Error("browser download upload expiry is invalid");
  }
  return parsed;
}

function boundedStallTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_000) {
    throw new Error("browser download upload stall timeout is invalid");
  }
  return value;
}
