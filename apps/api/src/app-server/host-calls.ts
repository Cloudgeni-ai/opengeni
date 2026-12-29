import {
  APP_SERVER_FETCH_RESPONSE_MAX_BYTES,
  APP_SERVER_FETCH_TIMEOUT_MS,
  APP_SERVER_HOST_CALLS_PER_RUN,
  APP_SERVER_RUN_TIMEOUT_MS,
  type AccessGrant,
  AppServerHostRequest,
  type AppServerManifest,
  AppServerOutboundRequest,
  SiteDataGetRequest,
  SiteDataQueryRequest,
  SiteDataWriteRequest,
  type ToolGatewayIdentity,
  isAppServerEgressHost,
} from "@opengeni/contracts";
import { ServiceConnectionCredentialError, hasPermission } from "@opengeni/core";
import {
  SiteDataError,
  type SiteDataWriteOp,
  addAppServerRunOutboundBytes,
  claimAppServerHostCall,
  getAppServerDeployment,
} from "@opengeni/db";
import {
  DestinationPolicyError,
  ResponseBodyLimitError,
  pinnedFetch,
  readResponseBodyBounded,
} from "@opengeni/network";
import { errorCauseAttributes, errorCauseMessage } from "@opengeni/observability";
import { requireAppDataReader } from "../app-data-audience";
import { callAppSyncToolThroughGateway } from "../app-sync/tool-routes";
import { readToolResultJson, toolResultTexts } from "../app-sync/records";
import { writeSiteDataWithAccess } from "../site-data/operations";
import type { SiteDataAccess } from "../site-data/service";
import {
  asAppAutomation,
  liveMemberGrant,
  markToolData,
  siteToolDataTarget,
} from "../site-tool-data";
import { type SiteToolAccountInventory, readSiteToolAccountInventory } from "../site-tool-routing";
import { appServerReachesSharedAccounts } from "./authority";
import {
  APP_SERVER_CHAIN_DEPTH,
  type AppServerDeps,
  AppServerError,
  forbidden,
  invalid,
  issueText,
  notPermitted,
  resolveSecretHeaders,
  viewerSubjectOf,
} from "./context";
import { base64 } from "./modules";
import { runStateFor, toolDataSourcesOf } from "./run";
import { verifyAppServerRunToken } from "./token";
import { appServerDeclaredTools, appServerViewerMayUse, routeAppServerTool } from "./tool-routes";

/** The start of a vault reference (spelled in two parts so it is never read as one). */
const SECRET_MARK = ["{", "{secret:"].join("");

const SECRET_REFERENCE = /\{\{secret:[^{}]*\}\}/gu;

/**
 * A tool result as server code reads it: JSON as app syncs read it
 * (`readToolResultJson`), else the text itself. A tool error throws with the
 * tool's message. A result that isn't MCP-shaped passes through.
 */
export function appServerToolValue(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const raw = result as { structuredContent?: unknown; content?: unknown; isError?: unknown };
  const texts = toolResultTexts(result);
  if (raw.isError === true)
    throw new AppServerError(
      "tool_failed",
      texts.join("\n").slice(0, 1000) || "The tool returned an error.",
      { reason: "tool_error" },
    );
  const read = readToolResultJson(result);
  if (read.found) return read.value;
  if (!Array.isArray(raw.content)) return result;
  return texts.length > 0 ? texts.join("\n") : null;
}

// --- calls back to Opengeni ------------------------------------------------------

function containsSecretReference(value: unknown, depth = 0): boolean {
  if (depth > 40) return true;
  if (typeof value === "string") return value.includes(SECRET_MARK);
  if (Array.isArray(value)) return value.some((item) => containsSecretReference(item, depth + 1));
  if (value && typeof value === "object")
    return Object.entries(value).some(
      ([key, item]) => key.includes(SECRET_MARK) || containsSecretReference(item, depth + 1),
    );
  return false;
}

