import { createHash } from "node:crypto";
import { errorCauseAttributes, errorCauseMessage } from "@opengeni/observability";
import { requireAppDataReader } from "../app-data-audience";
import {
  asAppAutomation,
  liveMemberGrant,
  markToolData,
  memberMayUseSource,
  memberToolInventory,
  siteToolDataTarget,
  type SiteToolDataSource,
} from "../site-tool-data";
import {
  APP_SERVER_BUNDLE_MAX_BYTES,
  APP_SERVER_CPU_MS,
  APP_SERVER_FETCH_RESPONSE_MAX_BYTES,
  APP_SERVER_FETCH_TIMEOUT_MS,
  APP_SERVER_GATEWAY_RESULT_MAX_BYTES,
  APP_SERVER_HOST_CALLS_PER_RUN,
  APP_SERVER_LOG_MAX_CHARS,
  APP_SERVER_MAX_TOTAL_BYTES,
  APP_SERVER_REQUEST_BODY_MAX_BYTES,
  APP_SERVER_RESPONSE_BODY_MAX_BYTES,
  APP_SERVER_RUN_TIMEOUT_MS,
  APP_SERVER_RUNS_KEPT_DAYS,
  APP_SERVER_RUNS_PER_MINUTE,
  APP_SERVER_RUNS_PER_VIEWER_PER_MINUTE,
  APP_SERVER_GUEST_RUNS_PER_MINUTE,
  APP_SERVER_CODE_REQUIRED_CODE,
  AppServerBundle,
  AppServerFetchRequest,
  AppServerHostRequest,
  AppServerManifest,
  AppServerOutboundRequest,
  SiteDataGetRequest,
  SiteDataQueryRequest,
  SiteDataWriteRequest,
  appServerInternalPath,
  appServerObjectKey,
  isAppServerEgressHost,
  type AccessGrant,
  type AppServerFetchResponse,
  type AppServerGatewayRunRequest,
  type AppServerGatewayRunResult,
  type AppServerRun,
  type AppServerStatus,
  type AppServerTrigger,
  type AppServerViewer,
  type ToolGatewayIdentity,
} from "@opengeni/contracts";
import {
  hasIntegrationAdminPermission,
  hasPermission,
  resolveServiceConnectionHeaders,
  ServiceConnectionCredentialError,
  siteViewerForGrant,
  type ApiRouteDeps,
  type ObjectStorageDependency,
} from "@opengeni/core";
import {
  addAppServerRunOutboundBytes,
  claimAppServerHostCall,
  finishAppServerRun,
  getAppServerDeployment,
  getAppServerGrant,
  getAppServerManifest,
  getAppServerRun,
  getAppServerSite,
  getVerifiedSubjectEmail,
  listAppServerRuns,
  recordAppServerGrant,
  SiteDataError,
  startAppServerRun,
  summarizeAppServerRuns,
  workspaceMemberDisplayName,
  WorkspaceArtifactOperationError,
  type AppServerDeployment,
  type AppServerGrant,
  type SiteDataCaller,
  type SiteDataWriteOp,
} from "@opengeni/db";
import {
  DestinationPolicyError,
  pinnedFetch,
  readResponseBodyBounded,
  ResponseBodyLimitError,
} from "@opengeni/network";
import { retryWhileMissing } from "@opengeni/storage";
import {
  callAppSyncToolThroughGateway,
  readToolResultJson,
  toolResultTexts,
  type AppSyncToolCaller,
} from "../app-sync/service";
import { PERSONAL_GITHUB_TOOLS_SERVER_ID } from "../personal-github-tools";
import { writeSiteDataWithAccess } from "../site-data/operations";
import {
  meterSiteData,
  resolveSiteDataAccess,
  siteDataLimits,
  siteDataStore,
  validateSiteDataRecord,
  type SiteDataAccess,
  type SiteDataAuthority,
} from "../site-data/service";
import { signGatewayInternalRequest, siteSqlGatewayConfig } from "../site-sql/gateway";
import { readSiteToolAccountInventory, type SiteToolAccountInventory } from "../site-tool-routing";
import { vaultProviderRegistryFor } from "../routes/vault-providers";
import { mintAppServerRunToken, verifyAppServerRunToken } from "./token";

/**
 * App server code (docs/app-server-code.md). An app version may carry a
 * small server program. It runs in its own Cloudflare Dynamic Worker
 * isolate that the Sites gateway loads, as the app and never as the viewer:
 *
 * - Authority: the app's own principal `server:<appId>`, owned by the
 *   workspace. Each version's code (by digest) is granted to it once, by the
 *   person who made the version current while they manage the app (and, for
 *   vault secrets or tools with outside hosts, are a workspace admin who may
 *   use secrets); after that its runs depend on no one person. The code
 *   reaches only
 *   - tools its server manifest declares, on the workspace's shared
 *     connections (or servers configured for the whole workspace without
 *     accounts), never anyone's personal connection;
 *   - the app's shared data, as that principal (shared-account data only
 *     into members-only collections);
 *   - HTTPS to the hosts the version lists, with vault secrets the version
 *     lists filled into headers under the workspace's own vault reach.
 * - The viewer's identity is passed to the code as data; their credentials
 *   never are, and no call made by the code uses them.
 * - Every run is recorded for the app's managers (status, logs, errors).
 *   A run is a row from its start: the rate limits count started runs, and
 *   each call back to Opengeni is counted on the live run, so the per-run
 *   limits hold whatever the code does inside its isolate.
 */

export type AppServerDeps = ApiRouteDeps & {
  /** Test seams; production passes none. */
  appServerGatewayFetch?: (url: string, init: RequestInit) => Promise<Response>;
  appServerOutboundFetch?: (url: string, init: RequestInit) => Promise<Response>;
  appServerToolCaller?: AppSyncToolCaller;
  appServerToolInventory?: (
    deps: ApiRouteDeps,
    grant: AccessGrant,
  ) => Promise<SiteToolAccountInventory>;
  appServerDeployerGrant?: (deployment: AppServerDeployment) => Promise<AccessGrant | null>;
};

export type AppServerErrorCode =
  | "validation"
  | "not_found"
  | "forbidden"
  | "rate_limited"
  | "unavailable"
  | "conflict"
  /** The tool itself reported an error. */
  | "tool_failed";

export class AppServerError extends Error {
  constructor(
    readonly code: AppServerErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AppServerError";
  }
}

/**
 * A publish check that couldn't run right now (the vault didn't answer), as
 * opposed to one that refuses the code. A publish reports it like any
 * refusal; an app package install or upgrade fails and can be retried
 * instead of leaving the code out.
 */
export class AppServerChecksUnavailableError extends WorkspaceArtifactOperationError {}

const invalid = (message: string, details?: Record<string, unknown>) =>
  new AppServerError("validation", message, details);
const forbidden = (message: string, details?: Record<string, unknown>) =>
  new AppServerError("forbidden", message, details);

/** Server code writes and its change events count as one automated hop, like a webhook's. */
const APP_SERVER_CHAIN_DEPTH = 1;

/** First-party servers act as whoever calls them, so server code never calls them. */
const FIRST_PARTY_SERVERS = new Set(["opengeni", "files", "docs", "codex_apps"]);

