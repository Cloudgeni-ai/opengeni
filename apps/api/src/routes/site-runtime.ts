import { SITE_RUNTIME_API_PREFIX, matchSiteOperation } from "@opengeni/contracts";
import { type ApiRouteDeps, cancelPublishedSiteSession } from "@opengeni/core";
import type { Context, Hono } from "hono";
import { createHash } from "node:crypto";
import {
  SITE_RUNTIME_REQUEST_METRIC,
  SITE_TIMING_BUCKETS,
  siteRuntimeOpLabel,
  statusClass,
} from "../site-live/metrics";
import {
  type SiteGatewayRefusalReason,
  sameSha256Hex,
  verifySiteGatewayRequest,
} from "../site-publishing/gateway-signature";
import {
  configuredSitesDomain,
  setSitePublishingCancellation,
  sitePublishingError,
} from "../site-publishing/service";
import {
  createSiteHostHandlers,
  createSiteReportHandlers,
  createSiteSignInHandlers,
} from "./site-runtime/host";
import { createSiteOperationHandlers } from "./site-runtime/operations";
import {
  type RuntimeRequest,
  SITE_RUNTIME_FILE_BODY_LIMIT,
  SITE_RUNTIME_JSON_BODY_LIMIT,
  errorStatus,
  readCappedBody,
  unsupported,
} from "./site-runtime/requests";
import { createSiteSessionOperations } from "./site-runtime/session-operations";
import { createSiteStorageOperations } from "./site-runtime/storage-operations";
import { createSiteViewerAccess } from "./site-runtime/viewer-access";

export {
  SITE_VERSION_GRACE_SECONDS,
  SITE_VERSION_CONTENT_SECURITY_POLICY,
} from "./site-runtime/host";
export {
  SITE_RUNTIME_JSON_BODY_LIMIT,
  SITE_RUNTIME_FILE_BODY_LIMIT,
} from "./site-runtime/requests";
export { siteSessionProjection } from "./site-runtime/session-operations";

const FILE_UPLOAD_SUFFIX = "/published-artifacts/current/files";

/** SHA-256 of the empty body: what the gateway signs for GET and HEAD. */
const EMPTY_BODY_SHA256 = createHash("sha256").digest("hex");

/** Add a Server-Timing header, copying the response when its headers are immutable. */
function withServerTiming(response: Response, value: string): Response {
  try {
    response.headers.append("server-timing", value);
    return response;
  } catch {
    const copy = new Response(response.body, response);
    copy.headers.append("server-timing", value);
    return copy;
  }
}

