import {
  SiteDataFileScope,
  SiteDataGetRequest,
  SiteDataQueryRequest,
  SiteDataWriteRequest,
  type SiteLimitProfileKind,
  SiteSqlRunRequest,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { SiteDataError } from "@opengeni/db";
import { appSyncStatusForSite } from "../../app-sync/manage";
import {
  deleteSiteDataFile,
  getSiteDataFileUrl,
  getSiteDataRecord,
  listSiteDataFiles,
  querySiteData,
  uploadSiteDataFile,
  writeSiteData,
} from "../../site-data/operations";
import {
  type SiteRuntimeHost,
  enforceSiteRuntimeViewerRate,
  siteNotAvailableForViewer,
} from "../../site-publishing/runtime";
import type { SiteRuntimeViewer } from "../../site-publishing/viewer";
import { SiteSqlError } from "../../site-sql/access";
import { runSiteSqlQuery } from "../../site-sql/run";
import { runSiteSqlRoute } from "../site-sql";
import {
  type RuntimeRequest,
  parseJson,
  publishedViewer,
  runSiteData,
  unsupported,
  invalidSiteRequest,
} from "./requests";

/** Site SQL for a viewer: refusals for this viewer answer `not_available_for_viewer`. */
async function runSiteSqlForViewer<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SiteSqlError && error.code === "forbidden")
      throw siteNotAvailableForViewer("site_sql", error.message, error.details);
    throw error;
  }
}

/** State and helpers that several of the route groups below share. */
export function createSiteStorageOperations(deps: ApiRouteDeps) {
  /**
   * Site SQL: run one named query of this Site as the viewer. The query's
   * audience decides who may run it (guests only `everyone`), and `:viewer`
   * is bound from this viewer; the Site never sends SQL. Guests' write
   * queries also count against the guest write limit per visitor and per
   * client address, like Site Data.
   */
  const siteSql = async (
    request: RuntimeRequest,
    host: SiteRuntimeHost & { versionId: string },
    viewer: SiteRuntimeViewer,
    guestWritesPerMinute: number | null,
    profileKind: SiteLimitProfileKind,
  ): Promise<Response> => {
    const name = /^\/published-artifacts\/current\/sql\/queries\/([^/]+)$/u.exec(
      request.suffix,
    )?.[1];
    if (request.method !== "POST" || !name) throw unsupported();
    const input = parseJson(request.body, SiteSqlRunRequest);
    const siteId = host.site.id;
    return request.context.json(
      await runSiteSqlRoute(() =>
        runSiteSqlForViewer(() =>
          runSiteSqlQuery(
            deps,
            publishedViewer(host, viewer),
            siteId,
            name,
            input.params ?? {},
            { frameSiteId: siteId },
            {
              profileKind,
              beforeWrite: async () => {
                if (viewer.kind === "guest")
                  await enforceSiteRuntimeViewerRate(
                    deps,
                    host,
                    viewer,
                    request.fields,
                    "guest_writes",
                    guestWritesPerMinute,
                  );
              },
            },
          ),
        ),
      ),
    );
  };

  /** Site Data and files of this Site, as the viewer (`user:<subject>` or `guest:<visitor>`). */
  const siteData = async (
    request: RuntimeRequest,
    host: SiteRuntimeHost & { versionId: string },
    viewer: SiteRuntimeViewer,
    guestWritesPerMinute: number | null,
  ): Promise<Response> => {
    const { context, method, url } = request;
    const path = request.suffix.slice("/published-artifacts/current".length);
    const authority = publishedViewer(host, viewer);
    const siteId = host.site.id;
    const surface = { frameSiteId: siteId };
    // Guest writes count per visitor and per client address; both must pass.
    const guestWrite = async () => {
      if (viewer.kind === "guest")
        await enforceSiteRuntimeViewerRate(
          deps,
          host,
          viewer,
          request.fields,
          "guest_writes",
          guestWritesPerMinute,
        );
    };
    const file = /^\/files\/([^/]+)$/u.exec(path);
    if (method === "GET" && path === "/data/syncs")
      return context.json(
        await runSiteData(() => appSyncStatusForSite(deps, authority, siteId, surface)),
      );
    if (method === "POST" && path === "/data/query")
      return context.json(
        await runSiteData(() =>
          querySiteData(
            deps,
            authority,
            siteId,
            parseJson(request.body, SiteDataQueryRequest),
            surface,
          ),
        ),
      );
    if (method === "POST" && path === "/data/get") {
      const record = await runSiteData(() =>
        getSiteDataRecord(
          deps,
          authority,
          siteId,
          parseJson(request.body, SiteDataGetRequest),
          surface,
        ),
      );
      return context.json({ record });
    }
    if (method === "POST" && path === "/data/write") {
      const input = parseJson(request.body, SiteDataWriteRequest);
      await guestWrite();
      const written = await runSiteData(() =>
        writeSiteData(deps, authority, siteId, input.operations, surface),
      );
      return context.json({ results: written.results });
    }
    if (method === "GET" && path === "/files") {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      return context.json(
        await runSiteData(() =>
          listSiteDataFiles(
            deps,
            authority,
            siteId,
            { limit: Number.isFinite(limit) ? limit : 100, cursor: url.searchParams.get("cursor") },
            surface,
          ),
        ),
      );
    }
    if (method === "POST" && path === "/files") {
      const scope = SiteDataFileScope.safeParse(url.searchParams.get("scope") ?? "shared");
      if (!scope.success) throw invalidSiteRequest("scope must be shared or private");
      await guestWrite();
      const bytes = request.body;
      const created = await runSiteData(() =>
        uploadSiteDataFile(
          deps,
          authority,
          siteId,
          {
            name: url.searchParams.get("name"),
            contentType: context.req.header("content-type"),
            body: {
              declaredBytes: bytes.byteLength,
              read: async () => {
                if (bytes.byteLength > deps.settings.siteDataMaxFileBytes)
                  throw new SiteDataError("quota_exceeded", "This file is too large", {
                    quota: "file_bytes",
                    limit: deps.settings.siteDataMaxFileBytes,
                  });
                return bytes;
              },
            },
            scope: scope.data,
          },
          surface,
        ),
      );
      return context.json(created, 201);
    }
    if (method === "GET" && file)
      return context.json(
        await runSiteData(() => getSiteDataFileUrl(deps, authority, siteId, file[1]!, surface)),
      );
    if (method === "DELETE" && file) {
      await guestWrite();
      return context.json(
        await runSiteData(() => deleteSiteDataFile(deps, authority, siteId, file[1]!, surface)),
      );
    }
    throw unsupported();
  };

  return { siteSql, siteData };
}

export type SiteStorageOperations = ReturnType<typeof createSiteStorageOperations>;
