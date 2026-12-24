import {
  APP_SERVER_RUN_TOKEN_HEADER,
  SITE_GATEWAY_CALLBACK_PATH,
  SITE_LIVE_TTL_SECONDS,
  SiteAbuseReportRequest,
  SiteAuthExchangeRequest,
  type SiteAuthExchangeResponse,
  type SiteLiveAdmission,
  SitePlatformTimingReport,
  SiteViewAs,
  injectSiteAssetBase,
  parseSiteAssetAddress,
  siteAssetGatewayBase,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  SITE_RUNTIME_SITE_PRINCIPAL,
  SiteDataError,
  consumeSiteAuthCode,
  createSiteAbuseReport,
  createSiteViewerSession,
  getPublishedSiteVersion,
  getServableSiteVersion,
  isSiteWorkspaceMember,
  readSitePlatformUsage,
  recordSitePlatformRequests,
  revokeSiteViewerSession,
  setSiteViewerSessionViewAs,
} from "@opengeni/db";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { handleAppServerHostCall } from "../../app-server/host-calls";
import { USER_CONTENT_SECURITY_HEADERS } from "../../http/user-content";
import { siteAssetFile, siteAssetResponse } from "../../site-assets";
import { watchSiteData } from "../../site-data/operations";
import { recordSiteTimingReport } from "../../site-live/metrics";
import { siteLiveConfigured } from "../../site-live/service";
import { afterSitePlatformUsage } from "../../site-publishing/platform-usage";
import {
  type SiteRuntimeHost,
  enforceSiteRuntimeRate,
  findSiteRuntimeHost,
  meterSiteRuntime,
  requireServedSiteRuntimeHost,
  resolveSiteRuntimeViewer,
  siteClientAddressPrincipal,
} from "../../site-publishing/runtime";
import {
  healSiteEdgeIfStale,
  notifySiteAbuse,
  siteHostMapRecord,
  sitePublishingError,
} from "../../site-publishing/service";
import {
  type SiteRuntimeViewer,
  effectiveSiteAccess,
  publicSiteViewer,
  signedInSiteViewerKind,
} from "../../site-publishing/viewer";
import { runAppServerRoute } from "../app-server";
import { type RuntimeRequest, parseJson, publishedViewer, invalidSiteRequest } from "./requests";
import type { SiteViewerAccess } from "./viewer-access";
import { hexDigest } from "../../digests";

/**
 * `/v1/site-runtime/*`: the API a Site gateway calls for one published Site
 * host. Nothing else may call it: every request must carry a fresh gateway
 * signature over its method, host, path, body and viewer headers, and must
 * not carry Opengeni credentials. The signature is checked before anything
 * else; then the host names exactly one Site, the viewer is resolved for it,
 * and only the operations in `SITE_OPERATIONS` (plus the gateway's own host,
 * version, sign-in and report calls) are served.
 */

/** Sign-in exchanges one client address may attempt per minute (per Site). */
const EXCHANGES_PER_MINUTE = 30;

/** Abuse reports one Site accepts per minute from everyone together. */
const SITE_REPORTS_PER_MINUTE = 60;

/** A version a publish or rollback replaced is still served this long (open pages keep loading). */
export const SITE_VERSION_GRACE_SECONDS = 600;

/** The document policy for a published version: scripts in an opaque origin, framed only by its own shell. */
export const SITE_VERSION_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals; frame-ancestors 'self'";

const VersionId = z.string().uuid();

/** Hosts of one gateway platform report recorded at a time. */
const SITE_PLATFORM_REPORT_CONCURRENCY = 8;

