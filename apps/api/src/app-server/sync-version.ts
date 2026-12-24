import { getAppServerDeployment } from "@opengeni/db";
import type { SiteToolDataSource } from "../site-tool-data";
import { appServerReachesSharedAccounts, serverAuthority } from "./authority";
import { type AppServerDeps, AppServerError } from "./context";
import { toolDataSourcesOf } from "./run";

/**
 * What a data sync must mark before it stores an answer of the app's server
 * code, as the code's own writes are marked: from the version that ran,
 * nothing for code that reaches no shared accounts. Refused once that version
 * is no longer current or isn't granted to the app.
 */
export async function appServerSyncDataSources(
  deps: AppServerDeps,
  scope: { accountId: string; workspaceId: string },
  siteId: string,
  versionId: string,
): Promise<SiteToolDataSource[]> {
  const deployment = await getAppServerDeployment(deps.db, scope.workspaceId, siteId, versionId);
  if (!deployment) throw appServerSyncVersionReplaced();
  if (!deployment.manifest || !appServerReachesSharedAccounts(deployment.manifest)) return [];
  const authority = await serverAuthority(deps, deployment);
  return await toolDataSourcesOf(deps, deployment.manifest, authority, {});
}

/** A sync stores nothing from a run of another version than the one it checked. */
export function appServerSyncVersionReplaced(): AppServerError {
  return new AppServerError(
    "conflict",
    "The app's server code changed during this run, so nothing was stored. The next run uses the new code.",
    { reason: "version_replaced" },
  );
}