function toolIdentityOf(value: unknown): ToolGatewayIdentity {
  if (typeof value === "string") {
    const at = value.indexOf("/");
    if (at > 0) return { serverId: value.slice(0, at), toolName: value.slice(at + 1) };
  }
  if (value && typeof value === "object") {
    const { serverId, toolName } = value as Partial<ToolGatewayIdentity>;
    if (typeof serverId === "string" && typeof toolName === "string") return { serverId, toolName };
  }
  throw invalid('tool must be {serverId, toolName} or "serverId/toolName"');
}

type Schema<T> = {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
};

function parseWith<T>(schema: Schema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw invalid(issueText(parsed.error.issues));
}

async function requireSharedCollection(access: SiteDataAccess, name: string) {
  const collection = await access.store.getCollection(
    {
      accountId: access.caller.accountId,
      workspaceId: access.caller.workspaceId,
      siteId: access.site.id,
    },
    name,
  );
  if (!collection)
    throw invalid(`The app has no collection named "${name}". Define it first.`, {
      code: "collection_not_found",
    });
  if (collection.accessMode === "per_viewer")
    throw forbidden(
      `"${name}" keeps each person's records separately, so server code can't use it. Use a shared, shared_read or append_only collection.`,
      { reason: "collection_per_viewer" },
    );
  return collection;
}

const DROPPED_OUTBOUND_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "te",
  "trailer",
]);