export function registerSiteRuntimeRoutes(app: Hono, deps: ApiRouteDeps): void {
  const access = createSiteViewerAccess(app, deps);
  const host = createSiteHostHandlers(deps, access);
  const signIn = createSiteSignInHandlers(deps);
  const reports = createSiteReportHandlers(deps);
  const storage = createSiteStorageOperations(deps);
  const sessionOperations = createSiteSessionOperations(deps, access);
  const operations = createSiteOperationHandlers(deps, access, reports, storage, sessionOperations);
  const { appServerHost, hostLookup, versionHtml, versionAsset, liveAdmit } = host;
  const { exchange, logout, viewAs } = signIn;
  const { platformRequests, platformTimings, report } = reports;
  const { tools, operation } = operations;
  // Lifecycle cancellation is a native internal command, never viewer dispatch.
  setSitePublishingCancellation(deps.settings, (input) => cancelPublishedSiteSession(deps, input));

  /**
   * Every site-runtime request is measured by Site operation (a closed
   * label set) and answers with Server-Timing: `auth` is the signature check
   * and body read, `app` the operation itself.
   */
  const handler = async (context: Context): Promise<Response> => {
    const started = performance.now();
    const timing = { authMs: 0 };
    let status = 500;
    let op = "other";
    try {
      const url = new URL(context.req.url);
      const method = context.req.method.toUpperCase();
      op = siteRuntimeOpLabel(method, url.pathname.slice(SITE_RUNTIME_API_PREFIX.length));
      const response = await handle(context, timing);
      status = response.status;
      const appMs = performance.now() - started - timing.authMs;
      return withServerTiming(
        response,
        `auth;dur=${timing.authMs.toFixed(1)}, app;dur=${appMs.toFixed(1)}`,
      );
    } catch (error) {
      status = errorStatus(error);
      throw error;
    } finally {
      deps.observability?.observeHistogram({
        ...SITE_RUNTIME_REQUEST_METRIC,
        labels: { op, status_class: statusClass(status) },
        value: (performance.now() - started) / 1000,
        buckets: SITE_TIMING_BUCKETS,
      });
    }
  };

  const handle = async (context: Context, timing: { authMs: number }): Promise<Response> => {
    const authStarted = performance.now();
    const domain = configuredSitesDomain(deps.settings);
    if (!domain || !deps.settings.sitesGatewaySecret)
      throw sitePublishingError(
        404,
        "not_found",
        "sites_publishing_disabled",
        "Publishing apps is not enabled on this deployment",
      );
    const url = new URL(context.req.url);
    const method = context.req.method.toUpperCase();
    const secrets = [deps.settings.sitesGatewaySecret, deps.settings.sitesGatewaySecretPrevious];
    const refuse = (reason: SiteGatewayRefusalReason) =>
      sitePublishingError(
        401,
        "unauthenticated",
        "site_gateway_signature_invalid",
        "This request was not signed by the app gateway",
        { reason },
      );
    // The gateway signature first: nothing about the request is trusted before
    // it. It is checked from the headers alone (the gateway signs the body
    // hash and sends it as a header), so an unsigned request is refused
    // before its body is read; the body is then read under the cap, hashed
    // as it arrives, and must match the signed hash.
    const headers = context.req.raw.headers;
    const pathWithQuery = `${url.pathname}${url.search}`;
    const verified = verifySiteGatewayRequest({ method, pathWithQuery, headers, secrets });
    if (!verified.ok) throw refuse(verified.reason);
    const suffix = url.pathname.slice(SITE_RUNTIME_API_PREFIX.length);
    const read =
      method === "GET" || method === "HEAD"
        ? { body: new Uint8Array(), sha256: EMPTY_BODY_SHA256 }
        : await readCappedBody(
            context.req.raw,
            method === "POST" && suffix === FILE_UPLOAD_SUFFIX
              ? SITE_RUNTIME_FILE_BODY_LIMIT
              : SITE_RUNTIME_JSON_BODY_LIMIT,
          );
    if (!sameSha256Hex(read.sha256, verified.bodySha256)) throw refuse("body_mismatch");
    timing.authMs = performance.now() - authStarted;
    const body = read.body;
    context.header("cache-control", "no-store");
    const runtime: RuntimeRequest = {
      context,
      url,
      method,
      suffix,
      body,
      fields: verified.fields,
      domain,
    };
    return await route(runtime);
  };

  const route = async (request: RuntimeRequest): Promise<Response> => {
    const { method, suffix } = request;
    if (method === "GET" && suffix === "/host") return await hostLookup(request);
    const version = /^\/versions\/([^/]+)\/html$/u.exec(suffix);
    if (method === "GET" && version) return await versionHtml(request, version[1]!);
    if ((method === "GET" || method === "HEAD") && suffix.startsWith("/assets/"))
      return await versionAsset(request, suffix.slice("/assets/".length), method);
    if (method === "POST" && suffix === "/auth/exchange") return await exchange(request);
    if (method === "POST" && suffix === "/auth/logout") return await logout(request);
    if (method === "POST" && suffix === "/auth/view-as") return await viewAs(request);
    if (method === "POST" && suffix === "/platform/requests")
      return await platformRequests(request);
    if (method === "POST" && suffix === "/platform/timings") return await platformTimings(request);
    if (method === "POST" && suffix === "/live/admit") return await liveAdmit(request);
    const serverHost = /^\/app-server\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/host$/u.exec(suffix);
    if (method === "POST" && serverHost)
      return await appServerHost(request, serverHost[1]!, serverHost[2]!);
    if (method === "POST" && suffix === "/site/reports") return await report(request);
    const tool = /^\/tools\/([a-z][a-z-]*)$/u.exec(suffix);
    if (method === "POST" && tool) return await tools(request, tool[1]!);
    const sitePath = suffix === "/v1/config/client" ? suffix : `/v1/workspaces/site-host${suffix}`;
    const matched = matchSiteOperation(method, sitePath);
    if (!matched) throw unsupported();
    return await operation(request, matched.operation.id);
  };

  app.all(SITE_RUNTIME_API_PREFIX, handler);

  app.all(`${SITE_RUNTIME_API_PREFIX}/*`, handler);
}
