import { SiteDataError } from "@opengeni/db";
import type { Context } from "hono";
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { PublishedSiteDataViewer } from "../../site-data/service";
import { sitePublishedDataViewer } from "../../site-publishing/agent-data-tools";
import type { SiteGatewayFields } from "../../site-publishing/gateway-signature";
import { type SiteRuntimeHost, siteNotAvailableForViewer } from "../../site-publishing/runtime";
import { sitePublishingError } from "../../site-publishing/service";
import type { SiteRuntimeViewer } from "../../site-publishing/viewer";
import { siteDataHttpError } from "../site-data";

/** Request bodies site-runtime reads at most (the gateway enforces the same caps). */
export const SITE_RUNTIME_JSON_BODY_LIMIT = 4 * 1024 * 1024;

export const SITE_RUNTIME_FILE_BODY_LIMIT = 25 * 1024 * 1024;

/** The HTTP status an error will be answered with (500 when unknown). */
export function errorStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 100 && status < 600 ? status : 500;
}

export function invalidSiteRequest(message: string) {
  return sitePublishingError(400, "validation_failed", "site_invalid_request", message);
}

export function unsupported() {
  return sitePublishingError(
    404,
    "not_found",
    "site_operation_unsupported",
    "This operation is not available to published apps",
  );
}

export function parseJson<S extends z.ZodType>(bytes: Uint8Array, schema: S): z.infer<S> {
  let value: unknown = null;
  try {
    value = bytes.byteLength === 0 ? null : JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidSiteRequest("The request body must be JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw invalidSiteRequest(
      parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`)
        .join("; "),
    );
  return parsed.data;
}

/**
 * Site Data for a viewer: what the viewer's audience may not use answers
 * `not_available_for_viewer`; other refusals (a record the viewer does not
 * own, a manager-only write) keep their Site Data code.
 */
export async function runSiteData<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (
      error instanceof SiteDataError &&
      error.code === "forbidden" &&
      error.details.reason === "guest_access"
    )
      throw siteNotAvailableForViewer("site_data", error.message, error.details);
    if (error instanceof SiteDataError) throw siteDataHttpError(error);
    throw error;
  }
}

function tooLarge(limit: number) {
  return sitePublishingError(
    413,
    "limit_exceeded",
    "site_request_too_large",
    "This request body is too large",
    { limitBytes: limit },
  );
}

/**
 * Read a request body of at most `limit` bytes, hashing it as it arrives: a
 * larger declared length is refused before reading, and the stream is cut
 * off once it passes the cap.
 */
export async function readCappedBody(
  request: Request,
  limit: number,
): Promise<{ body: Uint8Array; sha256: string }> {
  const hash = createHash("sha256");
  const declared = request.headers.get("content-length")?.trim();
  if (declared && (!/^\d{1,15}$/u.test(declared) || Number(declared) > limit))
    throw tooLarge(limit);
  if (!request.body) return { body: new Uint8Array(), sha256: hash.digest("hex") };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge(limit);
      }
      hash.update(value);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body, sha256: hash.digest("hex") };
}

export type RuntimeRequest = {
  context: Context;
  url: URL;
  method: string;
  suffix: string;
  body: Uint8Array;
  fields: SiteGatewayFields;
  domain: string;
};

/** This Site's viewer (`user:<subject>` or `guest:<visitor>`) as Site Data and Site SQL see it. */
export const publishedViewer = (
  host: SiteRuntimeHost & { versionId: string },
  viewer: SiteRuntimeViewer,
): PublishedSiteDataViewer =>
  sitePublishedDataViewer(host, viewer.principal, viewer.kind === "guest", {
    access: viewer.kind,
    email: viewer.email,
  });
