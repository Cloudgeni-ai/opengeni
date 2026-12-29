import type {
  AccessGrant,
  AppServerManifest,
  AppServerRun,
  AppServerStatus,
} from "@opengeni/contracts";
import {
  getAppServerDeployment,
  getAppServerManifest,
  getAppServerRun,
  listAppServerRuns,
  summarizeAppServerRuns,
} from "@opengeni/db";
import {
  type SiteToolDataSource,
  liveMemberGrant,
  memberMayUseSource,
  memberToolInventory,
} from "../site-tool-data";
import { serverAuthority } from "./authority";
import { type AppServerDeps, AppServerError, managerScope } from "./context";
import { appServerAvailable } from "./publish";
import { appServerBoundConnector, appServerDeclaredTools } from "./tool-routes";

function startOfUtcDay(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The one status line's data: whether the current version has code, and today's errors. */
export async function appServerStatus(
  deps: AppServerDeps,
  grant: AccessGrant,
  siteId: string,
): Promise<AppServerStatus> {
  const { access, scope } = await managerScope(deps, grant, siteId);
  const deployment = await getAppServerDeployment(deps.db, grant.workspaceId, access.site.id);
  if (!deployment?.manifest)
    return {
      hasCode: false,
      available: appServerAvailable(deps.settings),
      errorsToday: 0,
      runsToday: 0,
      lastError: null,
      lastRunFailed: false,
      paused: null,
      egress: [],
      secrets: [],
      tools: [],
    };
  const summary = await summarizeAppServerRuns(deps.db, scope, access.site.id, startOfUtcDay());
  const mayRead = runOutputReader(deps, grant, access.site.id, access.subjectId);
  let paused: string | null = null;
  try {
    await serverAuthority(deps, deployment, { record: false });
  } catch (error) {
    if (!(error instanceof AppServerError) || error.code !== "forbidden") throw error;
    paused = error.message;
  }
  return {
    hasCode: true,
    available: appServerAvailable(deps.settings),
    errorsToday: summary.errors,
    runsToday: summary.runs,
    lastError:
      summary.lastError && (await mayRead(deployment.versionId, deployment.manifest))
        ? summary.lastError
        : summary.lastError
          ? { ...summary.lastError, message: RUN_OUTPUT_WITHHELD }
          : null,
    lastRunFailed: summary.lastRunFailed,
    paused,
    egress: deployment.manifest.egress,
    secrets: deployment.manifest.secrets,
    tools: deployment.manifest.tools ?? [],
  };
}

export async function appServerRuns(
  deps: AppServerDeps,
  grant: AccessGrant,
  siteId: string,
  options: { limit?: number; status?: "running" | "ok" | "error"; before?: string },
): Promise<{ runs: AppServerRun[] }> {
  const { access, scope } = await managerScope(deps, grant, siteId);
  const runs = await listAppServerRuns(deps.db, scope, access.site.id, {
    limit: options.limit ?? 20,
    ...(options.status ? { status: options.status } : {}),
    ...(options.before ? { before: options.before } : {}),
  });
  const mayRead = runOutputReader(deps, grant, access.site.id, access.subjectId);
  return { runs: await Promise.all(runs.map((run) => withheldUnlessPermitted(run, mayRead))) };
}

/** One run of the app, for its managers. */
export async function appServerRun(
  deps: AppServerDeps,
  grant: AccessGrant,
  siteId: string,
  runId: string,
): Promise<AppServerRun | null> {
  const { access, scope } = await managerScope(deps, grant, siteId);
  const run = await getAppServerRun(deps.db, scope, access.site.id, runId);
  return run
    ? await withheldUnlessPermitted(
        run,
        runOutputReader(deps, grant, access.site.id, access.subjectId),
      )
    : null;
}

const RUN_OUTPUT_WITHHELD =
  "Hidden: this version's code uses tools or secrets you can't use, so its logs and errors may hold their data.";

/**
 * Whether a manager may read a version's run output (logs, errors, request
 * path). Code with tools or secrets may log their data, so its output is held
 * to the stored tool data rule: a live member who may use each declared tool's
 * connector, and `secrets:use` when it uses vault secrets.
 */
function runOutputReader(
  deps: AppServerDeps,
  grant: AccessGrant,
  siteId: string,
  /** The reader as `managerScope` resolved them (an agent's turn person). */
  person: string | null,
) {
  const verdicts = new Map<string, Promise<boolean>>();
  return (versionId: string, known?: AppServerManifest | null): Promise<boolean> => {
    let verdict = verdicts.get(versionId);
    if (!verdict) {
      verdict = (async () => {
        const manifest =
          known !== undefined
            ? known
            : await getAppServerManifest(deps.db, grant.workspaceId, siteId, versionId);
        const tools = manifest ? appServerDeclaredTools(manifest) : [];
        const secrets = manifest ? manifest.secrets.length > 0 : false;
        if (tools.length === 0 && !secrets) return true;
        if (!person) return false;
        const member = await liveMemberGrant(
          deps,
          { accountId: grant.accountId, workspaceId: grant.workspaceId },
          person,
        );
        if (!member) return false;
        const inventory = await memberToolInventory(deps, member).catch(() => null);
        if (!inventory && tools.length > 0) return false;
        const sources: SiteToolDataSource[] = tools.map((tool) => {
          // Another workspace's route counts as the connector it runs on here.
          const serverId =
            appServerBoundConnector(manifest!.accountRoutes, tool.serverId) ?? tool.serverId;
          return { target: "", connector: serverId, route: serverId, shared: false };
        });
        if (secrets)
          sources.push({ target: "", connector: "vault", route: "vault", shared: false });
        return sources.every((source) => memberMayUseSource(member, inventory!, source));
      })();
      verdicts.set(versionId, verdict);
    }
    return verdict;
  };
}

async function withheldUnlessPermitted(
  run: AppServerRun,
  mayRead: (versionId: string) => Promise<boolean>,
): Promise<AppServerRun> {
  if (await mayRead(run.versionId)) return run;
  return {
    ...run,
    target: run.target.split(" ")[0] ?? "",
    logs: "",
    error: run.error ? RUN_OUTPUT_WITHHELD : null,
  };
}
