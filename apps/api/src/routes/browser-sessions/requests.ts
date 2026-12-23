import {
  type EnvironmentsEncryptionKeyring,
  environmentsEncryptionKeyring,
  resolveFirstPartyDelegationSecret,
  sandboxComputePolicy,
  sandboxWarmRateMicrosPerSecond,
} from "@opengeni/config";
import {
  type AccessGrant,
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  type BrowserRevisionMaterialization as BrowserRevisionMaterializationValue,
  type BrowserSession as BrowserSessionValue,
  InteractionActor,
  type InteractionPlacement,
  type Session,
  type SessionAuthorizationOperation,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type ResolvedSessionAuthorization,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  requireSessionAuthorization,
  resolveSessionSandboxRuntime,
} from "@opengeni/core";
import {
  BrowserIdentityStateError,
  type BrowserSessionControlRecord,
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  type LeaseSnapshot,
  acquireLease,
  dispatchBrowserSessionOperation,
  getBrowserSessionControlRecord,
  getSession,
  releaseLeaseHolder,
} from "@opengeni/db";
import {
  BrowserControlClient,
  type BrowserControlPlacementSession,
  BrowserControlRequestError,
  BrowserControlServerError,
  BrowserControlServerUnsupportedError,
  BrowserControlUnsupportedError,
  type ControllerRequestTracker,
  type PlacementBrowserStateCaptureReceipt,
  type PlacementBrowserTransport,
  type RestorePlacementBrowserStateInput,
  ensureDisplayStack,
  provisionBrowserControlClient,
  renewSandboxProviderExpiration,
} from "@opengeni/runtime/sandbox";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { deriveBrowserControllerAdminToken } from "../../browser-controller-authority";
import { ephemeralBrowserPartition } from "../../browser-ephemeral";
import { browserStateArtifactAad, unwrapBrowserStateDataKey } from "../../browser-state-authority";
import {
  agentCallerSessionId,
  connectedInteractionRouteSession,
} from "../../connected-interaction-route";
import { ApiHttpError } from "../../http/api-error";
import { validateInteractionRequestOrigin } from "../../http/cors";
import {
  legacyInteractionCapacityError,
  legacyInteractionCapacityFailure,
} from "../../http/interaction-control-error";
import { parseRequestBody } from "../../http/request-body";
import { directOperationDeadlineExtender } from "../../sandbox/channel-a/direct-operation-budget";
import {
  sandboxActingPerson,
  sandboxComputeRefusal,
  sandboxComputeStandingFallbackObserver,
} from "../../sandbox/compute-bounds";

export const BROWSER_DRIVER_ID = "opengeni.cdp.v1";

export const BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS = 20 * 60;

export const BROWSER_STATE_UPLOAD_CLEANUP_GRACE_MS = 24 * 60 * 60 * 1_000;

export type BrowserPlacement = {
  placement: InteractionPlacement;
  controllerHostSandboxGroupId: string | null;
  placementInstanceId: string;
  session: BrowserControlPlacementSession;
  lease: LeaseSnapshot | null;
  transport: PlacementBrowserTransport;
  /** Where an attached device's Chrome profile is stored: its machine's
   *  enrollment workspace, which can be another workspace. */
  attachedDeviceWorkspaceId?: string;
  /** Keep the API-direct request that reached this placement alive for a
   *  bounded step longer than its remaining time (a browser state transfer). */
  extendDeadline?: (minimumRemainingMs: number) => void;
  /** Run each controller request under the API-direct request that reached
   *  this placement (`ChannelAHandle.trackControllerRequest`). */
  trackControllerRequest?: ControllerRequestTracker;
};

/**
 * Whom a renewal reaches a browser's controller as. It has no request grant:
 * the control plane sends it, as the person who most recently started a turn
 * of the session holding the browser (null when no person did), with that
 * person's own access to their machines and attached browsers. A hold only
 * keeps what already runs, so this is the `browser.hold` operation's
 * explicit exception (see `ChannelAOperation`).
 */
export type BrowserHoldCaller = {
  hold: "browser.hold";
  accountId: string;
  subjectId: string | null;
};