/** The start of a vault reference (spelled in two parts so it is never read as one). */
const SECRET_MARK = ["{", "{secret:"].join("");
const SECRET_REFERENCE = /\{\{secret:[^{}]*\}\}/gu;

type Storage = NonNullable<ObjectStorageDependency>;

// --- deployment ------------------------------------------------------------------

/** Whether this deployment runs server code: the flag, the gateway origin and its secret. */
export function appServerAvailable(settings: ApiRouteDeps["settings"]): boolean {
  return (
    settings.sitesServerCodeEnabled === true &&
    siteSqlGatewayConfig(settings) !== null &&
    !!settings.sitesGatewaySecret
  );
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The digest that names one version's code: main, files, egress, secrets and tools. */
export function appServerDigest(
  manifest: Omit<AppServerManifest, "digest" | "toolResults">,
): string {
  return sha256(
    JSON.stringify([
      manifest.main,
      manifest.files.map((file) => [file.path, file.sha256]),
      manifest.egress,
      manifest.secrets,
      manifest.tools ?? [],
    ]),
  );
}

/** Parse an uploaded bundle into its files and manifest (no storage); null removes the code. */
export function appServerManifestOf(bundle: AppServerBundle): {
  manifest: AppServerManifest;
  files: Array<{ sha256: string; bytes: Uint8Array }>;
} | null {
  if (bundle.files.length === 0) return null;
  const encoder = new TextEncoder();
  let total = 0;
  const files = bundle.files.map((file) => {
    const bytes = encoder.encode(file.content);
    total += bytes.byteLength;
    return { path: file.path, sha256: sha256(bytes), sizeBytes: bytes.byteLength, bytes };
  });
  if (total > APP_SERVER_MAX_TOTAL_BYTES)
    throw invalid(
      `App server code is at most ${APP_SERVER_MAX_TOTAL_BYTES / 1024} KB in all. Bundle it smaller.`,
    );
  const base = {
    main: bundle.main!,
    files: files.map(({ path, sha256: hash, sizeBytes }) => ({ path, sha256: hash, sizeBytes })),
    egress: [...new Set(bundle.egress ?? [])].sort(),
    secrets: [...new Set(bundle.secrets ?? [])].sort(),
    tools: [...new Set(bundle.tools ?? [])].sort(),
  };
  return {
    manifest: AppServerManifest.parse({
      ...base,
      toolResults: bundle.toolResults ?? "value",
      digest: appServerDigest(base),
    }),
    files: files.map((file) => ({ sha256: file.sha256, bytes: file.bytes })),
  };
}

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

function refuseUpload(message: string): never {
  throw new WorkspaceArtifactOperationError(message);
}

function issuesOf(error: unknown): string {
  return error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)
    ? (error.issues as Array<{ path: unknown[]; message: string }>)
        .slice(0, 3)
        .map((issue) => `${issue.path.map(String).join(".") || "bundle"}: ${issue.message}`)
        .join("; ")
    : "not valid JSON";
}

/**
 * Freeze an upload's server code: undefined when nothing was uploaded (the
 * publish keeps the current version's code), null for `{"files": []}` (it
 * removes the code), else the manifest. Files are stored once per workspace
 * by content; the manifest is frozen beside the upload so a retried publish
 * of the same upload sees the same code.
 */
export async function freezeAppServerBundle(
  storage: Storage,
  workspaceId: string,
  keys: { upload: string; frozen: string; published?: boolean },
): Promise<AppServerManifest | null | undefined> {
  const readFrozen = async (): Promise<AppServerManifest | null | undefined> => {
    const frozen = await storage.getObjectBytes(keys.frozen);
    if (!frozen) return undefined;
    const value = JSON.parse(new TextDecoder().decode(frozen.bytes)) as { manifest: unknown };
    return value.manifest === null ? null : AppServerManifest.parse(value.manifest);
  };
  const existing = await readFrozen();
  if (existing !== undefined) return existing;
  if (keys.published) return undefined;
  if (!storage.headObject || !storage.putObjectStreamIfAbsent)
    throw new Error("Object storage cannot freeze app server code");
  const head = await storage.headObject(keys.upload);
  if (!head) return undefined;
  if ((head.ContentLength ?? 0) > APP_SERVER_BUNDLE_MAX_BYTES)
    refuseUpload(`The server code upload is over ${APP_SERVER_BUNDLE_MAX_BYTES / 1024 / 1024} MB.`);
  const object = await retryWhileMissing(() => storage.getObjectBytes(keys.upload));
  if (!object) refuseUpload("App server code is not available yet. Retry with the same upload.");
  let bundle: AppServerBundle;
  try {
    bundle = AppServerBundle.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(object.bytes)),
    );
  } catch (error) {
    refuseUpload(
      `Server code must be JSON {main, files: [{path, content}], tools?, egress?, secrets?} (${issuesOf(error)}). Correct it and prepare a new upload.`,
    );
  }
  let parsed: ReturnType<typeof appServerManifestOf>;
  try {
    parsed = appServerManifestOf(bundle);
  } catch (error) {
    if (error instanceof AppServerError) refuseUpload(error.message);
    throw error;
  }
  if (parsed) await storeAppServerFiles(storage, workspaceId, parsed.files);
  const manifest = parsed?.manifest ?? null;
  const body = new TextEncoder().encode(JSON.stringify({ manifest }));
  const created = await storage.putObjectStreamIfAbsent({
    key: keys.frozen,
    contentType: "application/json",
    byteSize: body.byteLength,
    chunks: (async function* () {
      yield body;
    })(),
  });
  if (created) return manifest;
  // A concurrent publish of the same upload froze first: use its manifest.
  const winner = await retryWhileMissing(async () => {
    const frozen = await readFrozen();
    return frozen === undefined ? null : { frozen };
  });
  if (!winner) refuseUpload("App server code is not available yet. Retry with the same upload.");
  return winner.frozen;
}

/** Store server code files once per workspace, by content (a file already there is kept). */
export async function storeAppServerFiles(
  storage: Storage,
  workspaceId: string,
  files: ReadonlyArray<{ sha256: string; bytes: Uint8Array }>,
): Promise<void> {
  if (!storage.headObject || !storage.putObjectStreamIfAbsent)
    throw new Error("Object storage cannot store app server code");
  await Promise.all(
    files.map(async (file) => {
      const key = appServerObjectKey(workspaceId, file.sha256);
      if (await storage.headObject!(key)) return;
      await storage.putObjectStreamIfAbsent!({
        key,
        contentType: "text/javascript; charset=utf-8",
        byteSize: file.bytes.byteLength,
        chunks: (async function* () {
          yield file.bytes;
        })(),
      });
    }),
  );
}

/**
 * A version's server code as an upload bundle (an app package carries it
 * this way): its modules' text and what the manifest lists. Vault
 * references are names, never values.
 */
