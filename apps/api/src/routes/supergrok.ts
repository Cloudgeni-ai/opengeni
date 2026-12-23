import { registerSubscriptionAccountPoolRoutes } from "./subscription-account-pools";
import {
  coreConnectRefused,
  deliverPoolCoreWake,
  type SubscriptionPoolCore,
} from "./subscription-pool-core";
import { managedCookieHuman, requireSubscriptionScopeMutation } from "./subscription-pool-access";
export { managedCookieHuman } from "./subscription-pool-access";
import {
  requireOrganizationSubscriptionAdministrator,
  requireOrganizationSubscriptionMutationOrigin,
} from "./codex/authority";
import {
  connectSubscriptionCoreXaiConnection,
  getSubscriptionCoreXaiOrganizationProjection,
  getSubscriptionCoreXaiWorkspaceProjection,
  SUBSCRIPTION_CORE_XAI,
  encryptEnvironmentValue,
  decryptEnvironmentValue,
  type XaiSubscriptionAccountMetadata,
} from "@opengeni/db";
import {
  type EnvironmentsEncryptionKey,
  configuredModels,
  environmentsEncryptionKeyring,
  withXaiSubscriptionCatalogProvider,
} from "@opengeni/config";
import { SubscriptionConnectPollRequest, SupergrokConnectStartRequest } from "@opengeni/contracts";
import { createSignedState, readSignedState } from "@opengeni/github";
import {
  requireAccessGrant,
  requireAccessGrantAuthorization,
  externalActorContinuationForAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  XaiSubscriptionError,
  pollXaiDeviceCode,
  requestXaiDeviceCode,
  xaiAccessTokenExpiry,
  xaiIdentityFromDeviceTokens,
  type XaiFetch,
} from "@opengeni/xai-subscription";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { projectClientModel } from "../model-catalog";
import { readXaiCoreStatus } from "../xai-subscription-core";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import { requireConnectOwnerAuthority } from "@opengeni/core";
import { databaseUnavailableHttpError } from "../http/api-error";
import { requirePrivateSubscriptionHuman } from "./subscription-pool-access";
import { parseRequestBody } from "../http/request-body";
import { turnOnOwnSubscriptionWhereAdded } from "../own-subscription-turned-on";

type SuperGrokConnectState = {
  externalContinuationEncrypted?: string;
  workspaceId: string;
  scope: "workspace" | "user";
  subjectId: string;
  deviceCode: string;
  intervalSeconds: number;
  expiresAt: number;
  iat: number;
};

/**
 * SuperGrok on the shared subscription core (provider id `xai`), its only
 * runtime: the legacy pool runtime was deleted after the SuperGrok cutover.
 */
const SUPERGROK_CORE: SubscriptionPoolCore = {
  binding: SUBSCRIPTION_CORE_XAI,
  workspaceProjection: getSubscriptionCoreXaiWorkspaceProjection,
  organizationProjection: getSubscriptionCoreXaiOrganizationProjection,
};

function requireEnabled(deps: ApiRouteDeps): void {
  if (!deps.settings.supergrokSubscriptionEnabled) {
    throw new HTTPException(404, {
      message: "SuperGrok subscriptions are not enabled",
    });
  }
}

/**
 * The scope check for a device sign-in. A private (`user`) account lives in
 * its owner's Personal workspace and is connected from wherever the person is
 * in the organization; the answer names the workspace that keeps it.
 */
const requireScopeMutation = (
  c: Context,
  deps: ApiRouteDeps,
  workspaceId: string,
  scope: "workspace" | "user" | "organization",
) =>
  requireSubscriptionScopeMutation(
    c,
    deps,
    workspaceId,
    scope,
    "SuperGrok",
    "own_personal_workspace",
  );