export function sourcePlacementElsewhereApiError(
  interactionResource: "browser_session",
  connectedSandboxId: string,
): ApiHttpError {
  return new ApiHttpError(409, {
    code: "conflict",
    message: `This browser runs on Connected Machine ${connectedSandboxId}, and this task now runs on another machine. It is kept running there: move this task back to that machine to use it, or open a browser here.`,
    retryable: false,
    outcomeUnknown: false,
    details: {
      interactionResource,
      interactionFailureCode: "source_placement_elsewhere",
      connectedSandboxId,
    },
  });
}

export function browserRuntimeTransport(
  session: BrowserSessionValue,
  transport: PlacementBrowserTransport,
  placementInstanceId?: string,
  rootSecret?: string,
): PlacementBrowserTransport {
  if (browserSessionStorageMode(session) === "ephemeral_context") {
    if (transport.kind !== "managed" || !placementInstanceId || !rootSecret) {
      throw new BrowserControlUnsupportedError(
        "Ephemeral contexts cannot recover or change their placement",
      );
    }
    return {
      kind: "managed",
      engine: "chromium",
      ephemeralPartition: ephemeralBrowserPartition(session, placementInstanceId, rootSecret),
    };
  }
  if (transport.kind !== "managed") return transport;
  return {
    kind: "managed",
    engine: session.engine === "lightpanda" ? "lightpanda" : "chromium",
  };
}

export async function ensureHeadedBrowserDisplayStack(
  session: BrowserControlPlacementSession,
  headless: boolean,
  linkedComputer: boolean,
): Promise<void> {
  if (
    !browserNeedsStandaloneDisplayStack({
      headless,
      linkedComputer,
      nativeBrowserControl: typeof session.ensureBrowserControl === "function",
    })
  )
    return;
  if (typeof session.exec !== "function" && typeof session.execCommand !== "function") return;
  await ensureDisplayStack(session, {
    telemetryContext: { callerKind: "viewer" },
  });
}

export function browserNeedsStandaloneDisplayStack(input: {
  headless: boolean;
  linkedComputer: boolean;
  nativeBrowserControl: boolean;
}): boolean {
  return !input.headless && !input.linkedComputer && !input.nativeBrowserControl;
}

export async function prepareBrowserArtifactRestore(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  session: BrowserSessionValue,
  placement: InteractionPlacement,
  artifact: {
    objectKey: string;
    encryptedDataKey: string;
    format: string;
    artifactDigest: string;
    contentDigest: string;
    sizeBytes: number;
    materialization: BrowserRevisionMaterializationValue;
  },
  manifestDigest: string,
): Promise<RestorePlacementBrowserStateInput> {
  if (
    artifact.format !== BROWSER_PROFILE_ARTIFACT_FORMAT ||
    artifact.materialization.engine !== "chromium" ||
    artifact.materialization.driverId !== BROWSER_DRIVER_ID ||
    artifact.materialization.driverSchemaVersion !== 1
  ) {
    throw new BrowserIdentityStateError("Browser state requires another browser driver");
  }
  assertMaterializationPlacement(artifact.materialization, placement);
  const objectStorage = deps.objectStorage;
  if (!objectStorage) {
    throw new HTTPException(503, {
      message: "browser state storage is not configured",
    });
  }
  if (artifact.sizeBytes > objectStorage.maxSinglePutSizeBytes) {
    throw new BrowserIdentityStateError("Browser state artifact exceeds the supported byte limit");
  }
  const rootKeys = requireBrowserStateKeyring(deps);
  let dataKey: Buffer;
  try {
    dataKey = unwrapBrowserStateDataKey(rootKeys, artifact.encryptedDataKey, {
      accountId: grant.accountId,
      workspaceId: session.workspaceId,
      objectKey: artifact.objectKey,
      artifactDigest: artifact.artifactDigest,
      contentDigest: artifact.contentDigest,
    });
  } catch (error) {
    throw new BrowserIdentityStateError("Browser state encryption authority is unavailable", {
      cause: error,
    });
  } finally {
    rootKeys.current.fill(0);
    rootKeys.previous?.fill(0);
  }
  const aad = browserStateArtifactAad({
    accountId: grant.accountId,
    workspaceId: session.workspaceId,
    objectKey: artifact.objectKey,
  });
  try {
    const signed = await objectStorage.createGetUrl({
      key: artifact.objectKey,
      audience: signedUrlAudienceForPlacement(placement),
    });
    return {
      objectKey: artifact.objectKey,
      format: BROWSER_PROFILE_ARTIFACT_FORMAT,
      artifactDigest: artifact.artifactDigest,
      contentDigest: artifact.contentDigest,
      manifestDigest,
      sizeBytes: artifact.sizeBytes,
      dataKey,
      aad,
      materialization: artifact.materialization,
      download: {
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
      },
    };
  } catch (error) {
    dataKey.fill(0);
    aad.fill(0);
    throw error;
  }
}