export async function readAppServerBundle(
  storage: Storage,
  workspaceId: string,
  manifest: AppServerManifest,
): Promise<AppServerBundle> {
  const modules = await loadModules(storage, workspaceId, manifest);
  return {
    main: manifest.main,
    files: manifest.files.map((file) => ({ path: file.path, content: modules[file.path]! })),
    ...(manifest.egress.length > 0 ? { egress: [...manifest.egress] } : {}),
    ...(manifest.secrets.length > 0 ? { secrets: [...manifest.secrets] } : {}),
    ...((manifest.tools?.length ?? 0) > 0 ? { tools: [...manifest.tools] } : {}),
    toolResults: manifest.toolResults ?? "raw",
  };
}

/** Code that calls tools and may also reach outside hosts can send tool data out of the workspace. */
function sendsToolDataOut(manifest: AppServerManifest): boolean {
  return (manifest.tools?.length ?? 0) > 0 && manifest.egress.length > 0;
}

/** Whether a grant may bind workspace vault secrets (an integration admin with secrets:use). */
function mayUseWorkspaceSecrets(grant: AccessGrant): boolean {
  return (
    hasIntegrationAdminPermission(grant) &&
    hasPermission(grant.permissions, "secrets:use", grant.permissionMode)
  );
}

/**
 * Checks before a version with new server code is published: the deployment
 * runs server code, and a version that lists vault secrets is published by
 * someone who may bind workspace secrets (an integration admin with
 * secrets:use). Each secret must resolve now, under the workspace's own
 * reach, for at least one listed host, so a missing item fails here, not on
 * first use. And no listed secret's value may appear in the code itself
 * (a reference written unescaped in a sandbox is filled in before upload).
 */
