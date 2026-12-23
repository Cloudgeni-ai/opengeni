import { SITE_FRAME_HEADER } from "@opengeni/contracts/site-session-http";
import {
  SiteDataCollectionDefinitionRequest,
  SiteDataConfirmRequest,
  SiteDataFileScope,
  SiteDataGetRequest,
  SiteDataImportRequest,
  SiteDataQueryRequest,
  SiteDataWriteRequest,
  SITE_DATA_ERROR_STATUS,
  SITE_LIVE_TTL_SECONDS,
  type ErrorCode,
  type SiteLiveTicketResponse,
} from "@opengeni/contracts";
import { requireAccessGrant, type ApiRouteDeps } from "@opengeni/core";
import { SiteDataError } from "@opengeni/db";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ApiHttpError } from "../http/api-error";
import { USER_CONTENT_SECURITY_HEADERS } from "../http/user-content";
import {
  defineSiteDataCollection,
  deleteSiteDataCollection,
  deleteSiteDataFile,
  describeSiteData,
  exportSiteData,
  getSiteDataFileUrl,
  getSiteDataRecord,
  importSiteData,
  listSiteDataFiles,
  querySiteData,
  resetSiteDataCollection,
  uploadSiteDataFile,
  watchSiteData,
  writeSiteData,
} from "../site-data/operations";
import {
  SITE_LIVE_TICKET_SECONDS,
  createSiteLiveTicket,
  siteLiveConfigured,
  siteLiveConsoleUrl,
} from "../site-live/service";
import type { SiteDataSurface } from "../site-data/service";

const SiteId = z.string().uuid();

const PUBLIC_CODE: Record<SiteDataError["code"], ErrorCode> = {
  validation: "validation_failed",
  conflict: "conflict",
  not_found: "not_found",
  forbidden: "forbidden",
  quota_exceeded: "limit_exceeded",
  rate_limited: "limit_exceeded",
};

/** Typed Site Data errors in the public envelope; `details.code` is the Site Data code. */
export function siteDataHttpError(error: SiteDataError): ApiHttpError {
  return new ApiHttpError(SITE_DATA_ERROR_STATUS[error.code], {
    code: PUBLIC_CODE[error.code],
    message: error.message,
    retryable: error.code === "rate_limited" || error.details.retryable === true,
    outcomeUnknown: false,
    details: { ...error.details, code: error.code },
  });
}

export async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SiteDataError) throw siteDataHttpError(error);
    throw error;
  }
}

function invalid(message: string): ApiHttpError {
  return siteDataHttpError(new SiteDataError("validation", message));
}