function assertMaterializationPlacement(
  materialization: BrowserRevisionMaterializationValue,
  placement: InteractionPlacement,
): void {
  if (
    materialization.portability === "placement_bound" &&
    (!materialization.placement || !sameInteractionPlacement(materialization.placement, placement))
  ) {
    throw new BrowserIdentityStateError("BrowserRevision is bound to another placement");
  }
  if (
    materialization.portability === "provider_bound" &&
    (placement.kind !== "external_provider" || materialization.providerId !== placement.providerId)
  ) {
    throw new BrowserIdentityStateError("BrowserRevision is bound to another browser provider");
  }
}

export function sameInteractionPlacement(
  left: InteractionPlacement,
  right: InteractionPlacement,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "sandbox_group":
      return right.kind === "sandbox_group" && left.sandboxGroupId === right.sandboxGroupId;
    case "connected_machine":
      return right.kind === "connected_machine" && left.sandboxId === right.sandboxId;
    case "attached_device":
      return right.kind === "attached_device" && left.deviceId === right.deviceId;
    case "external_provider":
      return (
        right.kind === "external_provider" &&
        left.providerId === right.providerId &&
        left.placementId === right.placementId
      );
  }
}

export function signedUrlAudienceForPlacement(
  placement: InteractionPlacement,
): "public" | "sandbox" {
  return placement.kind === "sandbox_group" ? "sandbox" : "public";
}

export async function ensureInteractionHolder(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sourceSession: Session,
  browserSessionId: string,
  placement: BrowserPlacement,
  waitSignal: AbortSignal,
): Promise<boolean> {
  if (!placement.controllerHostSandboxGroupId) return false;
  if (!placement.lease?.instanceId) {
    throw new BrowserSessionStateError("BrowserSession lease placement is unavailable");
  }
  const sandboxRuntime = await resolveSessionSandboxRuntime(deps.db, deps.settings, sourceSession, {
    grant,
  });
  const acquired = await acquireLease(deps.db, {
    accountId: grant.accountId,
    workspaceId: sourceSession.workspaceId,
    sandboxGroupId: placement.controllerHostSandboxGroupId,
    kind: "interaction",
    holderId: interactionHolderId(browserSessionId),
    subjectId: sourceSession.id,
    backend: placement.lease.backend,
    warmBilling: {
      mode: deps.settings.sandboxWarmBillingMode,
      rateMicrosPerSecond: sandboxWarmRateMicrosPerSecond(deps.settings, placement.lease.backend),
    },
    os: placement.lease.os,
    image: sandboxRuntime.image,
    imagePolicy: "new_creates_only",
    rigVersionId: sourceSession.rigVersionId,
    leaseTtlMs: deps.settings.sandboxLeaseTtlMs,
    expectedEpoch: placement.lease.leaseEpoch,
    // The plan's compute bounds apply to a browser session's box like any
    // other holder's (a held or denied organization, a spent daily budget).
    computePolicy: sandboxComputePolicy(deps.settings),
    actingSubjectId: sandboxActingPerson(grant.subjectId),
    onComputeStandingFallback: sandboxComputeStandingFallbackObserver(deps.observability),
    waitSignal,
  }).catch((error: unknown) => {
    throw sandboxComputeRefusal(error) ?? error;
  });
  if (acquired.role === "blocked" || acquired.role === "fenced") {
    throw new BrowserSessionStateError("BrowserSession placement is transitioning; retry");
  }
  if (
    acquired.role === "spawner" ||
    acquired.lease.leaseEpoch !== placement.lease.leaseEpoch ||
    acquired.lease.instanceId !== placement.placementInstanceId
  ) {
    await releaseInteractionHolder(
      deps,
      grant,
      sourceSession.workspaceId,
      browserSessionId,
      placement.controllerHostSandboxGroupId,
    ).catch(() => undefined);
    throw new BrowserSessionStateError("BrowserSession placement fence changed; retry");
  }
  await renewSandboxProviderExpiration({
    backend: acquired.lease.backend as ApiRouteDeps["settings"]["sandboxBackend"],
    settings: deps.settings,
    instanceId: acquired.lease.instanceId,
  }).catch(() => false);
  return true;
}