export async function requireAppServerPublishable(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  manifest: AppServerManifest,
  /** The code's text by path when it isn't stored yet (an app package's); else read from storage. */
  modules?: Readonly<Record<string, string>>,
  /**
   * `require`: tools named by an account route must route here too (an app
   * package's code may come from another workspace). By default a route the
   * publisher can't see goes ahead.
   */
  options: { accountRoutes?: "require" } = {},
): Promise<void> {
  if (!appServerAvailable(deps.settings))
    throw new WorkspaceArtifactOperationError(
      "App server code is not enabled on this deployment, so this version can't carry server code. Publish without the server upload.",
    );
  await requireAppServerToolsKnown(deps, grant, manifest, options.accountRoutes === "require");
  if (sendsToolDataOut(manifest) && !mayUseWorkspaceSecrets(grant))
    throw new WorkspaceArtifactOperationError(
      "Only a workspace admin can publish server code that both calls tools and lists outside hosts, since it can send tool data out of the workspace. Ask an admin to publish it, or remove the tools or the hosts.",
    );
  if (manifest.secrets.length === 0) return;
  if (!mayUseWorkspaceSecrets(grant))
    throw new WorkspaceArtifactOperationError(
      "Only a workspace admin can publish server code that uses vault secrets. Ask an admin to publish it, or remove the secrets.",
    );
  if (manifest.egress.length === 0)
    throw new WorkspaceArtifactOperationError(
      "Server code that lists vault secrets must list the hosts it sends them to in egress.",
    );
  const values: string[] = [];
  for (const secret of manifest.secrets) {
    let lastError: unknown = null;
    let resolved: string | null = null;
    for (const host of manifest.egress) {
      try {
        resolved =
          (
            await resolveSecretHeaders(
              deps,
              { accountId: grant.accountId, workspaceId: grant.workspaceId },
              { "x-check": secret },
              `https://${host}/`,
            )
          )["x-check"] ?? null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    // A vault outage or rate limit (`unavailable`) is retryable, not a refusal.
    if (resolved === null)
      throw lastError instanceof ServiceConnectionCredentialError &&
        lastError.code !== "unavailable"
        ? new WorkspaceArtifactOperationError(
            `A secret the server code lists can't be used with its hosts: ${lastError.message}`,
          )
        : new AppServerChecksUnavailableError(
            "The server code's secrets couldn't be checked. Try again shortly.",
          );
    values.push(resolved);
  }
  const sources =
    modules ??
    (deps.objectStorage
      ? await loadModules(deps.objectStorage, grant.workspaceId, manifest)
      : null);
  if (!sources) return;
  const leaked = values.some(
    (value) => value.length >= 8 && Object.values(sources).some((source) => source.includes(value)),
  );
  if (leaked)
    throw new WorkspaceArtifactOperationError(
      "The server code contains the value of a vault secret it lists. Put the reference in a header instead (write it escaped in the sandbox, with a backslash before the two braces, so it isn't filled in), upload again and publish.",
    );
}

async function resolveSecretHeaders(
  deps: ApiRouteDeps,
  scope: { accountId: string; workspaceId: string },
  headers: Record<string, string>,
  destinationUrl: string,
  app?: { siteId: string; versionId: string },
): Promise<Record<string, string>> {
  return await resolveServiceConnectionHeaders(
    {
      db: deps.db,
      settings: deps.settings,
      providers: (vaultWorkspaceId) =>
        vaultProviderRegistryFor(deps, { workspaceId: vaultWorkspaceId, subjectId: null }),
    },
    {
      // The workspace's own reach (a shared service connection's), never a person's.
      connection: {
        id: null,
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        providerDomain: new URL(destinationUrl).hostname,
      },
      headers,
      serverId: "app_server",
      // The vault's use record names the app and version that sent the secret.
      toolName: app ? `app_server:${app.siteId}:${app.versionId}` : "app_server_publish_check",
      destinationUrl,
    },
  );
}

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

const NOT_PERMITTED =
  "This app's server code uses the workspace's connections, so only members of its workspace who may use them can run it.";

function notPermitted(message = NOT_PERMITTED, details: Record<string, unknown> = {}) {
  return forbidden(message, { ...details, reason: "not_permitted" });
}

/** `user:<subject>` -> subject; a guest or no viewer -> null. */
function viewerSubjectOf(viewerId: string | null | undefined): string | null {
  return viewerId?.startsWith("user:") ? viewerId.slice("user:".length) || null : null;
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

type ServerAuthority = {
  grant: AccessGrant;
  access: SiteDataAccess;
  /** Declared server id -> connector, as granted (`AppServerGrant.toolConnectors`). */
  toolConnectors: Readonly<Record<string, string>>;
};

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
async function serverAuthority(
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

/**
 * A live run's authority and tool inventory, kept for the run's lifetime on
 * the API process that started it, so its calls back to Opengeni don't each
 * rebuild them. Another process rebuilds them once. Each call still checks
 * the version is current and counts against the live run.
 */
type RunState = {
  key: string;
  authority: Promise<ServerAuthority>;
  inventory?: Promise<SiteToolAccountInventory> | undefined;
  /** The run's viewer as a live member (null: not one), checked once per run. */
  viewer?: Promise<AccessGrant | null> | undefined;
  viewerInventory?: Promise<SiteToolAccountInventory> | undefined;
  expiresAt: number;
};
const runStates = new Map<string, RunState>();
const RUN_STATE_MAX = 2_000;

function runStateFor(
  deps: AppServerDeps,
  deployment: AppServerDeployment,
  runId: string,
): RunState {
  const now = Date.now();
  const key = `${deployment.workspaceId}:${deployment.siteId}:${deployment.versionId}:${deployment.manifest?.digest ?? ""}`;
  const existing = runStates.get(runId);
  if (existing && existing.key === key && existing.expiresAt > now) return existing;
  if (runStates.size >= RUN_STATE_MAX)
    for (const [id, state] of runStates) if (state.expiresAt <= now) runStates.delete(id);
  if (runStates.size >= RUN_STATE_MAX) runStates.clear();
  const authority = serverAuthority(deps, deployment);
  // A refusal is not kept: the next call checks again.
  authority.catch(() => runStates.delete(runId));
  const state: RunState = { key, authority, expiresAt: now + APP_SERVER_RUN_TIMEOUT_MS + 10_000 };
  runStates.set(runId, state);
  return state;
}

/**
 * The connectors a version's data may come from: its declared tools' routes
 * (through the app principal's inventory, kept in `cache` for the run) and
 * the vault.
 */
async function toolDataSourcesOf(
  deps: AppServerDeps,
  manifest: AppServerManifest,
  authority: Pick<ServerAuthority, "grant" | "toolConnectors">,
  cache: { inventory?: Promise<SiteToolAccountInventory> | undefined },
): Promise<SiteToolDataSource[]> {
  let inventory: SiteToolAccountInventory | null = null;
  try {
    cache.inventory ??= (deps.appServerToolInventory ?? readSiteToolAccountInventory)(
      deps,
      authority.grant,
    );
    inventory = await cache.inventory;
  } catch {
    cache.inventory = undefined;
  }
  const declared = appServerDeclaredTools(manifest);
  const sources: SiteToolDataSource[] = declared.map((tool) => {
    const canonical =
      inventory?.accounts.find((account) => account.serverId === tool.serverId)
        ?.canonicalServerId ??
      appServerBoundConnector(manifest.accountRoutes, tool.serverId) ??
      authority.toolConnectors[tool.serverId] ??
      tool.serverId;
    try {
      if (!inventory) throw new Error("no inventory");
      const routed = routeAppServerTool(
        inventory,
        declared,
        tool,
        manifest.accountRoutes,
        authority.toolConnectors,
      );
      return { target: "", connector: canonical, route: routed.serverId, shared: true };
    } catch {
      return { target: "", connector: canonical, route: canonical, shared: false };
    }
  });
  if (manifest.secrets.length > 0)
    sources.push({ target: "", connector: "vault", route: "vault", shared: false });
  return sources;
}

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

/**
 * The version of the app's server code a data sync is about to run, and
 * whether its answer may hold data from the workspace's shared accounts
 * (code with tools or vault secrets). That answer is stored like the code's
 * own writes: only into a members-only collection or database, which the
 * store checks in the write's own transaction. Null without server code.
 */
export async function appServerSyncCode(
  deps: AppServerDeps,
  scope: { accountId: string; workspaceId: string },
  siteId: string,
): Promise<{ versionId: string; sharedAccount: boolean } | null> {
  const deployment = await getAppServerDeployment(deps.db, scope.workspaceId, siteId);
  if (!deployment?.manifest) return null;
  return {
    versionId: deployment.versionId,
    sharedAccount: appServerReachesSharedAccounts(deployment.manifest),
  };
}

/** A sync stores nothing from a run of another version than the one it checked. */
export function appServerSyncVersionReplaced(): AppServerError {
  return new AppServerError(
    "conflict",
    "The app's server code changed during this run, so nothing was stored. The next run uses the new code.",
    { reason: "version_replaced" },
  );
}

// --- running ---------------------------------------------------------------------

const moduleCache = new Map<string, string>();
const MODULE_CACHE_MAX_CHARS = 32 * 1024 * 1024;
let moduleCacheChars = 0;

async function loadModules(
  storage: Storage,
  workspaceId: string,
  manifest: AppServerManifest,
): Promise<Record<string, string>> {
  const modules: Record<string, string> = {};
  await Promise.all(
    manifest.files.map(async (file) => {
      const key = appServerObjectKey(workspaceId, file.sha256);
      let source = moduleCache.get(key);
      if (source === undefined) {
        const object = await retryWhileMissing(() => storage.getObjectBytes(key));
        if (!object)
          throw new AppServerError("unavailable", "The app's server code can't be read right now");
        if (sha256(object.bytes) !== file.sha256)
          throw new AppServerError(
            "unavailable",
            "The app's server code doesn't match what was published",
          );
        source = new TextDecoder().decode(object.bytes);
        if (moduleCacheChars + source.length > MODULE_CACHE_MAX_CHARS) {
          moduleCache.clear();
          moduleCacheChars = 0;
        }
        moduleCache.set(key, source);
        moduleCacheChars += source.length;
      }
      modules[file.path] = source;
    }),
  );
  return modules;
}

const TEXT_TYPE =
  /^(?:text\/|application\/(?:json|javascript|xml|[a-z0-9.+-]+\+(?:json|xml))(?:\s*;|$))/iu;
/** Response headers server code may not set for the page. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
]);

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** A run's recorded error when something other than a refusal stopped it before its code ran. */
const APP_SERVER_RUN_COULD_NOT_START = "The app's server code could not run";

function runError(result: AppServerGatewayRunResult | null, fallback: string): string | null {
  if (!result) return fallback;
  if (result.error) return result.error;
  return result.status >= 500 ? `Answered HTTP ${result.status}` : null;
}

function issueText(issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }>) {
  return issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`)
    .join("; ");
}

type AppServerSync = { chainDepth: number; syncRunId?: string };

/**
 * After a gateway that predates leaving the code out (during a rolling
 * upgrade) refused a run without it and then ran it with it, this process
 * sends the code with every run for this long.
 */
export const APP_SERVER_INLINE_CODE_MS = 5 * 60_000;
let inlineCodeUntil = 0;

/** Send the code with every run again from now on in this process (tests). */
export function resetAppServerInlineCode(): void {
  inlineCodeUntil = 0;
}

/**
 * What a gateway's refusal of a run sent without its code means, read from
 * its error body (nothing ran in either case): `code_required`, 409 from a
 * gateway that doesn't hold the code; `legacy`, 400 `invalid_request` from a
 * gateway that predates leaving it out, which checks the request before it
 * runs anything. Anything else is the gateway's own failure: no retry.
 */
export async function appServerGatewayAsksForCode(
  response: Response,
): Promise<"code_required" | "legacy" | null> {
  if (response.status !== 409 && response.status !== 400) return null;
  let code: unknown = null;
  try {
    const body = await readResponseBodyBounded(response, 16 * 1024, "App gateway refusal");
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { error?: { code?: unknown } };
    code = parsed?.error?.code ?? null;
  } catch {
    code = null;
  }
  if (response.status === 409 && code === APP_SERVER_CODE_REQUIRED_CODE) return "code_required";
  if (response.status === 400 && code === "invalid_request") return "legacy";
  return null;
}

export type AppServerRunInput = {
  scope: { accountId: string; workspaceId: string };
  siteId: string;
  viewer: AppServerViewer | null;
  trigger: AppServerTrigger;
  request: unknown;
  /** The automation chain depth of the sync run that started it, carried by its writes. */
  chainDepth?: number;
  syncRunId?: string;
};

/**
 * Run one request through the app's current server code and record the run.
 * The caller has already checked that the viewer may open the app.
 */
export async function runAppServer(
  deps: AppServerDeps,
  input: AppServerRunInput,
): Promise<AppServerFetchResponse> {
  const parsed = AppServerFetchRequest.safeParse(input.request ?? {});
  if (!parsed.success) throw invalid(issueText(parsed.error.issues));
  const request = parsed.data;
  const deployment = await getAppServerDeployment(deps.db, input.scope.workspaceId, input.siteId);
  if (!deployment?.manifest)
    throw new AppServerError("not_found", "This app has no server code", {
      reason: "no_server_code",
    });
  if (deployment.status !== "active") throw forbidden("This app is archived");
  const gateway = siteSqlGatewayConfig(deps.settings);
  const storage = deps.objectStorage;
  if (!appServerAvailable(deps.settings) || !gateway || !storage)
    throw new AppServerError("unavailable", "App server code is not available on this deployment", {
      reason: "app_server_unavailable",
    });
  const body =
    request.bodyBase64 != null
      ? Buffer.from(request.bodyBase64, "base64")
      : Buffer.from(request.body ?? "", "utf8");
  if (body.byteLength > APP_SERVER_REQUEST_BODY_MAX_BYTES)
    throw invalid(`The request body is over ${APP_SERVER_REQUEST_BODY_MAX_BYTES / 1024 / 1024} MB`);
  const manifest = deployment.manifest;
  // Checked here from the verified viewer, whatever the code does with env.viewer.
  if (appServerReachesSharedAccounts(manifest)) {
    const subjectId = input.viewer?.kind === "guest" ? null : viewerSubjectOf(input.viewer?.id);
    const member = subjectId ? await liveMemberGrant(deps, input.scope, subjectId) : null;
    if (!member) throw notPermitted();
  }
  const runId = crypto.randomUUID();
  const syncIdentity =
    input.trigger === "sync" && input.syncRunId ? { syncRunId: input.syncRunId } : {};
  const startedAt = Date.now();
  const started = await startAppServerRun(
    deps.db,
    input.scope,
    {
      id: runId,
      ...syncIdentity,
      siteId: input.siteId,
      versionId: deployment.versionId,
      trigger: input.trigger,
      target: `${request.method} ${request.path}`,
      viewerSubjectId: input.viewer?.id ?? null,
    },
    {
      perApp: APP_SERVER_RUNS_PER_MINUTE,
      perViewer: APP_SERVER_RUNS_PER_VIEWER_PER_MINUTE,
      perGuests: APP_SERVER_GUEST_RUNS_PER_MINUTE,
    },
  );
  if (started !== "started")
    throw new AppServerError(
      "rate_limited",
      started === "app_limit"
        ? `This app's server code runs at most ${APP_SERVER_RUNS_PER_MINUTE} times a minute. Try again shortly.`
        : started === "guest_limit"
          ? `Visitors can run this app's server code at most ${APP_SERVER_GUEST_RUNS_PER_MINUTE} times a minute. Try again shortly.`
          : `One person can run this app's server code at most ${APP_SERVER_RUNS_PER_VIEWER_PER_MINUTE} times a minute. Try again shortly.`,
      { reason: started },
    );
  let result: AppServerGatewayRunResult | null = null;
  let failure = "The app's server code could not be reached";
  let refusal: unknown = null;
  // How long the code may have run, which server_run_ms meters: from the
  // dispatch the gateway ran to its answer, or to the deadline. A run refused
  // or failed before the gateway ran it (authority, reading the code, a
  // gateway that asked for its code or answered an error) meters nothing;
  // the run's own duration still records the whole time.
  let ranMs = 0;
  try {
    // Ungranted code that can't be granted stops before it runs, not only its calls back.
    await runStateFor(deps, deployment, runId).authority;
    const token = mintAppServerRunToken(deps.settings.sitesGatewaySecret!, {
      runId,
      accountId: input.scope.accountId,
      workspaceId: input.scope.workspaceId,
      siteId: input.siteId,
      versionId: deployment.versionId,
      expiresAt: startedAt + APP_SERVER_RUN_TIMEOUT_MS + 5_000,
      ...(input.chainDepth === undefined ? {} : { chainDepth: input.chainDepth }),
    });
    const headers = Object.entries(request.headers ?? {})
      .filter(([name]) => !/^(?:host|cookie|authorization|content-length|x-opengeni-)/iu.test(name))
      .map(([name, value]) => [name.toLowerCase(), value] as [string, string]);
    const payload: AppServerGatewayRunRequest = {
      requestId: crypto.randomUUID(),
      versionId: deployment.versionId,
      digest: manifest.digest,
      main: manifest.main,
      context: {
        runId,
        ...syncIdentity,
        appId: input.siteId,
        versionId: deployment.versionId,
        trigger: input.trigger,
        viewer: input.viewer,
        token,
        hostCallLimit: APP_SERVER_HOST_CALLS_PER_RUN,
        logLimit: APP_SERVER_LOG_MAX_CHARS,
      },
      request: { method: request.method, path: request.path, headers, bodyBase64: base64(body) },
      limits: {
        timeoutMs: APP_SERVER_RUN_TIMEOUT_MS,
        cpuMs: APP_SERVER_CPU_MS,
        responseBytes: APP_SERVER_RESPONSE_BODY_MAX_BYTES,
      },
    };
    /** The code, path -> UTF-8 source in base64, read only when the gateway needs it. */
    const encodedModules = async () =>
      Object.fromEntries(
        Object.entries(await loadModules(storage, input.scope.workspaceId, manifest)).map(
          ([path, source]) => [path, Buffer.from(source, "utf8").toString("base64")],
        ),
      );
    const signal = AbortSignal.timeout(APP_SERVER_RUN_TIMEOUT_MS + 5_000);
    const send = async (modules: Record<string, string> | undefined) => {
      const json = JSON.stringify(modules ? { ...payload, modules } : payload);
      const signed = signGatewayInternalRequest(gateway, appServerInternalPath(input.siteId), json);
      return await (deps.appServerGatewayFetch ?? fetch)(signed.url, {
        method: "POST",
        headers: signed.headers,
        body: json,
        redirect: "manual",
        signal,
      });
    };
    // The code goes along only when the gateway doesn't hold it (see
    // appServerGatewayAsksForCode): the gateway runs nothing and answers 409
    // `code_required`, or 400 `invalid_request` from a gateway that predates
    // leaving it out.
    const inline = Date.now() < inlineCodeUntil ? await encodedModules() : undefined;
    let dispatchedAt = Date.now();
    try {
      let response = await send(inline);
      let retried: "code_required" | "legacy" | null = null;
      if (!inline) {
        const asked = response.status === 409 || response.status === 400 ? response.clone() : null;
        retried = asked ? await appServerGatewayAsksForCode(asked) : null;
        if (retried) {
          await response.body?.cancel();
          const modules = await encodedModules();
          dispatchedAt = Date.now();
          response = await send(modules);
        }
      }
      // Only a gateway that then ran it with the code predates leaving it out.
      if (retried === "legacy" && response.ok)
        inlineCodeUntil = Date.now() + APP_SERVER_INLINE_CODE_MS;
      if (response.ok) {
        // Bounded: the isolate's own limits are advisory, since the app's code runs there.
        const bytes = await readResponseBodyBounded(
          response,
          APP_SERVER_GATEWAY_RESULT_MAX_BYTES,
          "App server run result",
        );
        ranMs = Date.now() - dispatchedAt;
        result = parseGatewayResult(bytes);
        if (!result) failure = "The app's server code answered too much or something unreadable";
      } else {
        await response.body?.cancel();
        failure =
          response.status === 404
            ? "App server code is not set up on this deployment's app gateway"
            : `The app gateway answered HTTP ${response.status}`;
      }
    } catch (error) {
      // The code couldn't be read: a refusal of the run, not a gateway failure.
      if (error instanceof AppServerError) throw error;
      if (error instanceof DOMException && error.name === "TimeoutError") {
        // The code may have run until the deadline.
        ranMs = Date.now() - dispatchedAt;
        failure = "The app's server code did not answer in time";
      } else if (error instanceof ResponseBodyLimitError) {
        ranMs = Date.now() - dispatchedAt;
        failure = "The app's server code answered more than it may";
      }
    }
  } catch (error) {
    refusal = error;
    // A refusal's own message is meant for the app's managers. Any other
    // failure (a database or storage error) quotes internals, such as a
    // query's SQL and values, so the run keeps a plain message and the cause
    // goes to the server log, scrubbed.
    if (error instanceof AppServerError || error instanceof SiteDataError) failure = error.message;
    else {
      failure = APP_SERVER_RUN_COULD_NOT_START;
      console.warn("[app-server] a run could not start", {
        runId,
        siteId: input.siteId,
        ...errorCauseAttributes(error),
        message: errorCauseMessage(error),
      });
    }
  }
  const error = runError(result, failure);
  try {
    await finishAppServerRun(
      deps.db,
      input.scope,
      {
        id: runId,
        siteId: input.siteId,
        status: error ? "error" : "ok",
        httpStatus: result?.status ?? null,
        durationMs: Date.now() - startedAt,
        ranMs,
        error,
        logs: result?.logs ?? "",
      },
      APP_SERVER_RUNS_KEPT_DAYS,
    );
  } catch (recordError) {
    // The driver's message quotes the statement's values (the app's logs).
    console.warn("[app-server] could not record a run", {
      siteId: input.siteId,
      ...errorCauseAttributes(recordError),
      message: errorCauseMessage(recordError),
    });
  } finally {
    runStates.delete(runId);
  }
  if (refusal) {
    if (refusal instanceof AppServerError)
      throw new AppServerError(refusal.code, refusal.message, { ...refusal.details, runId });
    throw refusal;
  }
  if (!result) throw new AppServerError("unavailable", failure, { runId, retryable: true });
  const responseHeaders: Record<string, string> = {};
  for (const [name, value] of result.headers) {
    const lower = name.toLowerCase();
    if (!DROPPED_RESPONSE_HEADERS.has(lower)) responseHeaders[lower] = value;
  }
  const bytes = Buffer.from(result.bodyBase64, "base64");
  const contentType = responseHeaders["content-type"] ?? "";
  let text: string | null = null;
  if (TEXT_TYPE.test(contentType) || (!contentType && bytes.byteLength === 0)) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = null;
    }
  }
  return {
    status: result.status,
    headers: responseHeaders,
    body: text ?? bytes.toString("base64"),
    bodyEncoding: text === null ? "base64" : "utf8",
    runId,
  };
}

