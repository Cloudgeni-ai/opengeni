import type { AccessGrant, AppServerManifest, AppServerViewer } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type AppServerDeployment,
  type AppServerGrant,
  type SiteDataCaller,
  SiteDataError,
  getAppServerGrant,
  getAppServerSite,
  getVerifiedSubjectEmail,
  recordAppServerGrant,
  workspaceMemberDisplayName,
} from "@opengeni/db";
import {
  type SiteDataAccess,
  meterSiteData,
  resolveSiteDataAccess,
  siteDataLimits,
  siteDataStore,
  validateSiteDataRecord,
} from "../site-data/service";
import { liveMemberGrant } from "../site-tool-data";
import { type SiteToolAccountInventory, readSiteToolAccountInventory } from "../site-tool-routing";
import {
  APP_SERVER_CHAIN_DEPTH,
  type AppServerDeps,
  AppServerError,
  type ServerAuthority,
  forbidden,
  mayUseWorkspaceSecrets,
  sendsToolDataOut,
} from "./context";
import { appServerDigest } from "./modules";
import { appServerDeclaredTools } from "./tool-routes";

// --- authority -------------------------------------------------------------------

const DEPLOYER_CANNOT_MANAGE =
  "This version's server code isn't granted to the app yet, and the person who made it current can no longer manage the app, so it is paused. Someone who manages the app should publish it again.";

const DEPLOYER_CANNOT_SEND_TOOL_DATA_OUT =
  "This version's server code calls tools and lists outside hosts, and it isn't granted to the app yet: the person who made it current isn't a workspace admin, so it is paused. A workspace admin should publish it again.";

const DEPLOYER_CANNOT_USE_SECRETS =
  "This version's server code uses vault secrets, and it isn't granted to the app yet: the person who made it current isn't a workspace admin who may use them, so it is paused. A workspace admin should publish it again.";

/** The deployer's own live workspace grant; null once they are gone. */
async function deployerGrant(
  deps: AppServerDeps,
  deployment: AppServerDeployment,
): Promise<AccessGrant | null> {
  if (deps.appServerDeployerGrant) return await deps.appServerDeployerGrant(deployment);
  return await liveMemberGrant(
    deps,
    { accountId: deployment.accountId, workspaceId: deployment.workspaceId },
    deployment.deployerSubjectId,
  );
}

/**
 * Code that calls tools or uses vault secrets reaches the workspace's shared
 * accounts, so it runs only for a signed-in member of the app's workspace,
 * and each call only for a member who may use that tool or secret themselves
 * (docs/app-server-code.md, "Who may run it"). Whatever the app's sharing
 * setting, guests, invited people and other outsiders are refused. What it
 * stores goes only into members-only collections ("Data from shared accounts").
 */
export function appServerReachesSharedAccounts(manifest: AppServerManifest): boolean {
  return (manifest.tools?.length ?? 0) > 0 || manifest.secrets.length > 0;
}

/**
 * The app's own principal as a workspace service: the tool gateway gives a
 * service only the workspace's shared accounts, never anyone's own.
 */
export function appServerPrincipalGrant(
  scope: { accountId: string; workspaceId: string },
  siteId: string,
): AccessGrant {
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    subjectId: `server:${siteId}`,
    principalKind: "service",
    permissions: [],
  };
}

/**
 * The grant of a version's code to the app's principal. Code granted on this
 * app before (the same digest) runs on that grant, also after a rollback to
 * it by anyone. Other code is granted by the person who made it current,
 * while they are still a live member who manages the app and, for code with
 * vault secrets or with tools and outside hosts, a workspace admin who may
 * use secrets: the same checks a publish makes, so a rollback or a duplicate
 * grants nothing its actor couldn't publish. `record: false` (the status
 * line) only checks.
 */