/** A create or resume reached a controller already at its browser limit.
 * `waiting` is that operation's dispatched authority, kept alive while room is
 * made so the transition reaper does not settle it in the meantime. */
export class BrowserControllerFull extends Error {
  constructor(
    readonly placement: InteractionPlacement,
    readonly placementInstanceId: string,
    readonly waiting: {
      operationId: string;
      browserSessionId: string;
      sandboxGroupId: string | null;
      controllerGeneration: string;
    },
  ) {
    super("browser controller is at its browser limit");
  }
}

export function browserControllerCapacityExhausted(error: unknown): boolean {
  return (
    (error instanceof BrowserControlRequestError && error.error.code === "capacity_exhausted") ||
    legacyInteractionCapacityError(error, "browser") !== null
  );
}

export async function ensureDispatchedGeneration(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  browserSessionId: string,
  operationId: string,
  placementInstanceId: string,
): Promise<BrowserSessionControlRecord> {
  let record = await getBrowserSessionControlRecord(deps.db, {
    accountId: grant.accountId,
    workspaceId,
    browserSessionId,
    operationId,
  });
  if (record.operation?.state === "prepared") {
    const controllerGeneration = randomUUID();
    try {
      await dispatchBrowserSessionOperation(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        operationId,
        browserSessionId,
        controllerGeneration,
        controller: {
          controllerId: "opengeni-browserd",
          controllerGeneration,
          placementInstanceId,
        },
      });
    } catch (error) {
      if (!(error instanceof BrowserSessionOperationConflictError)) throw error;
    }
    record = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
      operationId,
    });
  }
  if (record.operation?.state !== "dispatched") {
    throw new BrowserSessionStateError("BrowserSession operation is not dispatchable");
  }
  if (
    !record.session.controller ||
    record.session.controller.controllerGeneration !== record.operation.controllerGeneration ||
    record.session.controller.placementInstanceId !== placementInstanceId
  ) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession dispatch controller binding is inconsistent",
    );
  }
  return record;
}

export function requireOperationGeneration(record: BrowserSessionControlRecord): string {
  const generation = record.operation?.controllerGeneration;
  if (!generation) throw new BrowserSessionStateError("BrowserSession controller fence is absent");
  return generation;
}

export async function provisionController(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  record: BrowserSessionControlRecord,
  placement: BrowserPlacement,
  origin: string | null,
): Promise<BrowserControlClient> {
  const rootSecret = browserAuthorityRoot(deps);
  const adminToken = deriveBrowserControllerAdminToken({
    rootSecret,
    accountId: grant.accountId,
    workspaceId: record.session.workspaceId,
    placement: record.session.placement,
    placementInstanceId: placement.placementInstanceId,
  });
  return (
    await provisionBrowserControlClient(placement.session, {
      adminToken,
      nativeAuthority: nativeBrowserControllerAuthority(record.session.workspaceId, placement),
      ...(origin ? { allowedOrigins: [origin] } : {}),
      ...placementClientOptions(placement),
    })
  ).client;
}

/** Client options that bind controller requests to the API-direct request
 *  that reached this placement: browser state transfers (which outlast the
 *  client's default limit) keep it alive for their own, and every request is
 *  refused once it stops and keeps its holder while in flight. */
export function placementClientOptions(placement: BrowserPlacement): {
  beforeLongRequest?: (timeoutMs: number) => void;
  trackRequest?: ControllerRequestTracker;
} {
  return {
    ...(placement.extendDeadline
      ? { beforeLongRequest: directOperationDeadlineExtender(placement.extendDeadline) }
      : {}),
    ...(placement.trackControllerRequest ? { trackRequest: placement.trackControllerRequest } : {}),
  };
}