/** POST /v1/site-runtime/platform/requests (gateway only, signed on the Sites apex). */
const SitePlatformRequestReport = z.object({
  v: z.literal(1),
  reportId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  hosts: z
    .array(
      z.object({
        host: z.string().min(1).max(253),
        requests: z.number().int().positive().max(1_000_000_000),
      }),
    )
    .min(1)
    .max(500),
});

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** State and helpers that several of the route groups below share. */
export function createSiteHostHandlers(deps: ApiRouteDeps, access: SiteViewerAccess) {
  const { viewing } = access;
  /**
   * A call back to Opengeni from an app's server code (docs/app-server-code.md),
   * forwarded by the gateway's `AppServerHost` entrypoint and signed on the
   * Sites domain apex with the isolate's own app and version in the path. The
   * run's token must name the same app and version.
   */
  const appServerHost = async (
    request: RuntimeRequest,
    siteId: string,
    versionId: string,
  ): Promise<Response> => {
    const apex = request.domain.toLowerCase();
    if (request.fields.host.toLowerCase().replace(/\.$/u, "") !== apex)
      throw invalidSiteRequest("App server calls are signed for the Sites domain");
    const token = request.context.req.header(APP_SERVER_RUN_TOKEN_HEADER) ?? "";
    return request.context.json(
      await runAppServerRoute(() =>
        handleAppServerHostCall(deps, {
          siteId,
          versionId,
          token,
          body: parseJson(request.body, z.unknown()),
        }),
      ),
    );
  };

  /**
   * The host map record for the signed host (the gateway's fallback on a KV
   * miss). The signed host header names it; an optional `host` query must agree.
   */
  const hostLookup = async (request: RuntimeRequest): Promise<Response> => {
    const asked = request.url.searchParams.get("host");
    const normalize = (host: string) => host.trim().toLowerCase().replace(/\.$/u, "");
    if (asked !== null && normalize(asked) !== normalize(request.fields.host))
      throw invalidSiteRequest("host must be the signed app host");
    const found = await findSiteRuntimeHost(deps, request.domain, request.fields.host);
    if (!found)
      throw sitePublishingError(404, "not_found", "site_not_found", "This app does not exist");
    // A lookup reaches the API only on an edge miss: repair a lost edge sync.
    healSiteEdgeIfStale(deps, found.publication);
    return request.context.json(
      siteHostMapRecord(deps.settings, request.domain, found.publication, found.site),
    );
  };

  /**
   * Immutable HTML of the Site's current version, or of a version a publish
   * or rollback replaced within the last ten minutes (pages already open).
   * Never another Site's version, nor an older one of this Site.
   */
  const versionHtml = async (request: RuntimeRequest, versionId: string): Promise<Response> => {
    const { host } = await viewing(request);
    if (!deps.objectStorage)
      throw sitePublishingError(
        503,
        "upstream_unavailable",
        "site_storage_unavailable",
        "Storage is not configured",
      );
    const parsed = VersionId.safeParse(versionId);
    const version = parsed.success
      ? await getServableSiteVersion(deps.db, host.scope, {
          siteId: host.site.id,
          versionId: parsed.data,
          currentVersionId: host.versionId,
          graceSeconds: SITE_VERSION_GRACE_SECONDS,
        })
      : null;
    const object = version ? await deps.objectStorage.getObjectBytes(version.contentKey) : null;
    if (!version || !object)
      throw sitePublishingError(404, "not_found", "site_version_not_found", "Version not found");
    // A multi-file build loads its files from this host (`/_og/a/...`); a
    // single-file app is served byte for byte.
    const body = version.assetManifest
      ? new TextEncoder().encode(
          injectSiteAssetBase(
            new TextDecoder().decode(object.bytes),
            siteAssetGatewayBase(version.id, version.assetManifest.token),
          ),
        )
      : (object.bytes as Uint8Array<ArrayBuffer>);
    return new Response(body, {
      headers: {
        ...USER_CONTENT_SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": SITE_VERSION_CONTENT_SECURITY_POLICY,
        // A version's bytes never change; the gateway caches them after its own access check.
        "Cache-Control": "private, max-age=31536000, immutable",
        "Referrer-Policy": "no-referrer",
        ...(version.contentSha256 ? { ETag: `"${version.contentSha256}"` } : {}),
      },
    });
  };

  /**
   * One asset file of a multi-file version of this Site. Frames are
   * opaque-origin and send no cookies, so there is no viewer: the version's
   * unguessable token (only its access-checked HTML names it) is the
   * capability. Only this Site's own versions are served, any of them, so a
   * page open since an earlier version keeps loading its chunks; the
   * gateway's host check already refuses unpublished and taken-down Sites.
   */
  const versionAsset = async (
    request: RuntimeRequest,
    address: string,
    method: string,
  ): Promise<Response> => {
    const host = await requireServedSiteRuntimeHost(deps, request.domain, request.fields.host);
    if (!deps.objectStorage)
      throw sitePublishingError(
        503,
        "upstream_unavailable",
        "site_storage_unavailable",
        "Storage is not configured",
      );
    const parsed = parseSiteAssetAddress(address);
    const version = parsed
      ? await getPublishedSiteVersion(deps.db, host.scope, host.site.id, parsed.versionId)
      : null;
    const file = parsed
      ? siteAssetFile(version?.assetManifest ?? null, parsed.token, parsed.path)
      : null;
    if (!file)
      throw sitePublishingError(404, "not_found", "site_asset_not_found", "File not found");
    return await siteAssetResponse(deps.objectStorage, host.scope.workspaceId, file, {
      method,
      ifNoneMatch: request.context.req.header("if-none-match") ?? null,
    });
  };

  /**
   * Admit a live connection (the gateway's `/_og/live`): the viewer is
   * checked like any other request, the Site is marked watched so its
   * writes send hints, and the answer names the collections this viewer
   * may hear about. A viewer without Site Data (an archived Site, or no
   * collections) still hears about new versions.
   */
  const liveAdmit = async (request: RuntimeRequest): Promise<Response> => {
    // Off here: the page keeps its own checks and never hears a hint.
    if (!siteLiveConfigured(deps.settings))
      throw sitePublishingError(404, "not_found", "site_live_disabled", "Live updates are off");
    const { host, viewer } = await viewing(request);
    let seq = 0;
    let collections: string[] = [];
    let ttlSeconds = SITE_LIVE_TTL_SECONDS;
    try {
      const watched = await watchSiteData(deps, publishedViewer(host, viewer), host.site.id, {
        frameSiteId: host.site.id,
      });
      seq = watched.seq;
      collections = watched.collections;
      ttlSeconds = watched.ttlSeconds;
    } catch (error) {
      // Without Site Data access the page still hears about new versions.
      if (!(error instanceof SiteDataError)) throw error;
    }
    const admission: SiteLiveAdmission = { siteId: host.site.id, seq, collections, ttlSeconds };
    return request.context.json(admission);
  };

  return { appServerHost, hostLookup, versionHtml, versionAsset, liveAdmit };
}