function xaiHttpError(error: unknown, fallback: string): HTTPException {
  // A connect poll can lose its database connection after provider login or
  // persistence. Preserve retryability and unknown mutation outcome instead
  // of misclassifying the outage as a provider 502.
  const databaseError = databaseUnavailableHttpError(error, "POST");
  if (databaseError) return databaseError;
  if (error instanceof HTTPException) return error;
  if (error instanceof XaiSubscriptionError) {
    const status =
      error.kind === "not_enabled" ? 409 : error.kind === "relogin_required" ? 401 : 502;
    return new HTTPException(status, { message: error.message });
  }
  return new HTTPException(502, { message: fallback });
}

function accountJson(row: XaiSubscriptionAccountMetadata, activeCredentialId: string | null) {
  return {
    id: row.id,
    scope: row.scope,
    ownerWorkspaceId: row.ownerWorkspaceId ?? null,
    subject: row.providerAccountId ?? row.accountEmail ?? row.id,
    email: row.accountEmail,
    label: row.label,
    plan: row.planType,
    status: row.status === "disabled" ? "error" : row.status,
    active: row.id === activeCredentialId,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastRefreshAt: row.lastRefreshAt?.toISOString() ?? null,
    signedInAt: row.signedInAt?.toISOString() ?? null,
    lastError: row.lastError,
    allocatorEnabled: row.allocatorEnabled,
    allocatorVersion: row.allocatorVersion,
    allocatorUpdatedAt: row.allocatorUpdatedAt?.toISOString() ?? null,
    exhaustedUntil: row.exhaustedUntil?.toISOString() ?? null,
    quota:
      row.quotaUsedPercent === null && row.quotaResetAt === null && row.quotaCheckedAt === null
        ? null
        : {
            usedPercent: row.quotaUsedPercent,
            periodStart: null,
            periodEnd: row.quotaResetAt?.toISOString() ?? null,
            subscriptionTier: row.planType,
            checkedAt: row.quotaCheckedAt?.toISOString() ?? null,
          },
  };
}

/**
 * Persist a finished SuperGrok device sign-in on the shared core: a personal
 * connection for a `user` scope (only in the person's Personal workspace),
 * else a shared one through the neutral writer. Returns the connection id.
 */
async function coreSuperGrokConnected(
  c: Context,
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string | null;
    subjectId: string;
    personal?: boolean;
    /** The shared workspace the person added their own subscription from (D-53). */
    addedFrom?: string | undefined;
    encryptionKey: EnvironmentsEncryptionKey;
    tokens: { accessToken: string; refreshToken?: string | null; expiresInSeconds: number };
    identity: ReturnType<typeof xaiIdentityFromDeviceTokens>;
  },
): Promise<string> {
  const result = await connectSubscriptionCoreXaiConnection(deps.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    ...(input.personal ? { personal: true } : {}),
    encryptionKey: input.encryptionKey,
    tokens: {
      accessToken: input.tokens.accessToken,
      refreshToken: input.tokens.refreshToken || null,
    },
    identitySubject: input.identity.subject,
    accountEmail: input.identity.email,
    label: input.identity.name ?? input.identity.email ?? input.identity.subject,
    expiresAt:
      xaiAccessTokenExpiry(input.tokens.accessToken) ??
      new Date(Date.now() + input.tokens.expiresInSeconds * 1_000),
    connectedBySubjectId: (await managedCookieHuman(c, deps))?.subjectId ?? null,
  });
  if (result.kind === "refused")
    throw coreConnectRefused(result.reason, "SuperGrok", input.personal === true);
  await deliverPoolCoreWake(deps, SUPERGROK_CORE, result.wake);
  if (input.personal && input.addedFrom && input.workspaceId)
    await turnOnOwnSubscriptionWhereAdded(deps.db, {
      accountId: input.accountId,
      workspaceId: input.addedFrom,
      subjectId: input.subjectId,
      connectionId: result.id,
    });
  return result.id;
}