export function connectController(
  deps: ApiRouteDeps,
  grant: Pick<AccessGrant, "accountId">,
  record: BrowserSessionControlRecord,
  placement: BrowserPlacement,
): BrowserControlClient {
  return new BrowserControlClient(placement.session, {
    adminToken: deriveBrowserControllerAdminToken({
      rootSecret: browserAuthorityRoot(deps),
      accountId: grant.accountId,
      workspaceId: record.session.workspaceId,
      placement: record.session.placement,
      placementInstanceId: placement.placementInstanceId,
    }),
    nativeAuthority: nativeBrowserControllerAuthority(record.session.workspaceId, placement),
    ...placementClientOptions(placement),
  });
}

export function nativeBrowserControllerAuthority(
  workspaceId: string,
  placement: BrowserPlacement,
): { scopeId: string; scopeGeneration: string } {
  const placementId = (() => {
    switch (placement.placement.kind) {
      case "attached_device":
        return placement.placement.deviceId;
      case "connected_machine":
        return placement.placement.sandboxId;
      case "sandbox_group":
        return placement.placement.sandboxGroupId;
      case "external_provider":
        return `${placement.placement.providerId}:${placement.placement.placementId}`;
    }
  })();
  return {
    scopeId: `${workspaceId}:${placement.placement.kind}:${placementId}`,
    scopeGeneration: placement.placementInstanceId,
  };
}

export async function releaseInteractionHolder(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  browserSessionId: string,
  controllerHostSandboxGroupId: string | null,
): Promise<void> {
  if (!controllerHostSandboxGroupId) return;
  await releaseLeaseHolder(deps.db, {
    accountId: grant.accountId,
    workspaceId,
    sandboxGroupId: controllerHostSandboxGroupId,
    kind: "interaction",
    holderId: interactionHolderId(browserSessionId),
    idleGraceMs: deps.settings.sandboxIdleGraceMs,
  });
}

export function interactionHolderId(browserSessionId: string): string {
  return `browser-session:${browserSessionId}`;
}

export function browserAuthorityRoot(deps: ApiRouteDeps): string {
  const root = resolveFirstPartyDelegationSecret(deps.settings);
  if (!root) {
    throw new HTTPException(503, {
      message: "browser controller authority is not configured",
    });
  }
  return root;
}

/** Every key a stored browser state data key may be wrapped under. */
function requireBrowserStateKeyring(deps: ApiRouteDeps): EnvironmentsEncryptionKeyring {
  const configured = environmentsEncryptionKeyring(deps.settings);
  if (!configured) {
    throw new HTTPException(503, {
      message: "browser state encryption is not configured",
    });
  }
  return configured;
}

/** The current key: what new data keys are derived from and wrapped under. */
export function requireBrowserStateRoot(deps: ApiRouteDeps): Buffer {
  const configured = requireBrowserStateKeyring(deps);
  const root = Buffer.from(configured.current);
  configured.current.fill(0);
  configured.previous?.fill(0);
  return root;
}

export function browserRevisionMaterialization(
  manifest: PlacementBrowserStateCaptureReceipt["manifest"],
  placement: InteractionPlacement,
): BrowserRevisionMaterializationValue {
  const portable = manifest.profileCrypto !== "platform_bound";
  return {
    portability: portable ? "portable" : "placement_bound",
    reason: portable
      ? null
      : "Profile encryption depends on the source operating-system credential store.",
    platform: manifest.platform,
    architecture: manifest.architecture,
    engine: manifest.engine,
    engineVersion: manifest.engineVersion,
    driverId: manifest.driverId,
    driverSchemaVersion: manifest.driverSchemaVersion,
    profileCrypto: manifest.profileCrypto,
    providerId: null,
    placement: portable ? null : placement,
  };
}

export async function requireSourceSession(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
): Promise<Session> {
  const session = await getSession(deps.db, workspaceId, sessionId);
  if (!session) throw new BrowserSessionNotFoundError("Associated session not found");
  return session;
}

/** The chat whose route reaches a browser. A browser on a Connected Machine
 * is reached by an agent chat working on that machine (a child given its
 * parent's browser, say) through its own route, as for a Desktop, even while
 * the chat that opened it works there too. Otherwise the opener, whose route
 * keeps refusing it once it has moved away. */
