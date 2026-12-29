import {
  APP_SERVER_CODE_REQUIRED_CODE,
  APP_SERVER_CPU_MS,
  APP_SERVER_GATEWAY_RESULT_MAX_BYTES,
  APP_SERVER_GUEST_RUNS_PER_MINUTE,
  APP_SERVER_HOST_CALLS_PER_RUN,
  APP_SERVER_LOG_MAX_CHARS,
  APP_SERVER_REQUEST_BODY_MAX_BYTES,
  APP_SERVER_RESPONSE_BODY_MAX_BYTES,
  APP_SERVER_RUNS_KEPT_DAYS,
  APP_SERVER_RUNS_PER_MINUTE,
  APP_SERVER_RUNS_PER_VIEWER_PER_MINUTE,
  APP_SERVER_RUN_TIMEOUT_MS,
  type AccessGrant,
  AppServerFetchRequest,
  type AppServerFetchResponse,
  type AppServerGatewayRunRequest,
  type AppServerGatewayRunResult,
  type AppServerManifest,
  type AppServerTrigger,
  type AppServerViewer,
  appServerInternalPath,
} from "@opengeni/contracts";
import {
  type AppServerDeployment,
  SiteDataError,
  finishAppServerRun,
  getAppServerDeployment,
  startAppServerRun,
} from "@opengeni/db";
import { ResponseBodyLimitError, readResponseBodyBounded } from "@opengeni/network";
import { errorCauseAttributes, errorCauseMessage } from "@opengeni/observability";
import {
  type SiteDataAccess,
  type SiteDataAuthority,
  resolveSiteDataAccess,
} from "../site-data/service";
import { signGatewayInternalRequest, siteSqlGatewayConfig } from "../site-sql/gateway";
import { type SiteToolDataSource, liveMemberGrant } from "../site-tool-data";
import { type SiteToolAccountInventory, readSiteToolAccountInventory } from "../site-tool-routing";
import {
  appServerReachesSharedAccounts,
  appServerViewerForGrant,
  serverAuthority,
} from "./authority";
import {
  type AppServerDeps,
  AppServerError,
  type ServerAuthority,
  forbidden,
  invalid,
  issueText,
  managerScope,
  notPermitted,
  viewerSubjectOf,
} from "./context";
import { base64, loadModules } from "./modules";
import { appServerAvailable } from "./publish";
import { appServerRun } from "./run-history";
import { mintAppServerRunToken } from "./token";
import { appServerBoundConnector, appServerDeclaredTools, routeAppServerTool } from "./tool-routes";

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

export function runStateFor(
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
export async function toolDataSourcesOf(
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

/** A run's recorded error when something other than a refusal stopped it before its code ran. */
const APP_SERVER_RUN_COULD_NOT_START = "The app's server code could not run";

function runError(result: AppServerGatewayRunResult | null, fallback: string): string | null {
  if (!result) return fallback;
  if (result.error) return result.error;
  return result.status >= 500 ? `Answered HTTP ${result.status}` : null;
}

type AppServerSync = { chainDepth: number; syncRunId?: string; limitedCredential?: boolean };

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
  /** A credential limited to selected workspaces started it; its writes carry that. */
  limitedCredential?: boolean | undefined;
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
      limitedCredential: input.limitedCredential,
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
    limitedCredential: access.caller.limitedCredential,
  });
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
    limitedCredential: access.caller.limitedCredential === true || sync?.limitedCredential === true,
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
