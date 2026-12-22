/** The S3 user-metadata header that carries an upload's expected sha256. */
export const S3_SHA256_METADATA_HEADER = "x-amz-meta-sha256";

/** Where the one-off presigned metadata probe writes (and then deletes) its
 * empty object. */
export const S3_METADATA_PROBE_PREFIX = ".opengeni/probes/presigned-query-metadata";

export const S3_METADATA_PROBE_TIMEOUT_MS = 10_000;

/** After a failed probe, uploads sign the header and probe again after this. */
export const S3_METADATA_PROBE_RETRY_MS = 60_000;

/** One query-metadata probe per S3-compatible store (endpoint and bucket) and
 * process, shared by every storage instance that talks to it. */
export const s3MetadataProbes = new Map<string, { kept: Promise<boolean>; retryAt: number }>();

export class S3MetadataProbeError extends Error {
  constructor(readonly status: number) {
    super(`object storage refused the metadata probe (HTTP ${status})`);
    this.name = "S3MetadataProbeError";
  }
}

/** Status and error name only: never the signed probe URL. */
export function probeErrorSummary(error: unknown): string {
  if (error instanceof S3MetadataProbeError) return `HTTP ${error.status}`;
  if (error instanceof Error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    return status ? `${error.name} (HTTP ${status})` : error.name;
  }
  return "unknown error";
}

export function discardResponseBody(body: unknown): void {
  if (!body || typeof body !== "object") return;
  if ("destroy" in body && typeof body.destroy === "function") {
    body.destroy();
  } else if ("cancel" in body && typeof body.cancel === "function") {
    (body.cancel() as Promise<void>).catch(() => undefined);
  }
}