/** One outbound request: HTTPS to a listed host, listed secrets only, public addresses only. */
export async function appServerOutboundFetch(
  deps: AppServerDeps,
  scope: { accountId: string; workspaceId: string },
  manifest: AppServerManifest,
  input: unknown,
  app?: { siteId: string; versionId: string },
  options: {
    mayUseSecrets?: () => Promise<boolean>;
    /** Meters the bytes sent and received once the fetch went out. */
    meterBytes?: (bytes: number) => Promise<void>;
  } = {},
): Promise<{ status: number; headers: Array<[string, string]>; bodyBase64: string }> {
  const request = parseWith(AppServerOutboundRequest, input);
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw invalid("fetch needs an absolute https:// URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw invalid(
      "Server code fetches only https:// URLs on the default port, without credentials",
    );
  const host = url.hostname.toLowerCase();
  if (!isAppServerEgressHost(host) || !manifest.egress.includes(host))
    throw forbidden(
      `Server code may only fetch the hosts its version lists in egress, and ${host} isn't one. Add it to egress and publish again.`,
      { reason: "egress_not_listed", host },
    );
  if (request.url.includes(SECRET_MARK))
    throw invalid("Put secrets in request headers, not the URL");
  const headers: Record<string, string> = {};
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (DROPPED_OUTBOUND_HEADERS.has(lower)) continue;
    if (lower.includes(SECRET_MARK)) throw invalid("Put secrets in header values");
    for (const reference of value.match(SECRET_REFERENCE) ?? [])
      if (!manifest.secrets.includes(reference))
        throw forbidden(
          "Server code may only use the vault secrets its version lists. Add the secret to the version's secrets and publish again.",
          { reason: "secret_not_listed" },
        );
    headers[lower] = headers[lower] === undefined ? value : `${headers[lower]}, ${value}`;
  }
  const body = request.bodyBase64 ? Buffer.from(request.bodyBase64, "base64") : null;
  if (body && body.includes(SECRET_MARK))
    throw invalid("Put secrets in request headers, not the body");
  const usesSecrets = Object.values(headers).some((value) => value.includes(SECRET_MARK));
  if (usesSecrets && options.mayUseSecrets && !(await options.mayUseSecrets()))
    throw notPermitted(
      "This app's server code uses a vault secret you may not use in this workspace, so it can't use it for you.",
    );
  let resolved: Record<string, string>;
  try {
    resolved = usesSecrets
      ? await resolveSecretHeaders(deps, scope, headers, url.toString(), app)
      : headers;
  } catch (error) {
    if (error instanceof ServiceConnectionCredentialError)
      throw forbidden(error.message, { reason: "secret_unavailable" });
    throw error;
  }
  const init: RequestInit = {
    method: request.method,
    headers: resolved,
    ...(body && request.method !== "GET" && request.method !== "HEAD" ? { body } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(APP_SERVER_FETCH_TIMEOUT_MS),
  };
  const sentBytes = init.body ? (body?.byteLength ?? 0) : 0;
  let response: Response;
  try {
    response = deps.appServerOutboundFetch
      ? await deps.appServerOutboundFetch(url.toString(), init)
      : await pinnedFetch(
          url.toString(),
          init,
          // Never private networks from app code, whatever integrations allow.
          { environment: deps.settings.environment, integrationsAllowPrivateNetworkTargets: false },
          { label: "App server fetch", requireHttpsOutsideLocalTest: true },
        );
  } catch (error) {
    if (error instanceof DestinationPolicyError)
      throw forbidden(error.message, { reason: error.reason });
    // The request may have gone out before the connection failed.
    await options.meterBytes?.(sentBytes);
    throw new AppServerError(
      "unavailable",
      error instanceof DOMException && error.name === "TimeoutError"
        ? `${host} did not answer within ${APP_SERVER_FETCH_TIMEOUT_MS / 1000} seconds`
        : `${host} could not be reached`,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await readResponseBodyBounded(
      response,
      APP_SERVER_FETCH_RESPONSE_MAX_BYTES,
      "App server fetch response",
    );
  } catch (error) {
    if (error instanceof ResponseBodyLimitError) {
      await options.meterBytes?.(sentBytes + APP_SERVER_FETCH_RESPONSE_MAX_BYTES);
      throw invalid(
        `The response from ${host} is over ${APP_SERVER_FETCH_RESPONSE_MAX_BYTES / 1024 / 1024} MB`,
      );
    }
    await options.meterBytes?.(sentBytes);
    throw new AppServerError("unavailable", `${host} could not be read`);
  }
  await options.meterBytes?.(sentBytes + bytes.byteLength);
  return {
    status: response.status,
    headers: [...response.headers].filter(([name]) => name.toLowerCase() !== "set-cookie") as Array<
      [string, string]
    >,
    bodyBase64: base64(bytes),
  };
}

/**
 * One call back to Opengeni from a run, forwarded and signed by the gateway
 * for the isolate's own app and version. The run's token must name the same
 * app and version, the run must still be live and under its call limit
 * (counted here, whatever the code does in its isolate), the version must
 * still be the app's current one, and the deployer must still manage the app.
 */
export async function handleAppServerHostCall(
  deps: AppServerDeps,
  input: { siteId: string; versionId: string; token: string; body: unknown },
): Promise<{ result: unknown }> {
  const claims = verifyAppServerRunToken(
    [deps.settings.sitesGatewaySecret, deps.settings.sitesGatewaySecretPrevious],
    input.token,
  );
  if (!claims || claims.siteId !== input.siteId || claims.versionId !== input.versionId)
    throw forbidden("This run's token is not valid for this app", { reason: "invalid_run_token" });
  const call = parseWith(AppServerHostRequest, input.body);
  const scope = { accountId: claims.accountId, workspaceId: claims.workspaceId };
  const claimed = await claimAppServerHostCall(deps.db, scope, {
    runId: claims.runId,
    siteId: claims.siteId,
    versionId: claims.versionId,
    limit: APP_SERVER_HOST_CALLS_PER_RUN,
    maxAgeMs: APP_SERVER_RUN_TIMEOUT_MS + 5_000,
  });
  if (claimed.outcome === "ended")
    throw forbidden("This run has ended, so it can't call Opengeni any more", {
      reason: "run_ended",
    });
  if (claimed.outcome === "limit")
    throw new AppServerError(
      "rate_limited",
      `This run made more than ${APP_SERVER_HOST_CALLS_PER_RUN} calls to tools, data and fetch`,
      { reason: "host_call_limit" },
    );
  const deployment = await getAppServerDeployment(
    deps.db,
    claims.workspaceId,
    claims.siteId,
    claims.versionId,
  );
  if (!deployment?.manifest || deployment.accountId !== claims.accountId)
    throw new AppServerError("conflict", "This version is no longer the app's current version", {
      reason: "version_replaced",
    });
  const app = { siteId: deployment.siteId, versionId: deployment.versionId };
  // Even an outbound fetch stops while the version's code isn't granted.
  const state = runStateFor(deps, deployment, claims.runId);
  const authority = await state.authority;
  /**
   * A collection's records reach the code, and through it the run's viewer,
   * only for a viewer who passes its stored tool data rule (a live member who
   * may use each connector that fed it, site-tool-data.ts) and, for a
   * members-only collection, its audience (app-data-audience.ts).
   */
  const requireRunViewerReads = async (collection: { name: string; audience?: string }) => {
    try {
      await requireAppDataReader(deps, {
        scope,
        siteId: deployment.siteId,
        target: siteToolDataTarget("collection", collection.name),
        audience: collection.audience === "members" ? "members" : "app",
        name: `"${collection.name}"`,
        reader: { subjectId: viewerSubjectOf(claimed.viewerSubjectId) },
      });
    } catch (error) {
      if (error instanceof SiteDataError)
        throw notPermitted(error.message, { collection: collection.name });
      throw error;
    }
  };
  /** The connectors this version's data may come from: its declared tools' routes and the vault. */
  const serverToolDataSources = () =>
    toolDataSourcesOf(deps, deployment.manifest!, authority, state);
  /** The run's viewer as a live member of the workspace, or a refusal. */
  const viewerGrant = async (): Promise<AccessGrant> => {
    const subjectId = viewerSubjectOf(claimed.viewerSubjectId);
    state.viewer ??= subjectId ? liveMemberGrant(deps, scope, subjectId) : Promise.resolve(null);
    const grant = await state.viewer.catch((error) => {
      state.viewer = undefined;
      throw error;
    });
    if (!grant) throw notPermitted();
    return grant;
  };
  try {
    switch (call.op) {
      case "fetch":
        return {
          result: await appServerOutboundFetch(deps, scope, deployment.manifest, call.input, app, {
            // Vault secrets go out only for a member who may use them.
            mayUseSecrets: async () => {
              const viewer = await viewerGrant();
              return hasPermission(viewer.permissions, "secrets:use", viewer.permissionMode);
            },
            meterBytes: async (bytes) => {
              try {
                await addAppServerRunOutboundBytes(deps.db, scope, {
                  runId: claims.runId,
                  siteId: claims.siteId,
                  bytes,
                });
              } catch (error) {
                console.warn("[app-server] could not meter a fetch", {
                  siteId: claims.siteId,
                  ...errorCauseAttributes(error),
                  message: errorCauseMessage(error),
                });
              }
            },
          }),
        };
      case "tools.call": {
        const tool = toolIdentityOf(call.input.tool);
        const args = call.input.arguments ?? {};
        if (!args || typeof args !== "object" || Array.isArray(args))
          throw invalid("arguments must be an object");
        if (containsSecretReference(args))
          throw forbidden("Tool arguments from server code can't carry vault references", {
            reason: "secret_in_arguments",
          });
        let inventory: SiteToolAccountInventory;
        try {
          state.inventory ??= (deps.appServerToolInventory ?? readSiteToolAccountInventory)(
            deps,
            authority.grant,
          );
          inventory = await state.inventory;
        } catch {
          state.inventory = undefined;
          throw new AppServerError(
            "unavailable",
            "The workspace's connections can't be read right now. Try again shortly.",
          );
        }
        const identity = routeAppServerTool(
          inventory,
          appServerDeclaredTools(deployment.manifest),
          tool,
          deployment.manifest.accountRoutes,
          authority.toolConnectors,
        );
        // The viewer must be able to use this same shared account themselves.
        const viewer = await viewerGrant();
        let viewerInventory: SiteToolAccountInventory;
        try {
          state.viewerInventory ??= (deps.appServerToolInventory ?? readSiteToolAccountInventory)(
            deps,
            viewer,
          );
          viewerInventory = await state.viewerInventory;
        } catch {
          state.viewerInventory = undefined;
          throw new AppServerError(
            "unavailable",
            "The workspace's connections can't be read right now. Try again shortly.",
          );
        }
        if (!appServerViewerMayUse(viewerInventory, identity))
          throw notPermitted(
            "You can't use this tool's connection in this workspace, so this app's server code can't use it for you. A workspace admin can give you access.",
          );
        try {
          const result = await (deps.appServerToolCaller ?? callAppSyncToolThroughGateway)({
            deps,
            grant: authority.grant,
            identity,
            arguments: args as Record<string, unknown>,
          });
          // Code published before results were unwrapped keeps the raw MCP result.
          const raw = deployment.manifest.toolResults !== "value" || call.input.raw === true;
          return { result: raw ? result : appServerToolValue(result) };
        } catch (error) {
          if (error instanceof AppServerError) throw error;
          const status = (error as { status?: unknown }).status;
          const message = error instanceof Error ? error.message : "";
          if (status === 409 || message.includes("approval_required"))
            throw forbidden(
              "This tool asks for approval before each use, so server code can't call it. A workspace admin can allow it without asking.",
              { reason: "approval_required" },
            );
          if (status === 404 || status === 403)
            throw forbidden("This tool isn't available to the app's server code here.", {
              reason: "tool_unavailable",
            });
          throw new AppServerError("unavailable", "The tool call failed. Try again shortly.");
        }
      }
      case "data.query": {
        const query = parseWith(SiteDataQueryRequest, call.input);
        await requireRunViewerReads(
          await requireSharedCollection(authority.access, query.collection),
        );
        return {
          result: await authority.access.store.query(authority.access.caller, {
            collection: query.collection,
            ...(query.where ? { where: query.where } : {}),
            ...(query.sort ? { sort: query.sort } : {}),
            ...(query.limit === undefined ? {} : { limit: query.limit }),
            ...(query.cursor ? { cursor: query.cursor } : {}),
            ...(query.count ? { count: true } : {}),
          }),
        };
      }
      case "data.get": {
        const get = parseWith(SiteDataGetRequest, call.input);
        await requireRunViewerReads(
          await requireSharedCollection(authority.access, get.collection),
        );
        return {
          result: await authority.access.store.get(
            authority.access.caller,
            get.collection,
            get.id !== undefined ? { id: get.id } : { key: get.key! },
          ),
        };
      }
      case "data.write": {
        const write = parseWith(SiteDataWriteRequest, call.input);
        const names = new Set(write.operations.map((operation) => operation.collection));
        const collections = [];
        for (const name of names)
          collections.push(await requireSharedCollection(authority.access, name));
        // The write answers with the stored records: the run's viewer must
        // be a reader of each collection (the app's principal writes).
        for (const collection of collections) await requireRunViewerReads(collection);
        // Code that reaches shared accounts marks what it writes before writing
        // it, as it did before audiences: the mark makes each collection it
        // writes members-only (the mark's trigger, migration 2088), so its
        // first write into an `app` collection lands there, read only by
        // members who may use its connectors, as the mark restricted it
        // before. Collections it never writes keep their audience. The store
        // still refuses the write in its own transaction if one was widened
        // meanwhile.
        if (appServerReachesSharedAccounts(deployment.manifest)) {
          const sources = await serverToolDataSources();
          await markToolData(
            deps,
            scope,
            deployment.siteId,
            collections.flatMap((collection) =>
              sources.map((source) => ({
                ...source,
                target: siteToolDataTarget("collection", collection.name),
              })),
            ),
          );
        }
        return {
          result: await writeSiteDataWithAccess(
            deps,
            asAppAutomation({
              ...authority.access,
              // A sync run's depth carries on, so a loop through change events stops.
              caller: {
                ...authority.access.caller,
                chainDepth: Math.max(APP_SERVER_CHAIN_DEPTH, claims.chainDepth ?? 0),
                ...(claimed.limitedCredential ? { limitedCredential: true } : {}),
              },
            }),
            write.operations as SiteDataWriteOp[],
          ),
        };
      }
    }
  } catch (error) {
    // Data errors reach the code with their reason (validation, conflict, quota), not as a 500.
    if (error instanceof SiteDataError)
      throw new AppServerError(
        error.code === "quota_exceeded" ? "conflict" : error.code,
        error.message,
        { ...error.details, reason: error.code },
      );
    throw error;
  }
}