async function body<S extends z.ZodType>(context: Context, schema: S): Promise<z.infer<S>> {
  const parsed = schema.safeParse(await context.req.json().catch(() => null));
  if (!parsed.success)
    throw invalid(
      parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`)
        .join("; "),
    );
  return parsed.data;
}

function siteId(context: Context): string {
  const parsed = SiteId.safeParse(context.req.param("artifactId"));
  if (!parsed.success) throw siteDataHttpError(new SiteDataError("not_found", "App not found"));
  return parsed.data;
}

/**
 * Requests a host forwards from a Site frame carry the host-set frame marker
 * and the pinned Site id. Either one makes the request framed; a frame
 * without its Site id names no Site and is refused.
 */
export function surface(context: Context): SiteDataSurface {
  const frame = context.req.header("x-opengeni-site-id");
  const marked = context.req.header(SITE_FRAME_HEADER) !== undefined;
  if (!frame && !marked) return {};
  return { frameSiteId: frame ?? "" };
}

function framed(context: Context): boolean {
  return surface(context).frameSiteId !== undefined;
}

/** The request's declared Content-Length, when it is a plain number. */
function declaredLength(context: Context): number | undefined {
  const declared = context.req.header("content-length");
  return declared !== undefined && /^\d{1,15}$/u.test(declared) ? Number(declared) : undefined;
}

/** Read an upload body, refusing it as soon as it passes the size cap. */
async function boundedBody(context: Context, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new SiteDataError("quota_exceeded", "This file is too large", {
      quota: "file_bytes",
      limit: maxBytes,
    });
  const declared = declaredLength(context);
  if (declared !== undefined && declared > maxBytes) throw tooLarge();
  const stream = context.req.raw.body;
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Site Data routes. Reads and record writes need Site access (the viewer's
 * audience and `artifacts:read`); the collection's access mode decides the
 * rest. Management (describe, define, reset, import, export) needs a manager.
 */
/**
 * A Site Data file upload. It streams its body under its own per-file cap,
 * read only after access, the rate window and the quota pass, so the generic
 * request ceiling (which buffers bodies without a Content-Length) skips it.
 */
export function isSiteDataFileUploadRequest(method: string, pathname: string): boolean {
  return (
    method === "POST" &&
    /^\/v1\/workspaces\/[^/]+\/published-artifacts\/[^/]+\/files$/u.test(pathname)
  );
}

export function registerSiteDataRoutes(app: Hono, deps: ApiRouteDeps): void {
  const base = "/v1/workspaces/:workspaceId/published-artifacts/:artifactId";
  const grantFor = (context: Context, permission: "artifacts:read" | "artifacts:publish") =>
    requireAccessGrant(context, deps, context.req.param("workspaceId")!, permission);

  app.get(`${base}/data`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    if (framed(context)) throw invalid("Use site.data from an app");
    return context.json(await run(() => describeSiteData(deps, grant, siteId(context))));
  });

  app.put(`${base}/data/collections/:name`, async (context) => {
    const grant = await grantFor(context, "artifacts:publish");
    const request = await body(context, SiteDataCollectionDefinitionRequest);
    if (framed(context))
      throw siteDataHttpError(new SiteDataError("forbidden", "An app cannot define collections"));
    const result = await run(() =>
      defineSiteDataCollection(deps, grant, siteId(context), context.req.param("name")!, request),
    );
    return context.json(result.collection, result.created ? 201 : 200);
  });

  app.delete(`${base}/data/collections/:name`, async (context) => {
    const grant = await grantFor(context, "artifacts:publish");
    if (context.req.query("confirm") !== "true")
      throw invalid("Deleting a collection needs confirm=true");
    if (framed(context))
      throw siteDataHttpError(new SiteDataError("forbidden", "An app cannot delete collections"));
    return context.json(
      await run(() =>
        deleteSiteDataCollection(deps, grant, siteId(context), context.req.param("name")!),
      ),
    );
  });

  app.post(`${base}/data/collections/:name/reset`, async (context) => {
    const grant = await grantFor(context, "artifacts:publish");
    await body(context, SiteDataConfirmRequest);
    if (framed(context))
      throw siteDataHttpError(new SiteDataError("forbidden", "An app cannot clear collections"));
    return context.json(
      await run(() =>
        resetSiteDataCollection(deps, grant, siteId(context), context.req.param("name")!),
      ),
    );
  });

  app.post(`${base}/data/collections/:name/import`, async (context) => {
    const grant = await grantFor(context, "artifacts:publish");
    const request = await body(context, SiteDataImportRequest);
    if (framed(context))
      throw siteDataHttpError(new SiteDataError("forbidden", "An app cannot import records"));
    return context.json(
      await run(() =>
        importSiteData(deps, grant, siteId(context), context.req.param("name")!, request),
      ),
    );
  });

  app.get(`${base}/data/collections/:name/export`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    const format = context.req.query("format") === "csv" ? "csv" : "json";
    if (framed(context))
      throw siteDataHttpError(new SiteDataError("forbidden", "An app cannot export records"));
    const name = context.req.param("name")!;
    const exported = await run(() => exportSiteData(deps, grant, siteId(context), name, format));
    return new Response(exported.content, {
      headers: {
        "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/json",
        "Content-Disposition": `attachment; filename="${name}.${format}"`,
        ...USER_CONTENT_SECURITY_HEADERS,
        "X-OpenGeni-Export-Truncated": exported.truncated ? "true" : "false",
      },
    });
  });

  /**
   * A short-lived ticket for the console's live connection to this Site
   * (new versions, and changes to the collections the Site's frame may
   * read). 404 when this deployment has no live hints; the console then
   * keeps checking for new versions on its own.
   */
  app.post(`${base}/live`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    if (framed(context))
      throw siteDataHttpError(
        new SiteDataError("forbidden", "An app cannot open the console's live connection"),
      );
    const id = siteId(context);
    const url = siteLiveConsoleUrl(deps.settings);
    if (!url || !siteLiveConfigured(deps.settings) || !deps.settings.sitesGatewaySecret)
      throw siteDataHttpError(
        new SiteDataError("not_found", "Live updates are not available here"),
      );
    let watched: { seq: number; collections: string[]; ttlSeconds: number } = {
      seq: 0,
      collections: [],
      ttlSeconds: SITE_LIVE_TTL_SECONDS,
    };
    try {
      // What the Site's own frame may read: the hints feed that frame.
      watched = await watchSiteData(deps, grant, id, { frameSiteId: id });
    } catch (error) {
      // An archived Site still hears about versions; an unknown one is 404.
      if (!(error instanceof SiteDataError) || error.code === "not_found")
        throw error instanceof SiteDataError ? siteDataHttpError(error) : error;
    }
    const expiresAt = Math.floor(Date.now() / 1000) + SITE_LIVE_TICKET_SECONDS;
    const ticket = createSiteLiveTicket(deps.settings.sitesGatewaySecret, {
      siteId: id,
      collections: watched.collections,
      seq: watched.seq,
      expiresAt,
      // The ticket may be used up to its own lifetime later: never outlive the watch.
      ttlSeconds: Math.max(30, watched.ttlSeconds - SITE_LIVE_TICKET_SECONDS),
    });
    const response: SiteLiveTicketResponse = {
      url: `${url}?ticket=${encodeURIComponent(ticket)}`,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      seq: watched.seq,
    };
    context.header("cache-control", "no-store");
    return context.json(response);
  });

  app.post(`${base}/data/query`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    const request = await body(context, SiteDataQueryRequest);
    return context.json(
      await run(() => querySiteData(deps, grant, siteId(context), request, surface(context))),
    );
  });

  app.post(`${base}/data/get`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    const request = await body(context, SiteDataGetRequest);
    const record = await run(() =>
      getSiteDataRecord(deps, grant, siteId(context), request, surface(context)),
    );
    return context.json({ record });
  });

  app.post(`${base}/data/write`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    const request = await body(context, SiteDataWriteRequest);
    const written = await run(() =>
      writeSiteData(deps, grant, siteId(context), request.operations, surface(context)),
    );
    return context.json({ results: written.results });
  });

  app.get(`${base}/files`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    const limit = Number(context.req.query("limit") ?? "100");
    return context.json(
      await run(() =>
        listSiteDataFiles(
          deps,
          grant,
          siteId(context),
          {
            limit: Number.isFinite(limit) ? limit : 100,
            cursor: context.req.query("cursor") ?? null,
          },
          surface(context),
        ),
      ),
    );
  });

  app.post(`${base}/files`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    const scope = SiteDataFileScope.safeParse(context.req.query("scope") ?? "shared");
    if (!scope.success) throw invalid("scope must be shared or private");
    // The body is read only after access, the rate window and the quota pass.
    const file = await run(() =>
      uploadSiteDataFile(
        deps,
        grant,
        siteId(context),
        {
          name: context.req.query("name"),
          contentType: context.req.header("content-type"),
          body: {
            declaredBytes: declaredLength(context),
            read: () => boundedBody(context, deps.settings.siteDataMaxFileBytes),
          },
          scope: scope.data,
        },
        surface(context),
      ),
    );
    return context.json(file, 201);
  });

  app.get(`${base}/files/:fileId`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    return context.json(
      await run(() =>
        getSiteDataFileUrl(
          deps,
          grant,
          siteId(context),
          context.req.param("fileId")!,
          surface(context),
        ),
      ),
    );
  });

  app.delete(`${base}/files/:fileId`, async (context) => {
    const grant = await grantFor(context, "artifacts:read");
    return context.json(
      await run(() =>
        deleteSiteDataFile(
          deps,
          grant,
          siteId(context),
          context.req.param("fileId")!,
          surface(context),
        ),
      ),
    );
  });
}