/** The gateway's run result, shape-checked; null when it isn't one. */
function parseGatewayResult(bytes: Uint8Array): AppServerGatewayRunResult | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const result = value as Partial<AppServerGatewayRunResult>;
  if (
    !Number.isInteger(result.status) ||
    (result.status as number) < 100 ||
    (result.status as number) > 599 ||
    !Array.isArray(result.headers) ||
    !result.headers.every(
      (header) =>
        Array.isArray(header) &&
        header.length === 2 &&
        typeof header[0] === "string" &&
        typeof header[1] === "string",
    ) ||
    typeof result.bodyBase64 !== "string" ||
    Buffer.byteLength(result.bodyBase64, "base64") > APP_SERVER_RESPONSE_BODY_MAX_BYTES + 3
  )
    return null;
  return {
    status: result.status!,
    headers: result.headers,
    bodyBase64: result.bodyBase64,
    logs: typeof result.logs === "string" ? result.logs.slice(0, APP_SERVER_LOG_MAX_CHARS) : "",
    error: typeof result.error === "string" ? result.error.slice(0, 2000) : null,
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

/**
 * The person a grant acts for, as app data resolves it: its own subject, or
 * for an agent the person behind its live turn. Null for a turn without a
 * person (a schedule, a key).
 */
export async function appServerActingSubject(
  deps: Pick<ApiRouteDeps, "db">,
  grant: AccessGrant,
): Promise<string | null> {
  return await siteViewerForGrant(deps.db, grant).then(
    (viewer) => viewer.subjectId,
    () => null,
  );
}

const ACCOUNT_ALIAS = /_([0-9a-f]{6})$/u;
/** An account route id: it may be shared with others even when the publisher can't see it. */
const ACCOUNT_ROUTE = /^account-[0-9a-f]{64}$/u;

/** Whether a server id is an account route (`account-<64 hex>`): one workspace's own connection. */
export function isAppServerAccountRoute(serverId: string): boolean {
  return ACCOUNT_ROUTE.test(serverId);
}
const connectorSlug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");

/** The shared account route an unknown declared server most likely means, if one. */
function sharedRouteFor(inventory: SiteToolAccountInventory, serverId: string): string | undefined {
  const shared = inventory.accounts.filter((account) => account.shared === true);
  const hex = ACCOUNT_ALIAS.exec(serverId)?.[1];
  const byAlias = hex
    ? shared.filter((account) => account.serverId.startsWith(`account-${hex}`))
    : [];
  if (byAlias.length === 1) return byAlias[0]!.serverId;
  const slug = connectorSlug(serverId.replace(ACCOUNT_ALIAS, ""));
  const byConnector = shared.filter((account) => connectorSlug(account.connector) === slug);
  return byConnector.length === 1 ? byConnector[0]!.serverId : undefined;
}

/**
 * The live member an app package's server code would run as here (its runs
 * need one, `serverAuthority`): the installing person, or the person behind
 * an agent's turn. Null for a caller without a person (a workspace API key,
 * a turn without a person) or one who isn't a live member. Membership that
 * can't be read is retryable.
 */
export async function appServerPackageDeployer(
  deps: ApiRouteDeps,
  grant: AccessGrant,
): Promise<AccessGrant | null> {
  const person = await appServerActingSubject(deps, grant);
  if (!person) return null;
  return await liveMemberGrant(
    deps,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    person,
  ).catch((error: unknown) => {
    throw new AppServerChecksUnavailableError(
      "The server code's publisher couldn't be checked. Try again shortly.",
      { cause: error },
    );
  });
}

/** A deployer's tool inventory, as the code's runs read it; unreadable is retryable. */
export async function appServerPackageInventory(
  deps: ApiRouteDeps,
  member: AccessGrant,
): Promise<SiteToolAccountInventory> {
  return await memberToolInventory(deps, member).catch((error: unknown) => {
    throw new AppServerChecksUnavailableError(
      "The server code's tools couldn't be checked. Try again shortly.",
      { cause: error },
    );
  });
}

/**
 * Refuse a publish whose server code names a tool that doesn't exist here
 * (for example the model-facing name `linear_4f9650` instead of the tool's
 * identity), so it fails now with the exact id to use, not later on every
 * run. Judged by the publishing person's own tools, as the runs will be;
 * an account route id they can't see (one shared with a group they aren't
 * in) and an unreadable inventory let the publish go ahead, and runs check
 * as usual.
 */
async function requireAppServerToolsKnown(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  manifest: AppServerManifest,
  /**
   * An app package's code: account routes must route here too, every
   * routing refusal (no shared account, a tool that acts as a person) is
   * reported, and an inventory that can't be read is retryable rather than
   * taken as verified.
   */
  strict = false,
): Promise<void> {
  const declared = appServerDeclaredTools(manifest);
  if (declared.length === 0) return;
  const person = await appServerActingSubject(deps, grant);
  const unreadable = (error: unknown): never => {
    throw new AppServerChecksUnavailableError(
      "The server code's tools couldn't be checked. Try again shortly.",
      { cause: error },
    );
  };
  const member = person
    ? await liveMemberGrant(
        deps,
        { accountId: grant.accountId, workspaceId: grant.workspaceId },
        person,
      ).catch((error: unknown) => (strict ? unreadable(error) : null))
    : null;
  if (!member) return;
  const inventory = await memberToolInventory(deps, member).catch((error: unknown) =>
    strict ? unreadable(error) : null,
  );
  if (!inventory) return;
  const unknown: ToolGatewayIdentity[] = [];
  const refused: string[] = [];
  for (const tool of declared) {
    if (!strict && ACCOUNT_ROUTE.test(tool.serverId)) continue;
    try {
      routeAppServerTool(inventory, declared, tool, manifest.accountRoutes);
    } catch (error) {
      if (!(error instanceof AppServerError)) {
        if (strict) unreadable(error);
        continue;
      }
      if (error.details["reason"] === "tool_unavailable") unknown.push(tool);
      else if (strict) refused.push(`${tool.serverId}/${tool.toolName}: ${error.message}`);
    }
  }
  if (refused.length > 0)
    throw new WorkspaceArtifactOperationError(
      `The server code can't call these tools here: ${refused.join(" ")}`,
    );
  if (unknown.length === 0) return;
  const named = unknown.map((tool) => {
    if (ACCOUNT_ROUTE.test(tool.serverId))
      return `${tool.serverId}/${tool.toolName} (an account route from the workspace the code was made in)`;
    const route = sharedRouteFor(inventory, tool.serverId);
    return route
      ? `${tool.serverId}/${tool.toolName} (use ${route}/${tool.toolName})`
      : `${tool.serverId}/${tool.toolName}`;
  });
  throw new WorkspaceArtifactOperationError(
    `The server code names tools that aren't available to you here: ${named.join(", ")}. Name each tool by its identity, serverId/toolName as \`ogtool show <path>\` lists it, in both the bundle's tools and env.tools.call, then upload again and publish.`,
  );
}

/**
 * Someone who may open the app calls its server code: a member in the
 * console (or their agent), or a published app's viewer. A Site frame may
 * call only its own app. Only who they are reaches the code.
 */
export async function runAppServerAs(
  deps: AppServerDeps,
  authority: SiteDataAuthority,
  siteId: string,
  request: unknown,
  options: { frameSiteId?: string | null; viewer?: AppServerViewer | null } = {},
): Promise<AppServerFetchResponse> {
  let access: SiteDataAccess;
  try {
    access = await resolveSiteDataAccess(
      deps,
      authority,
      siteId,
      options.frameSiteId === undefined ? {} : { frameSiteId: options.frameSiteId },
    );
  } catch (error) {
    if (error instanceof SiteDataError)
      throw new AppServerError(
        error.code === "not_found" ? "not_found" : "forbidden",
        error.message,
      );
    throw error;
  }
  const viewer =
    options.viewer !== undefined
      ? options.viewer
      : (authority as { kind?: unknown }).kind === "published_viewer"
        ? null
        : await appServerViewerForGrant(deps, authority as AccessGrant);
  return await runAppServer(deps, {
    scope: { accountId: access.caller.accountId, workspaceId: access.caller.workspaceId },
    siteId: access.site.id,
    viewer,
    trigger: "request",
    request,
  });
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

const sameTool = (left: ToolGatewayIdentity, right: ToolGatewayIdentity) =>
  left.serverId === right.serverId && left.toolName === right.toolName;

function toolNotDeclared(tool: ToolGatewayIdentity): AppServerError {
  return forbidden(
    `The server code doesn't declare ${tool.serverId}/${tool.toolName}. Add it to the server bundle's tools and publish again.`,
    { reason: "tool_not_declared" },
  );
}

/** The tools a version's server code declares, as identities. */
export function appServerDeclaredTools(
  manifest: Pick<AppServerManifest, "tools">,
): ToolGatewayIdentity[] {
  return (manifest.tools ?? []).flatMap((reference) => {
    const at = reference.indexOf("/");
    return at > 0 ? [{ serverId: reference.slice(0, at), toolName: reference.slice(at + 1) }] : [];
  });
}

/**
 * The identity a tool call from server code runs: only tools the server
 * manifest declares, and only on a workspace-shared account of their
 * connector, or on a server configured for the whole workspace with no
 * connection at all. Never a person's own connection: not a personal
 * account route, not a host-authority connection, not a server someone
 * enabled from the catalog (it may carry their credentials).
 */
export function routeAppServerTool(
  inventory: SiteToolAccountInventory,
  declared: readonly ToolGatewayIdentity[],
  tool: ToolGatewayIdentity,
  /** The version's `accountRoutes`: another workspace's routes and their connectors here. */
  accountRoutes?: Readonly<Record<string, string>>,
  /** Declared server id -> connector, as the version was granted (`AppServerGrant`). */
  toolConnectors: Readonly<Record<string, string>> = {},
): ToolGatewayIdentity {
  const viaConnector = (canonicalServerId: string): ToolGatewayIdentity => {
    const [shared] = inventory.accounts
      .filter(
        (account) => account.canonicalServerId === canonicalServerId && account.shared === true,
      )
      .sort((left, right) => left.serverId.localeCompare(right.serverId));
    if (shared) return { serverId: shared.serverId, toolName: tool.toolName };
    const name = inventory.canonical.get(canonicalServerId)?.name ?? "this tool's connector";
    // Your GitHub is only ever a person's own account, never shared.
    if (canonicalServerId === PERSONAL_GITHUB_TOOLS_SERVER_ID)
      throw forbidden(
        `Server code can't use ${name}: it runs only on each person's own GitHub account. Call it from the app's page instead.`,
        { reason: "tool_acts_as_person", connector: name },
      );
    throw forbidden(
      `Server code uses only the workspace's shared accounts, and no shared ${name} account is connected. A workspace admin can connect one and share it with the workspace.`,
      { reason: "shared_account_required", connector: name },
    );
  };
  const declares = (identity: ToolGatewayIdentity) =>
    declared.some((item) => sameTool(item, identity));
  const own = inventory.accounts.find((account) => account.serverId === tool.serverId);
  if (own) {
    const canonical = { serverId: own.canonicalServerId, toolName: tool.toolName };
    if (!declares(tool) && !declares(canonical)) throw toolNotDeclared(tool);
    // A shared account route runs as itself; a personal one goes to the shared account.
    return own.shared === true ? tool : viaConnector(own.canonicalServerId);
  }
  if (!declares(tool)) throw toolNotDeclared(tool);
  if (inventory.canonical.has(tool.serverId)) return viaConnector(tool.serverId);
  if (inventory.plain.has(tool.serverId)) {
    const server = inventory.servers?.get(tool.serverId);
    if (
      FIRST_PARTY_SERVERS.has(tool.serverId) ||
      !server?.url ||
      server.connectionRef !== undefined ||
      inventory.capabilityServers?.has(tool.serverId) !== false
    )
      throw forbidden(
        `Server code can't call ${tool.serverId} tools: they may act as a person. It calls connectors on shared accounts, and servers the workspace configures without accounts.`,
        { reason: "tool_acts_as_person" },
      );
    return tool;
  }
  // Another workspace's account route, installed with its connector here: through that connector.
  const bound = appServerBoundConnector(accountRoutes, tool.serverId);
  if (bound !== undefined && inventory.canonical.has(bound)) return viaConnector(bound);
  // The granting person's own account route: through its connector's shared account.
  const granted = toolConnectors[tool.serverId];
  if (granted) return viaConnector(granted);
  // Another member's account route: through the connector the version declares for the same tool.
  const candidates = declared.filter(
    (item) => item.toolName === tool.toolName && inventory.canonical.has(item.serverId),
  );
  if (bound === undefined && candidates.length === 1) return viaConnector(candidates[0]!.serverId);
  throw forbidden("This tool isn't available to the app's server code here.", {
    reason: "tool_unavailable",
  });
}

/** The connector a version's `accountRoutes` names for a route, if it names one. */
export function appServerBoundConnector(
  accountRoutes: Readonly<Record<string, string>> | undefined,
  serverId: string,
): string | undefined {
  return accountRoutes && Object.hasOwn(accountRoutes, serverId)
    ? accountRoutes[serverId]
    : undefined;
}

/**
 * The connector each declared account route that isn't one of the deployer's
 * accounts here (one of the workspace an app package was made in) runs on
 * here: the one connector the code declares the same tool for, as
 * `routeAppServerTool` pairs it. A route whose tools pair with no connector,
 * or not all with the same one, gets none (the package check then reports
 * it). Stored on the installed version as its `accountRoutes`, so later runs
 * and exports keep that connector without touching the code.
 */
export function appServerAccountRouteBindings(
  inventory: Pick<SiteToolAccountInventory, "accounts" | "canonical">,
  declared: readonly ToolGatewayIdentity[],
): Record<string, string> {
  const own = new Set(inventory.accounts.map((account) => account.serverId));
  const connectors = new Map<string, string | null>();
  for (const tool of declared) {
    if (!ACCOUNT_ROUTE.test(tool.serverId) || own.has(tool.serverId)) continue;
    const candidates = declared.filter(
      (item) => item.toolName === tool.toolName && inventory.canonical.has(item.serverId),
    );
    const connector = candidates.length === 1 ? candidates[0]!.serverId : null;
    const before = connectors.get(tool.serverId);
    connectors.set(tool.serverId, before === undefined || before === connector ? connector : null);
  }
  return Object.fromEntries(
    [...connectors].flatMap(([route, connector]) => (connector ? [[route, connector]] : [])),
  );
}

/**
 * Whether a viewer may use the routed identity themselves: the same shared
 * account route is in their own tool inventory (the connection reaches them
 * as it would in their chats), or the account-less server is configured for
 * them.
 */
export function appServerViewerMayUse(
  viewerInventory: SiteToolAccountInventory,
  identity: ToolGatewayIdentity,
): boolean {
  if (
    viewerInventory.accounts.some(
      (account) => account.serverId === identity.serverId && account.shared === true,
    )
  )
    return true;
  return (
    viewerInventory.plain.has(identity.serverId) &&
    !viewerInventory.canonical.has(identity.serverId)
  );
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

// --- status and runs (managers) ------------------------------------------------

async function managerScope(deps: AppServerDeps, grant: AccessGrant, siteId: string) {
  let access: SiteDataAccess;
  try {
    access = await resolveSiteDataAccess(deps, grant, siteId, { management: true });
  } catch (error) {
    if (error instanceof SiteDataError)
      throw new AppServerError(
        error.code === "not_found" ? "not_found" : "forbidden",
        error.code === "not_found"
          ? error.message
          : "Only the app's managers can see its server code",
      );
    throw error;
  }
  return { access, scope: { accountId: grant.accountId, workspaceId: grant.workspaceId } };
}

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

/**
 * A manager (or their agent) tries the app's server code: a recorded `manual`
 * run as themselves; `sync` when the manager's data sync runs it.
 */
export async function testAppServer(
  deps: AppServerDeps,
  grant: AccessGrant,
  siteId: string,
  request: unknown,
  sync?: AppServerSync,
): Promise<AppServerFetchResponse> {
  const { access, scope } = await managerScope(deps, grant, siteId);
  // An agent runs it as the person whose turn it is (its own subject is never a member).
  const person = access.subjectId;
  return await runAppServer(deps, {
    scope,
    siteId: access.site.id,
    viewer: person ? await appServerViewerForGrant(deps, grant, person) : null,
    trigger: sync ? "sync" : "manual",
    request,
    ...(sync ? { chainDepth: sync.chainDepth } : {}),
    ...(sync?.syncRunId ? { syncRunId: sync.syncRunId } : {}),
  });
}

/** The most response body `app_server_run` hands back; the page gets all of it. */
const RUN_BODY_PREVIEW_CHARS = 16_000;

/**
 * `app_server_run`'s answer: the response (body cut to 16,000 characters for
 * the agent), the run's logs and error. A data sync (`sync`) gets the whole
 * body, and the version that ran.
 */
export async function appServerRunAnswer(
  deps: AppServerDeps,
  grant: AccessGrant,
  siteId: string,
  request: unknown,
  sync?: AppServerSync,
) {
  const response = await testAppServer(deps, grant, siteId, request, sync);
  const run = await appServerRun(deps, grant, siteId, response.runId);
  const cut = !sync && response.body.length > RUN_BODY_PREVIEW_CHARS;
  return {
    response: {
      ...response,
      body: cut ? response.body.slice(0, RUN_BODY_PREVIEW_CHARS) : response.body,
      ...(cut ? { bodyTruncated: true, bodyLength: response.body.length } : {}),
    },
    logs: run?.logs ?? "",
    error: run?.error ?? null,
    durationMs: run?.durationMs ?? null,
    ...(sync ? { versionId: run?.versionId ?? null } : {}),
  };
}