async function appServerGrantFor(
  deps: AppServerDeps,
  deployment: AppServerDeployment,
  manifest: AppServerManifest,
  options: { record: boolean },
): Promise<AppServerGrant | Pick<AppServerGrant, "toolConnectors">> {
  const scope = { accountId: deployment.accountId, workspaceId: deployment.workspaceId };
  const digest = appServerDigest(manifest);
  const granted = await getAppServerGrant(deps.db, scope, deployment.siteId, digest);
  if (granted) return granted;
  const person = await deployerGrant(deps, deployment);
  if (!person) throw forbidden(DEPLOYER_CANNOT_MANAGE, { reason: "deployer_cannot_manage" });
  let deployer: SiteDataAccess;
  try {
    deployer = await resolveSiteDataAccess(deps, person, deployment.siteId);
  } catch (error) {
    if (
      error instanceof SiteDataError &&
      (error.code === "forbidden" || error.code === "not_found")
    )
      throw forbidden(DEPLOYER_CANNOT_MANAGE, { reason: "deployer_cannot_manage" });
    throw error;
  }
  if (deployer.caller.role !== "manager")
    throw forbidden(DEPLOYER_CANNOT_MANAGE, { reason: "deployer_cannot_manage" });
  if (manifest.secrets.length > 0 && !mayUseWorkspaceSecrets(person))
    throw forbidden(DEPLOYER_CANNOT_USE_SECRETS, { reason: "deployer_cannot_use_secrets" });
  if (sendsToolDataOut(manifest) && !mayUseWorkspaceSecrets(person))
    throw forbidden(DEPLOYER_CANNOT_SEND_TOOL_DATA_OUT, {
      reason: "deployer_cannot_send_tool_data_out",
    });
  if (!options.record) return { toolConnectors: {} };
  // A declared tool may name the granting person's own account route (as
  // their chats list it): keep the connector it belongs to, so runs use the
  // workspace's shared account of that connector.
  const toolConnectors: Record<string, string> = {};
  const declared = appServerDeclaredTools(manifest);
  if (declared.length > 0) {
    let inventory: SiteToolAccountInventory;
    try {
      inventory = await (deps.appServerToolInventory ?? readSiteToolAccountInventory)(deps, person);
    } catch {
      throw new AppServerError(
        "unavailable",
        "The workspace's connections can't be read right now. Try again shortly.",
      );
    }
    for (const tool of declared) {
      const account = inventory.accounts.find((item) => item.serverId === tool.serverId);
      if (account && account.canonicalServerId !== tool.serverId)
        toolConnectors[tool.serverId] = account.canonicalServerId;
    }
  }
  return await recordAppServerGrant(deps.db, scope, {
    siteId: deployment.siteId,
    digest,
    toolConnectors,
    grantedBySubjectId: deployment.deployerSubjectId,
  });
}

/**
 * The authority a run's calls use: the app's own principal `server:<appId>`
 * (a manager-level writer of shared data), once the version's code is
 * granted to it. Shared-account code writes only into members-only
 * collections, which the store checks in each write's own transaction.
 */
export async function serverAuthority(
  deps: AppServerDeps,
  deployment: AppServerDeployment,
  options: { record: boolean } = { record: true },
): Promise<ServerAuthority> {
  const manifest = deployment.manifest;
  if (!manifest)
    throw new AppServerError("not_found", "This app has no server code", {
      reason: "no_server_code",
    });
  const scope = { accountId: deployment.accountId, workspaceId: deployment.workspaceId };
  const site = await getAppServerSite(deps.db, scope, deployment.siteId);
  if (!site) throw new AppServerError("not_found", "This app no longer exists");
  if (site.status !== "active") throw forbidden("This app is archived");
  const granted = await appServerGrantFor(deps, deployment, manifest, options);
  const principal = `server:${deployment.siteId}`;
  const caller: SiteDataCaller = {
    ...scope,
    siteId: deployment.siteId,
    role: "manager",
    principal,
    actor: principal,
    framed: false,
    chainDepth: APP_SERVER_CHAIN_DEPTH,
    ...(appServerReachesSharedAccounts(manifest) ? { sharedAccount: true } : {}),
  };
  const limits = siteDataLimits(deps.settings);
  return {
    grant: appServerPrincipalGrant(scope, deployment.siteId),
    toolConnectors: granted.toolConnectors,
    access: {
      site,
      caller,
      subjectId: null,
      store: siteDataStore(deps.db, deps.settings),
      limits,
      writeOptions: {
        limits,
        validate: validateSiteDataRecord,
        afterWrite: (tx, summary) => meterSiteData(tx, scope, caller, null, "write", summary),
      },
    },
  };
}

/** The viewer the code sees for a workspace grant (a member in the console, or their agent). */
export async function appServerViewerForGrant(
  deps: Pick<ApiRouteDeps, "db">,
  grant: AccessGrant,
  subjectId: string = grant.subjectId,
): Promise<AppServerViewer> {
  const [email, name] = await Promise.all([
    getVerifiedSubjectEmail(deps.db, subjectId).catch(() => null),
    workspaceMemberDisplayName(deps.db, {
      workspaceId: grant.workspaceId,
      subjectId,
    }).catch(() => null),
  ]);
  return { id: `user:${subjectId}`, email, name, kind: "member" };
}