/** State and helpers that several of the route groups below share. */
export function createSiteSignInHandlers(deps: ApiRouteDeps) {
  /** Viewer sign-in, step two: the gateway trades the one-time code for a site-session. */
  const exchange = async (request: RuntimeRequest): Promise<Response> => {
    const host = await requireServedSiteRuntimeHost(deps, request.domain, request.fields.host);
    const input = parseJson(request.body, SiteAuthExchangeRequest);
    await enforceSiteRuntimeRate(
      deps,
      host,
      siteClientAddressPrincipal(request.fields),
      "sign_in",
      EXCHANGES_PER_MINUTE,
    );
    const refused = () =>
      sitePublishingError(
        400,
        "validation_failed",
        "site_auth_code_invalid",
        "This sign-in link is no longer valid",
      );
    const code = await consumeSiteAuthCode(deps.db, host.scope, {
      siteId: host.site.id,
      codeHash: hexDigest(input.code),
      hostname: host.hostname,
    });
    if (!code) throw refused();
    const callback = `https://${host.hostname}${SITE_GATEWAY_CALLBACK_PATH}`;
    const challenge = createHash("sha256").update(input.codeVerifier, "utf8").digest("base64url");
    if (
      input.redirectUri !== callback ||
      !sameText(code.redirectUri, input.redirectUri) ||
      !sameText(code.codeChallenge, challenge)
    )
      throw refused();
    // Access is decided again now: membership or an invitation may have changed.
    const kind = signedInSiteViewerKind({
      access: effectiveSiteAccess(host.publication.access, deps.settings),
      member: await isSiteWorkspaceMember(deps.db, host.scope, code.subjectId),
      email: code.email,
      invitedEmails: host.publication.invitedEmails,
    });
    if (!kind)
      throw sitePublishingError(
        403,
        "forbidden",
        "site_access_denied",
        "You do not have access to this app",
      );
    const sessionToken = randomBytes(32).toString("base64url");
    const session = await createSiteViewerSession(deps.db, host.scope, {
      siteId: host.site.id,
      tokenHash: hexDigest(sessionToken),
      subjectId: code.subjectId,
      kind,
      email: code.email,
      displayName: code.displayName,
      absoluteSeconds: deps.settings.sitesViewerSessionAbsoluteSeconds,
    });
    const viewer: SiteRuntimeViewer = {
      kind,
      principal: `user:${code.subjectId}`,
      subjectId: code.subjectId,
      name: code.displayName,
      email: code.email,
      sessionId: session.id,
    };
    await meterSiteRuntime(deps, host, { type: "sign_in", viewer });
    const response: SiteAuthExchangeResponse = {
      sessionToken,
      expiresAt: session.expiresAt.toISOString(),
      viewer: publicSiteViewer(viewer),
    };
    return request.context.json(response);
  };

  const logout = async (request: RuntimeRequest): Promise<Response> => {
    const host = await findSiteRuntimeHost(deps, request.domain, request.fields.host);
    // Signing out always succeeds for the gateway, even for a Site that is gone.
    if (!host) return request.context.json({ revoked: false });
    const revoked = request.fields.session
      ? await revokeSiteViewerSession(deps.db, host.scope, {
          siteId: host.site.id,
          tokenHash: hexDigest(request.fields.session),
        })
      : false;
    return request.context.json({ revoked });
  };

  /**
   * "View as visitor": a workspace member starts (`invited`, `public`) or
   * ends (null) previewing this Site as that role on their own site-session.
   * Refused for anyone else; the preview only ever shows less (see
   * resolveSiteRuntimeViewer).
   */
  const viewAs = async (request: RuntimeRequest): Promise<Response> => {
    const host = await requireServedSiteRuntimeHost(deps, request.domain, request.fields.host);
    const input = parseJson(request.body, z.object({ viewAs: SiteViewAs.nullable() }));
    const viewer = await resolveSiteRuntimeViewer(deps, host, request.fields, {
      ignoreViewAs: true,
    });
    if (viewer.kind !== "member" || !viewer.sessionId)
      throw sitePublishingError(
        403,
        "forbidden",
        "site_view_as_members_only",
        "Only workspace members can preview an app as a visitor",
      );
    await setSiteViewerSessionViewAs(deps.db, host.scope, {
      siteId: host.site.id,
      sessionId: viewer.sessionId,
      viewAs: input.viewAs,
    });
    return request.context.json({ viewAs: input.viewAs });
  };

  return { exchange, logout, viewAs };
}

