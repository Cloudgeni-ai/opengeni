import {
  type AccessGrant,
  AppServerFetchRequest,
  type AppSyncAction,
  type ScheduledTask,
  type ToolGatewayIdentity,
  type ToolGatewayResult,
  isAppSyncServerCodeTool,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  SiteDataError,
  appSyncActionOf,
  getScheduledTask,
  getWorkspaceGrant,
  subjectHasLiveWorkspaceAuthorityInScope,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { type SiteToolAccountInventory, readSiteToolAccountInventory } from "../site-tool-routing";

/**
 * App data sync (docs/app-sync.md). A sync is an ordinary automation
 * (scheduled task) whose action is `app_sync`: its schedule and event
 * triggers start runs like any automation, and the worker hands each run to
 * this executor instead of starting a chat. The executor calls one connected
 * tool with fixed arguments and upserts the kept fields of each returned
 * record by key into one collection of the App's data. No model runs.
 *
 * A shared sync calls the tool as its owner (the person who last saved it),
 * on the owner's connection, and writes shared records. A personal sync runs
 * once for each person who opted in, as that person, on their own account of
 * the same connector, and writes only their own records of a `per_viewer`
 * collection. Ordinary tool approvals apply: a tool that asks first cannot be
 * approved by nobody, so the run fails with a readable error; blocked tools
 * stay blocked.
 */

export type AppSyncDeps = ApiRouteDeps & {
  /** The person's connector accounts; tests replace it. */
  appSyncToolInventory?: (
    deps: ApiRouteDeps,
    grant: AccessGrant,
  ) => Promise<SiteToolAccountInventory>;
};

/** Calls one connected tool as a person. Tests replace it. */
export type AppSyncToolCaller = (input: {
  deps: AppSyncDeps;
  grant: AccessGrant;
  identity: ToolGatewayIdentity;
  arguments: Record<string, unknown>;
  /** One per run: every page is read with the account of the first. */
  account?: AppSyncRunAccount;
}) => Promise<ToolGatewayResult>;

/**
 * The account a run's first tool call used; unset before that call.
 * `usedInTool` is the one a built-in tool picked itself (Fiken, X, Reddit).
 */
export type AppSyncRunAccount = { used?: string | null; usedInTool?: string };

export const forbidden = (message: string) => new SiteDataError("forbidden", message);

export const invalid = (message: string, details?: Record<string, unknown>) =>
  new SiteDataError("validation", message, details);

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A person's own live workspace grant, as when they use Opengeni themselves; null when gone. */
export async function personGrant(
  deps: AppSyncDeps,
  scope: { accountId: string; workspaceId: string },
  subjectId: string,
): Promise<AccessGrant | null> {
  return await withWorkspaceSubjectRls(deps.db, scope.workspaceId, subjectId, async (tx) => {
    if (!(await subjectHasLiveWorkspaceAuthorityInScope(tx, { ...scope, subjectId }))) return null;
    return await getWorkspaceGrant(tx, subjectId, scope.workspaceId, {
      principalKind: "human_session",
    });
  });
}

export async function readInventory(
  deps: AppSyncDeps,
  grant: AccessGrant,
): Promise<SiteToolAccountInventory> {
  return await (deps.appSyncToolInventory ?? readSiteToolAccountInventory)(deps, grant);
}

/** What one execution of a sync knows about the run it serves. */
export type AppSyncRunContext = {
  /** The run's automation chain depth; the sync's writes carry it. */
  chainDepth: number;
  /** A credential limited to selected workspaces started or set up the sync; its writes carry it. */
  limitedCredential?: boolean;
  /** The run, so the App's change events name the run that made them. */
  runId?: string | null;
  /** How the run started (`event` runs of a personal sync may be for one person only). */
  triggerType?: string | null;
  /**
   * Keeps the run's queue lease alive; called after every tool call, between
   * people and before removals. Resolving `false` (or failing) means the run
   * lost its lease: no further tool call or write happens.
   */
  renew?: () => Promise<boolean | void>;
};

/**
 * A sync that runs its app's server code is shared (the code runs as the app,
 * not as each person), runs only its own app's code, reads one answer per run
 * (no paging) and takes `app_server_run`'s request as its arguments.
 */
export function requireServerCodeSync(
  sync: Pick<AppSyncAction, "tool" | "mode" | "siteId" | "paging">,
  args: Record<string, unknown>,
): void {
  if (!isAppSyncServerCodeTool(sync.tool)) return;
  if (sync.mode !== "shared") throw invalid("Only a shared sync can run the app's server code.");
  if (sync.paging)
    throw invalid("A sync of the app's server code reads one answer; leave out paging.");
  const { siteId, ...request } = args;
  if (siteId !== undefined && siteId !== sync.siteId)
    throw invalid("A sync runs only its own app's server code. Leave out siteId.");
  const parsed = AppServerFetchRequest.safeParse(request);
  if (!parsed.success)
    throw invalid(
      `The arguments are the request for the app's server code: path, and optionally method, headers and body. ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.map(String).join(".") || "arguments"}: ${issue.message}`)
        .join("; ")}`,
    );
}

/** A server-code sync's stored arguments: the request, without its own app's id. */
export function serverCodeSyncArguments(
  tool: ToolGatewayIdentity,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!isAppSyncServerCodeTool(tool)) return args;
  const { siteId: _siteId, ...request } = args;
  return request;
}

// app-server/service imports this module; loading it lazily keeps the two apart.
export const appServer = () => import("../app-server/service");

export function parseOrInvalid<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw invalid(
    parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.map(String).join(".") || "request"}: ${issue.message}`)
      .join("; "),
  );
}

/** Shared-account data, which only a members-only collection holds. */
export function sharedSyncNeedsMembers(collection: string, serverCode: boolean): SiteDataError {
  return invalid(
    serverCode
      ? `The app's server code uses the workspace's shared accounts (tools or vault secrets), so "${collection}" must be for workspace members only to store its answers, and it is set for everyone the app reaches (app). Set its audience to members first with app_data_set_audience.`
      : `A shared sync stores data from the workspace's shared account, so "${collection}" must be for workspace members only, and it is set for everyone the app reaches (app). Set its audience to members first with app_data_set_audience.`,
  );
}

export const sameTool = (left: ToolGatewayIdentity, right: ToolGatewayIdentity) =>
  left.serverId === right.serverId && left.toolName === right.toolName;

export type RoutedTool = Pick<AppSyncAction, "tool" | "declaredTools" | "connectorTool">;

export async function requireSyncTask(
  deps: AppSyncDeps,
  grant: AccessGrant,
  siteId: string,
  syncId: string,
): Promise<{ task: ScheduledTask; action: AppSyncAction }> {
  const task = await getScheduledTask(deps.db, grant.workspaceId, syncId).catch(() => null);
  const action = task ? appSyncActionOf(task.action) : null;
  if (!task || !action || action.siteId !== siteId)
    throw new SiteDataError("not_found", "Sync not found");
  return { task, action };
}

/** The collection a sync fills, or the table of a Site SQL target. */
export function syncTargetName(action: Pick<AppSyncAction, "collection" | "target">): string {
  return action.target?.table ?? action.collection;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