export function registerSuperGrokRoutes(app: Hono, deps: ApiRouteDeps): void {
  registerSubscriptionAccountPoolRoutes(app, deps, {
    provider: "xai",
    route: "supergrok",
    displayName: "SuperGrok",
    enabled: () => deps.settings.supergrokSubscriptionEnabled,
    accountJson,
    core: SUPERGROK_CORE,
  });
  const { db } = deps;

  const organizationPath = "/v1/organizations/:organizationId/supergrok";
  // Device sign-in (start/poll) accepts an agent acting as an admin: the agent
  // relays the short code, and the person still approves at xAI themselves.
  const organizationActor = async (c: Context, mutation = false) => {
    requireEnabled(deps);
    if (mutation) requireOrganizationSubscriptionMutationOrigin(c, deps);
    const organizationId = c.req.param("organizationId")!;
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    return { organizationId, actorSubjectId: human.subjectId };
  };
  app.post(`${organizationPath}/connect/start`, async (c) => {
    const actor = await organizationActor(c, true);
    try {
      const start = await requestXaiDeviceCode({ fetch: (deps.xaiFetch ?? fetch) as XaiFetch });
      const expiresAt = Math.floor(Date.now() / 1000) + start.expiresInSeconds;
      return c.json({
        ...start,
        scope: "organization",
        state: createSignedState(deps.githubStateSecret, {
          ...actor,
          deviceCode: start.deviceCode,
          intervalSeconds: start.intervalSeconds,
          expiresAt,
        }),
        deviceCode: undefined,
      });
    } catch (error) {
      throw xaiHttpError(error, "Failed to start SuperGrok device login");
    }
  });
  app.post(`${organizationPath}/connect/poll`, async (c) => {
    const actor = await organizationActor(c, true);
    const parsed = parseRequestBody(
      SubscriptionConnectPollRequest,
      await c.req.json().catch(() => null),
      {
        status: 400,
        message: "SuperGrok state is required",
      },
    );
    const state = readSignedState(parsed.state, deps.githubStateSecret) as {
      organizationId?: string;
      actorSubjectId?: string;
      deviceCode?: string;
      intervalSeconds?: number;
      expiresAt?: number;
    } | null;
    if (
      !state ||
      state.organizationId !== actor.organizationId ||
      state.actorSubjectId !== actor.actorSubjectId ||
      !state.deviceCode ||
      !Number.isFinite(state.intervalSeconds) ||
      !Number.isFinite(state.expiresAt)
    ) {
      throw new HTTPException(400, { message: "SuperGrok connect state is invalid or expired" });
    }
    if (Math.floor(Date.now() / 1000) >= state.expiresAt!) return c.json({ status: "expired" });
    try {
      const poll = await pollXaiDeviceCode(
        { deviceCode: state.deviceCode, intervalSeconds: state.intervalSeconds! },
        { fetch: (deps.xaiFetch ?? fetch) as XaiFetch },
      );
      if (poll.status !== "authorized") return c.json(poll);
      const identity = xaiIdentityFromDeviceTokens(poll.tokens);
      const encryptionKey = environmentsEncryptionKeyring(deps.settings);
      if (!encryptionKey)
        throw new HTTPException(500, { message: "Connection encryption is not configured" });
      const id = await coreSuperGrokConnected(c, deps, {
        accountId: actor.organizationId,
        workspaceId: null,
        subjectId: actor.actorSubjectId,
        encryptionKey,
        tokens: poll.tokens,
        identity,
      });
      const { activeCredentialId } = await getSubscriptionCoreXaiOrganizationProjection(db, {
        organizationId: actor.organizationId,
        subjectId: actor.actorSubjectId,
      });
      return c.json({
        status: "connected",
        accountId: id,
        scope: "organization",
        isActive: activeCredentialId === id,
        email: identity.email,
      });
    } catch (error) {
      throw xaiHttpError(error, "SuperGrok device login failed");
    }
  });
  app.post("/v1/workspaces/:workspaceId/supergrok/connect/start", async (c) => {
    requireEnabled(deps);
    const workspaceId = c.req.param("workspaceId");
    const parsed = parseRequestBody(
      SupergrokConnectStartRequest,
      await c.req.json().catch(() => ({})),
      {
        status: 400,
        message: "invalid SuperGrok scope",
      },
    );
    // On the core a private account lives in the person's own Personal
    // workspace: refused here, before the xAI sign-in, when they have none.
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const authority = await requireScopeMutation(c, deps, workspaceId, parsed.scope);
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      parsed.scope === "workspace" ? "workspace:admin" : "connections:write",
    );
    const continuation = externalActorContinuationForAuthorization(authorization);
    const encryptionKey = environmentsEncryptionKeyring(deps.settings);
    if (continuation && !encryptionKey)
      throw new HTTPException(503, { message: "Credential encryption is unavailable" });
    try {
      const start = await requestXaiDeviceCode({
        fetch: (deps.xaiFetch ?? fetch) as XaiFetch,
      });
      const expiresAt = Math.floor(Date.now() / 1_000) + start.expiresInSeconds;
      return c.json({
        userCode: start.userCode,
        verificationUri: start.verificationUri,
        verificationUriComplete: start.verificationUriComplete,
        intervalSeconds: start.intervalSeconds,
        expiresInSeconds: start.expiresInSeconds,
        scope: parsed.scope,
        state: createSignedState(deps.githubStateSecret, {
          workspaceId,
          scope: parsed.scope,
          subjectId: authority.subjectId,
          deviceCode: start.deviceCode,
          intervalSeconds: start.intervalSeconds,
          expiresAt,
          ...(continuation
            ? {
                externalContinuationEncrypted: encryptEnvironmentValue(
                  encryptionKey!,
                  JSON.stringify(continuation),
                ),
              }
            : {}),
        }),
      });
    } catch (error) {
      throw xaiHttpError(error, "failed to start SuperGrok device login");
    }
  });

  app.post("/v1/workspaces/:workspaceId/supergrok/connect/poll", async (c) => {
    requireEnabled(deps);
    const workspaceId = c.req.param("workspaceId");
    const parsed = parseRequestBody(
      SubscriptionConnectPollRequest,
      await c.req.json().catch(() => null),
      {
        status: 400,
        message: "SuperGrok state is required",
      },
    );
    const state = readSignedState(
      parsed.state,
      deps.githubStateSecret,
    ) as SuperGrokConnectState | null;
    if (
      !state ||
      state.workspaceId !== workspaceId ||
      !["workspace", "user"].includes(state.scope) ||
      !state.subjectId ||
      !state.deviceCode ||
      !Number.isFinite(state.intervalSeconds) ||
      !Number.isFinite(state.expiresAt)
    ) {
      throw new HTTPException(400, {
        message: "SuperGrok connect state is invalid or expired",
      });
    }
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const authority = await requireScopeMutation(c, deps, workspaceId, state.scope);
    if (authority.subjectId !== state.subjectId) {
      throw new HTTPException(403, {
        message: "SuperGrok connect identity changed",
      });
    }
    const originKey = environmentsEncryptionKeyring(deps.settings);
    const origin =
      state.externalContinuationEncrypted && originKey
        ? ExternalActorContinuation.parse(
            JSON.parse(decryptEnvironmentValue(originKey, state.externalContinuationEncrypted)),
          )
        : null;
    if (state.externalContinuationEncrypted && !origin)
      throw new HTTPException(503, { message: "Connection origin unavailable" });
    const requireOrigin = async () => {
      if (origin)
        await requireConnectOwnerAuthority(
          deps.db,
          {
            accountId: authority.accountId,
            workspaceId,
            subjectId: authority.subjectId,
            // The external continuation decides; the personal-owner claim is
            // never consulted on that lane.
            personalOwnerVerified: false,
            externalContinuation: origin,
          },
          state.scope === "workspace" ? "workspace:admin" : "connections:write",
          origin,
        );
    };
    await requireOrigin();
    if (Math.floor(Date.now() / 1_000) >= state.expiresAt) {
      return c.json({ status: "expired" as const });
    }
    let phase = "device_token_exchange";
    try {
      const poll = await pollXaiDeviceCode(
        {
          deviceCode: state.deviceCode,
          intervalSeconds: state.intervalSeconds,
        },
        { fetch: (deps.xaiFetch ?? fetch) as XaiFetch },
      );
      if (poll.status !== "authorized") return c.json(poll);
      phase = "token_identity";
      const identity = xaiIdentityFromDeviceTokens(poll.tokens);
      phase = "credential_persist";
      await requireOrigin();
      const liveAuthority = await requireScopeMutation(c, deps, workspaceId, state.scope);
      if (
        liveAuthority.accountId !== authority.accountId ||
        liveAuthority.subjectId !== authority.subjectId ||
        liveAuthority.workspaceId !== authority.workspaceId
      )
        throw new HTTPException(403, { message: "SuperGrok connection identity changed" });
      const encryptionKey = environmentsEncryptionKeyring(deps.settings);
      if (!encryptionKey) {
        throw new HTTPException(500, {
          message: "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
        });
      }
      const id = await coreSuperGrokConnected(c, deps, {
        accountId: authority.accountId,
        // This workspace, or the owner's Personal workspace for a private account.
        workspaceId: authority.workspaceId,
        subjectId: authority.subjectId,
        personal: state.scope === "user",
        ...(state.scope === "user" && authority.workspaceId !== workspaceId
          ? { addedFrom: workspaceId }
          : {}),
        encryptionKey,
        tokens: poll.tokens,
        identity,
      });
      const { activeCredentialId } = await getSubscriptionCoreXaiWorkspaceProjection(deps.db, {
        accountId: authority.accountId,
        workspaceId: authority.workspaceId,
        viewerSubjectId: authority.subjectId,
      });
      return c.json({
        status: "connected" as const,
        accountId: id,
        scope: state.scope,
        isActive: activeCredentialId === id,
        email: identity.email,
      });
    } catch (error) {
      deps.observability?.warn("SuperGrok connection operation failed", {
        provider: "xai",
        providerApi: "oauth",
        op: phase,
        outcome: "failed",
        reason:
          error instanceof XaiSubscriptionError
            ? error.kind
            : error instanceof HTTPException
              ? "http_exception"
              : "unexpected",
        status:
          error instanceof XaiSubscriptionError
            ? error.status
            : error instanceof HTTPException
              ? error.status
              : undefined,
      });
      throw xaiHttpError(error, "SuperGrok device login failed");
    }
  });

  app.get("/v1/workspaces/:workspaceId/supergrok/status", async (c) => {
    requireEnabled(deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const supergrokModels = async () =>
      configuredModels(
        withXaiSubscriptionCatalogProvider((await deps.resolveCatalogSettings()).settings),
      )
        .filter(
          (model) =>
            model.credentialSource.kind === "connected_subscription" &&
            model.credentialSource.provider === "xai",
        )
        .map(projectClientModel);
    return c.json(
      await readXaiCoreStatus(deps, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        models: supergrokModels,
        // Only the verified owner in their Personal workspace may make a
        // live personal-account usage request; other viewers get stored status.
        ownerVerified: async () => {
          try {
            const owner = await requirePrivateSubscriptionHuman(
              c,
              deps,
              workspaceId,
              "SuperGrok",
              "personal_workspace",
            );
            return owner.accountId === grant.accountId && owner.subjectId === grant.subjectId;
          } catch (error) {
            if (error instanceof HTTPException) return false;
            throw error;
          }
        },
        ...(deps.xaiFetch ? { fetch: deps.xaiFetch } : {}),
      }),
    );
  });
}