export async function browserRouteSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  record: Pick<BrowserSessionControlRecord, "sourceSessionId" | "session">,
  source: Session,
  operation: SessionAuthorizationOperation,
): Promise<Session> {
  const placement = record.session.placement;
  if (placement?.kind !== "connected_machine") return source;
  const callerId = agentCallerSessionId(grant);
  if (callerId === null || callerId === record.sourceSessionId) return source;
  const caller = await getSession(deps.db, record.session.workspaceId, callerId);
  if (!caller || connectedInteractionRouteSession(placement.sandboxId, source, caller) !== caller) {
    return source;
  }
  await authorizeSourceSession(deps, grant, caller.id, operation);
  return caller;
}

export async function authorizeSourceSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<ResolvedSessionAuthorization | null> {
  try {
    return await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation,
      surface: "http",
    });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, {
        message: "session not found",
        cause: error,
      });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, {
        message: "session authorization is unavailable",
        cause: error,
      });
    }
    throw error;
  }
}

export async function parseJsonBody<Schema extends z.ZodType>(
  context: Context,
  schema: Schema,
): Promise<z.output<Schema>> {
  return parseRequestBody(schema, await context.req.json().catch(() => undefined), {
    status: 400,
    message: "invalid request body",
  });
}

export async function parseEmptyJsonBody(context: Context): Promise<void> {
  const text = await context.req.text();
  if (!text.trim()) return;
  try {
    const value = JSON.parse(text) as unknown;
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length !== 0
    ) {
      throw new Error("not empty");
    }
  } catch {
    throw new HTTPException(400, { message: "invalid request body" });
  }
}

export function requireUuidParam(context: Context, name: string): string {
  const value = context.req.param(name) ?? "";
  if (!isUuid(value)) throw new HTTPException(404, { message: "BrowserSession not found" });
  return value;
}

export function requireOpaqueParam(context: Context, name: string): string {
  const value = context.req.param(name) ?? "";
  if (value.length < 1 || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new HTTPException(404, { message: "browser target not found" });
  }
  return value;
}

export function optionalBoundedInteger(
  value: string | undefined,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined || value === "") return null;
  if (!/^\d+$/u.test(value)) throw new HTTPException(400, { message: "invalid integer query" });
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new HTTPException(400, { message: "integer query is out of range" });
  }
  return parsed;
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}

export function requestOrigin(context: Context, settings: ApiRouteDeps["settings"]): string | null {
  return validateInteractionRequestOrigin(context.req.header("origin"), settings);
}

/** An agent's own browser tools receive a tab's notice (for example that a
 * browser relaunch reloaded its page), which it is given once. A person's
 * viewer and other API clients neither see it nor use it up. */
export function agentObservationNotices(grant: AccessGrant): { notices?: true } {
  return grant.principalKind === "agent_attempt" ? { notices: true } : {};
}

export function interactionActorForGrant(
  grant: AccessGrant,
): ReturnType<typeof InteractionActor.parse> {
  if (grant.principalKind !== "agent_attempt") {
    return InteractionActor.parse({
      kind: grant.principalKind === "service" ? "system" : "human",
      subjectId: grant.subjectId,
    });
  }
  return InteractionActor.parse({
    kind: "agent",
    subjectId: grant.subjectId,
    sessionId: grant.metadata?.["sessionId"],
    turnId: grant.metadata?.["turnId"],
    attemptId: grant.metadata?.["attemptId"],
    executionGeneration: grant.metadata?.["executionGeneration"],
  });
}

export function isTerminalOperation(state: string): boolean {
  return state === "completed" || state === "failed" || state === "outcome_unknown";
}

export function interactionFailure(error: unknown) {
  if (error instanceof BrowserControlRequestError) {
    return legacyInteractionCapacityFailure(error, "browser") ?? error.error;
  }
  if (
    error instanceof BrowserControlUnsupportedError ||
    error instanceof BrowserControlServerUnsupportedError
  ) {
    return {
      code: "unsupported" as const,
      message: error.message,
      retryable: false,
    };
  }
  if (error instanceof BrowserControlServerError) {
    return {
      code:
        error.stage === "engine_unavailable"
          ? ("unsupported" as const)
          : ("driver_failed" as const),
      message: error.message,
      retryable: error.stage !== "engine_unavailable",
    };
  }
  return {
    code: "driver_failed" as const,
    message: error instanceof Error ? error.message : "browser controller failed",
    retryable: false,
  };
}
