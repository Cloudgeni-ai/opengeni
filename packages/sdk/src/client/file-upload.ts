import { OpenGeniApiError, OpenGeniSecureContextRequiredError } from "../errors";
import type { FileUploadData, FileUploadSource } from "../types";

export function assertBrowserFileUploadSecureContext(): void {
  const secureContext =
    typeof window !== "undefined"
      ? window.isSecureContext
      : typeof globalThis.isSecureContext === "boolean"
        ? globalThis.isSecureContext
        : undefined;
  // The framework-agnostic SDK also runs in Node, Bun, Deno, and edge
  // runtimes. Preserve their existing upload behavior; this typed HTTPS error
  // is only meaningful where the browser exposes a secure-context state.
  if (secureContext === undefined) return;
  if (!secureContext) {
    throw new OpenGeniSecureContextRequiredError("insecure_context");
  }
  if (
    typeof globalThis.crypto === "undefined" ||
    typeof globalThis.crypto.subtle?.digest !== "function"
  ) {
    throw new OpenGeniSecureContextRequiredError("web_crypto_unavailable");
  }
}

type FileUploadPayload =
  | { kind: "bytes"; body: Blob | ArrayBuffer | string; sizeBytes: number }
  | { kind: "source"; source: FileUploadSource; sizeBytes: number };

function isFileUploadSource(data: FileUploadData): data is FileUploadSource {
  return (
    typeof data === "object" &&
    data !== null &&
    !(data instanceof Blob) &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    typeof (data as { send?: unknown }).send === "function"
  );
}

export function fileUploadPayload(data: FileUploadData): FileUploadPayload {
  // A caller-sent source (for example a native upload from disk) is never
  // read here: the SDK opens and completes the upload around its PUT.
  if (isFileUploadSource(data)) {
    if (!Number.isSafeInteger(data.sizeBytes) || data.sizeBytes <= 0) {
      throw new Error("File upload size must be a positive whole number of bytes");
    }
    return { kind: "source", source: data, sizeBytes: data.sizeBytes };
  }
  // Snapshot mutable inputs before hashing so the digest always describes the
  // exact bytes later sent to object storage. Copy Uint8Array views into a
  // Blob so byte offsets/shared buffers can't leak surrounding bytes.
  const body =
    data instanceof Uint8Array
      ? new Blob([data.slice()])
      : data instanceof ArrayBuffer
        ? data.slice(0)
        : data;
  const sizeBytes =
    typeof body === "string"
      ? new TextEncoder().encode(body).byteLength
      : body instanceof Blob
        ? body.size
        : body.byteLength;
  return { kind: "bytes", body, sizeBytes };
}

/** The largest file the SDK hashes before upload (Web Crypto needs it whole). */
export const FILE_UPLOAD_DIGEST_MAX_BYTES = 1024 ** 3;

/** Signed parts of one upload sent at once. */
export const FILE_UPLOAD_PARTS_IN_FLIGHT = 4;

/** Tries per part before the upload fails. */
export const FILE_UPLOAD_PART_ATTEMPTS = 3;

/** The first pause before a part is sent again; each later pause may be twice
 * as long, up to the maximum. Each pause is drawn at random below its bound,
 * so parts that failed together do not all come back at once. */
const FILE_UPLOAD_PART_RETRY_BASE_MS = 500;

const FILE_UPLOAD_PART_RETRY_MAX_MS = 8_000;

/** A part is sent again after a network failure, a timeout, or storage being
 * busy or failing (408, 429, 5xx). Other answers (an expired or refused
 * signature, say) would fail the same way again. */
export function retryablePartFailure(error: unknown): boolean {
  if (!(error instanceof OpenGeniApiError)) return true;
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

export async function partRetryPause(
  attempt: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const boundMs = Math.min(
    FILE_UPLOAD_PART_RETRY_MAX_MS,
    FILE_UPLOAD_PART_RETRY_BASE_MS * 2 ** (attempt - 1),
  );
  const pauseMs = Math.random() * boundMs;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, pauseMs);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

export async function sha256ForUpload(body: Blob | ArrayBuffer | string): Promise<string> {
  const bytes =
    typeof body === "string"
      ? new TextEncoder().encode(body)
      : body instanceof Blob
        ? new Uint8Array(await body.arrayBuffer())
        : new Uint8Array(body);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