/** State and helpers that several of the route groups below share. */
export function createSiteReportHandlers(deps: ApiRouteDeps) {
  /**
   * Batched gateway request counts (platform usage): the gateway counts
   * every request it serves for a Site host, cache hits included, and
   * reports them in signed batches on the Sites domain apex. Each host's
   * count is recorded once per report id, so a retried report never counts
   * twice. Hosts that no longer resolve are skipped. Hosts are recorded a few
   * at a time, and each workspace's charges are settled once per report.
   */
  const platformRequests = async (request: RuntimeRequest): Promise<Response> => {
    const apex = request.domain.toLowerCase();
    if (request.fields.host.toLowerCase().replace(/\.$/u, "") !== apex)
      throw invalidSiteRequest("Platform reports are signed for the Sites domain");
    const input = parseJson(request.body, SitePlatformRequestReport);
    const perHost = new Map<string, number>();
    for (const entry of input.hosts) {
      const name = entry.host.toLowerCase();
      perHost.set(name, (perHost.get(name) ?? 0) + entry.requests);
    }
    const entries = [...perHost];
    const workspaces = new Map<string, SiteRuntimeHost["scope"]>();
    let counted = 0;
    const recordOne = async ([name, requests]: [string, number]) => {
      const host = await findSiteRuntimeHost(deps, request.domain, name);
      if (!host) return;
      const recorded = await recordSitePlatformRequests(deps.db, host.scope, {
        siteId: host.site.id,
        requests,
        idempotencyKey: `site_platform.requests:${input.reportId}:${name}`,
      });
      if (!recorded) return;
      counted += requests;
      workspaces.set(host.scope.workspaceId, host.scope);
    };
    for (let next = 0; next < entries.length; next += SITE_PLATFORM_REPORT_CONCURRENCY)
      await Promise.all(
        entries.slice(next, next + SITE_PLATFORM_REPORT_CONCURRENCY).map(recordOne),
      );
    for (const scope of workspaces.values()) {
      const usage = await readSitePlatformUsage(deps.db, scope);
      if (usage) await afterSitePlatformUsage(deps, scope, usage);
    }
    return request.context.json({ counted });
  };

  /**
   * Batched speed measurements from the gateway (its own handling time and
   * the beacons Site pages sent it), signed on the Sites domain apex like
   * request counts. Samples become Prometheus histograms with closed labels.
   */
  const platformTimings = async (request: RuntimeRequest): Promise<Response> => {
    const apex = request.domain.toLowerCase();
    if (request.fields.host.toLowerCase().replace(/\.$/u, "") !== apex)
      throw invalidSiteRequest("Platform reports are signed for the Sites domain");
    const input = parseJson(request.body, SitePlatformTimingReport);
    const recorded = deps.observability
      ? recordSiteTimingReport(
          (metric) => deps.observability!.observeHistogram(metric),
          input,
          (metric) => deps.observability!.incrementCounter(metric),
        )
      : 0;
    return request.context.json({ recorded });
  };

  /**
   * Abuse reports: anyone who reaches a served Site host, rate limited per
   * reporter, per client address and per Site. A reporter and a client
   * address each get the same small share (5 a minute by default) of the
   * Site's 60, so no one reporter fills the Site's cap. Each report also
   * reaches the platform (a structured log line, and an email when an abuse
   * address is set).
   */
  const report = async (request: RuntimeRequest): Promise<Response> => {
    const host = await requireServedSiteRuntimeHost(deps, request.domain, request.fields.host);
    const input = parseJson(request.body, SiteAbuseReportRequest);
    const address = siteClientAddressPrincipal(request.fields);
    const reporter = request.fields.session
      ? `session:${hexDigest(request.fields.session).slice(0, 32)}`
      : request.fields.visitor
        ? `guest:${request.fields.visitor.slice(0, 128)}`
        : address;
    const perVisitor = deps.settings.sitesReportsPerMinutePerVisitor;
    await enforceSiteRuntimeRate(deps, host, reporter, "reports", perVisitor);
    if (reporter !== address)
      await enforceSiteRuntimeRate(deps, host, address, "reports", perVisitor);
    await enforceSiteRuntimeRate(
      deps,
      host,
      SITE_RUNTIME_SITE_PRINCIPAL,
      "reports",
      SITE_REPORTS_PER_MINUTE,
    );
    const created = await createSiteAbuseReport(deps.db, host.scope, {
      siteId: host.site.id,
      hostname: host.hostname,
      category: input.category,
      message: input.message,
      contactEmail: input.contactEmail,
      reporterPrincipal: reporter,
    });
    await meterSiteRuntime(deps, host, { type: "report" });
    notifySiteAbuse(deps, {
      scope: host.scope,
      siteId: host.site.id,
      hostname: host.hostname,
      kind: "report",
      detail: `${input.category}: ${input.message}`,
    });
    return request.context.json({ id: created.id, received: true }, 201);
  };

  return { platformRequests, platformTimings, report };
}

export type SiteReportHandlers = ReturnType<typeof createSiteReportHandlers>;
