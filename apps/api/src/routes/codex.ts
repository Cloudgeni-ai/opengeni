// Codex (ChatGPT) subscription connect / status / usage routes.
//
// Connect uses the device-code flow split into two stateless calls: `start`
// returns a user code + verification URL and an HMAC-signed state carrying the
// device_auth_id; the client opens the URL, authorizes, then drives `poll` on the
// returned interval. No browser redirect and no 15-minute server block, so nothing
// is added to isAuthExempt. Secrets never leave the server: status/usage read the
// decrypted token only to call the codex backend; the token is never returned.

import * as z from "zod/v4";
import {
  CODEX_PROVIDER_ID,
  CodexDeviceError,
  type CodexFetch,
  accessTokenExpiry,
  exchangeDeviceCode,
  parseIdToken,
  pollDeviceCode,
  startDeviceCode,
} from "@opengeni/codex";
import { type Settings, environmentsEncryptionKeyBytes, getSettings } from "@opengeni/config";
import {
  CodexSourceRequest,
  SubscriptionAccountToggleRequest,
  SubscriptionRotationSettingsRequest,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  resolveCatalogSettings,
  workspaceSettingsAuthorized,
} from "@opengeni/core";
import {
  type CodexAccountStatus,
  encryptEnvironmentValue,
  fetchOrganizationCodexUsageForAccount,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { disconnectAuditActor } from "../http/disconnect-audit-actor";
import { parseRequestBody } from "../http/request-body";
import { codexCatalogModels, codexConnectOfferedModels } from "./codex-connect-models";
import {
  coreCodexAccounts,
  coreCodexActivate,
  coreCodexAllocator,
  coreCodexClearApps,
  coreCodexConnected,
  coreCodexDesignateApps,
  coreCodexDisconnect,
  coreCodexDisconnectAll,
  coreCodexExtraCredits,
  coreCodexRename,
  coreCodexSetRotation,
  coreCodexSetSource,
  coreCodexSource,
  coreCodexStatus,
  coreCodexUsage,
  coreCodexUsageRefresh,
  coreOrganizationCodexAccounts,
} from "./codex-core";
import {
  type CodexOverviewSource,
  managedCookieHuman,
  organizationRedemptionTarget,
  requireCodexAppsHuman,
  requireOrganizationSubscriptionAdministrator,
  requireOrganizationSubscriptionMutationOrigin,
} from "./codex/authority";
import { codexUsageJson, coreCodexOverview, coreOrganizationCodexOverview } from "./codex/overview";
import {
  coreCodexResetPrepare,
  coreCodexResetRedeem,
  requireOrganizationRedemptionHuman,
  requireRedemptionHuman,
} from "./codex/reset-credits";
import { requireSubscriptionScopeMutation } from "./subscription-pool-access";

// The picker surfaces codex models under their own "no credits" provider group so
// they read distinctly from the platform provider's same-named model.
const CODEX_PROVIDER_LABEL = "Codex subscription · no credits";

/**
 * Derive the two distinct cached worker-readiness meanings exposed by the
 * status route. `poolReady` means at least one effective-pool account passes
 * the worker's cached admission predicate. `workerRoutable` additionally
 * honors rotation-off's active-pointer-only rule; it says nothing about a
 * session-specific manual pin.
 */
export function codexWorkerReadiness(input: {
  effectiveSource: "workspace" | "organization" | "disabled";
  rotationEnabled: boolean;
  activeCredentialId: string | null;
  accounts: ReadonlyArray<
    Pick<
      CodexAccountStatus,
      | "id"
      | "status"
      | "allocatorEnabled"
      | "primaryUsedPercent"
      | "primaryResetAt"
      | "secondaryUsedPercent"
      | "secondaryResetAt"
      | "exhaustedUntil"
    >
  >;
  now: Date;
}): { poolReady: boolean; workerRoutable: boolean } {
  if (input.effectiveSource === "disabled") {
    return { poolReady: false, workerRoutable: false };
  }
  const windowUsed = (used: number | null, resetAt: Date | null): number =>
    resetAt !== null && resetAt.getTime() <= input.now.getTime() ? 0 : (used ?? 0);
  const eligible = (account: (typeof input.accounts)[number]): boolean =>
    account.status === "active" &&
    account.allocatorEnabled &&
    (account.exhaustedUntil === null || account.exhaustedUntil.getTime() <= input.now.getTime()) &&
    Math.max(
      windowUsed(account.primaryUsedPercent, account.primaryResetAt),
      windowUsed(account.secondaryUsedPercent, account.secondaryResetAt),
    ) < 100;
  const poolReady = input.accounts.some(eligible);
  const activePointerReady = input.accounts.some(
    (account) => account.id === input.activeCredentialId && eligible(account),
  );
  return {
    poolReady,
    workerRoutable: input.rotationEnabled ? poolReady : activePointerReady,
  };
}

export function codexModelsForPicker(
  settings: Settings = getSettings(),
  supportedSlugs?: readonly string[],
): Array<{
  id: string;
  label: string;
  provider: string;
  providerLabel: string;
  api: "responses";
}> {
  return codexCatalogModels(settings, supportedSlugs).map((model) => ({
    id: model.id,
    label: model.label,
    provider: CODEX_PROVIDER_ID,
    providerLabel: CODEX_PROVIDER_LABEL,
    api: "responses" as const,
  }));
}

function codexOverviewSource(c: Context): CodexOverviewSource {
  const value = c.req.query("source");
  if (value === undefined || value === "live") return "live";
  if (value === "stored") return "stored";
  throw new HTTPException(400, { message: "source must be stored or live" });
}

type CodexConnectState = {
  workspaceId?: string;
  organizationId?: string;
  actorSubjectId?: string;
  deviceAuthId?: string;
  userCode?: string;
  /**
   * `user`: the person's own Codex subscription, connected from this
   * workspace and kept in their own Personal workspace.
   */
  scope?: "user";
  iat?: number;
};

const CODEX_DEVICE_EXPIRY_SECONDS = 15 * 60; // the device code expires 15 min after start (spec §1.1)

/**
 * A workspace's Codex settings writer, after the route's `connections:write`
 * check (as before); the database decides who changes the workspace's settings
 * row. In a Personal workspace that is its owner acting as themselves (1233),
 * which only `workspaceSettingsAuthorized` establishes: a delegated bearer
 * naming the owner holds `connections:write` too.
 */
async function codexWorkspaceSettingsWriter(
  deps: ApiRouteDeps,
  authorization: Awaited<ReturnType<typeof requireAccessGrantAuthorization>>,
  workspaceId: string,
): Promise<{
  accountId: string;
  workspaceId: string;
  subjectId: string;
  personalWorkspaceOwnerVerified: boolean;
}> {
  return {
    accountId: authorization.grant.accountId,
    workspaceId,
    subjectId: authorization.grant.subjectId,
    personalWorkspaceOwnerVerified: await workspaceSettingsAuthorized(
      deps,
      authorization,
      workspaceId,
    ),
  };
}

function registerCodexSourceRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/codex/source", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexSource(c, deps, grant.accountId, workspaceId);
  });

  app.patch("/v1/workspaces/:workspaceId/codex/source", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const writer = await codexWorkspaceSettingsWriter(deps, authorization, workspaceId);
    const parsed = parseRequestBody(CodexSourceRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "a valid Codex source mode is required",
    });

    return await coreCodexSetSource(c, deps, { ...writer, mode: parsed.mode });
  });
}

function registerOrganizationCodexRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings, githubStateSecret } = deps;
  app.get("/v1/organizations/:organizationId/codex/accounts", async (c) => {
    const organizationId = c.req.param("organizationId");
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);

    return await coreOrganizationCodexAccounts(c, deps, organizationId, human.subjectId);
  });

  app.get("/v1/organizations/:organizationId/codex/accounts/:accountId/usage", async (c) => {
    const organizationId = c.req.param("organizationId");
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const credentialId = c.req.param("accountId");
    if (!z.string().uuid().safeParse(credentialId).success) {
      throw new HTTPException(404, { message: "codex account not found" });
    }
    const usage = await fetchOrganizationCodexUsageForAccount(
      db,
      settings,
      {
        organizationId,
        actorSubjectId: human.subjectId,
        credentialId,
      },
      deps.codexFetch ?? fetch,
    );
    return c.json(codexUsageJson(usage));
  });

  // One organization account's usage and usage limit resets, for its page on
  // the organization's Models page (any workspace use not required).
  app.get("/v1/organizations/:organizationId/codex/accounts/:accountId/overview", async (c) => {
    const organizationId = c.req.param("organizationId");
    const source = codexOverviewSource(c);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    return await coreOrganizationCodexOverview(
      c,
      deps,
      organizationId,
      human,
      c.req.param("accountId"),
      source,
    );
  });

  // Redeem an organization account's usage limit reset from the organization's
  // Models page: the same HMAC confirmation, single-use ledger fences and
  // ambiguous-outcome recovery as a workspace page, for an organization
  // administrator in their own browser or an agent acting as them.
  app.post(
    "/v1/organizations/:organizationId/codex/accounts/:accountId/reset-credits/prepare",
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const credentialId = c.req.param("accountId");
      const { human, workspaceId } = await requireOrganizationRedemptionHuman(
        c,
        deps,
        organizationId,
      );
      return await coreCodexResetPrepare(
        c,
        deps,
        { human, accountId: organizationId, workspaceId, credentialId },
        () =>
          organizationRedemptionTarget(deps, {
            organizationId,
            subjectId: human.subjectId,
            credentialId,
          }),
      );
    },
  );

  app.post(
    "/v1/organizations/:organizationId/codex/accounts/:accountId/reset-credits/redeem",
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const credentialId = c.req.param("accountId");
      const { human, workspaceId } = await requireOrganizationRedemptionHuman(
        c,
        deps,
        organizationId,
      );
      return await coreCodexResetRedeem(
        c,
        deps,
        { human, accountId: organizationId, workspaceId, credentialId },
        () =>
          organizationRedemptionTarget(deps, {
            organizationId,
            subjectId: human.subjectId,
            credentialId,
          }),
      );
    },
  );

  app.post("/v1/organizations/:organizationId/codex/connect/start", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    // Device sign-in accepts an agent acting as an admin, as the workspace
    // route does: the agent relays the short code and the person still
    // approves at OpenAI themselves. The state binds the same person.
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    // The device-code start touches no account state: public compatibility
    // (a disabled cutover still fails closed).
    let start: Awaited<ReturnType<typeof startDeviceCode>>;
    try {
      start = await startDeviceCode();
    } catch (error) {
      throw new HTTPException(502, {
        message:
          error instanceof CodexDeviceError ? error.message : "failed to start Codex device login",
      });
    }
    return c.json({
      userCode: start.userCode,
      verificationUri: start.verificationUri,
      intervalSeconds: start.intervalSeconds,
      state: createSignedState(githubStateSecret, {
        organizationId,
        actorSubjectId: human.subjectId,
        deviceAuthId: start.deviceAuthId,
        userCode: start.userCode,
      }),
    });
  });

  app.post("/v1/organizations/:organizationId/codex/connect/poll", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const { state } = (await c.req.json().catch(() => null)) as {
      state?: string;
    };
    const payload = (state
      ? readSignedState(state, githubStateSecret)
      : null) as unknown as CodexConnectState | null;
    if (
      !payload ||
      payload.organizationId !== organizationId ||
      payload.actorSubjectId !== human.subjectId ||
      !payload.deviceAuthId ||
      !payload.userCode
    ) {
      throw new HTTPException(400, {
        message: "codex connect state is invalid or expired",
      });
    }
    if (
      typeof payload.iat === "number" &&
      Date.now() / 1000 - payload.iat > CODEX_DEVICE_EXPIRY_SECONDS
    ) {
      return c.json({ status: "expired" });
    }
    let poll: Awaited<ReturnType<typeof pollDeviceCode>>;
    try {
      poll = await pollDeviceCode({
        deviceAuthId: payload.deviceAuthId,
        userCode: payload.userCode,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex device poll failed",
      });
    }
    if (poll.status === "pending") return c.json({ status: "pending" });
    if (poll.status === "expired") return c.json({ status: "expired" });
    let tokens: Awaited<ReturnType<typeof exchangeDeviceCode>>;
    try {
      tokens = await exchangeDeviceCode({
        authorizationCode: poll.authorizationCode,
        codeVerifier: poll.codeVerifier,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex token exchange failed",
      });
    }
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new HTTPException(500, {
        message: "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
      });
    }
    const id = parseIdToken(tokens.idToken);
    const credentialEncrypted = encryptEnvironmentValue(
      key,
      JSON.stringify({
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        id_token: tokens.idToken,
      }),
    );

    return await coreCodexConnected(c, deps, {
      accountId: organizationId,
      workspaceId: null,
      subjectId: human.subjectId,
      credential: {
        credentialEncrypted,
        providerAccountId: id.chatgptAccountId,
        providerSubjectId: id.chatgptUserId,
        planType: id.planType,
        isFedramp: id.isFedramp,
        expiresAt: accessTokenExpiry(tokens.accessToken),
        lastRefreshAt: new Date(),
        accountEmail: id.email ?? null,
        label: id.email ?? id.chatgptAccountId ?? null,
        connectedBySubjectId: (await managedCookieHuman(c, deps))?.subjectId ?? null,
      },
      offeredModels: async () =>
        await codexConnectOfferedModels({
          settings: (await resolveCatalogSettings(db, settings)).settings,
          accessToken: tokens.accessToken,
          chatgptAccountId: id.chatgptAccountId,
          isFedramp: id.isFedramp,
          fetchImpl: deps.codexFetch as CodexFetch | undefined,
        }),
    });
  });

  app.post("/v1/organizations/:organizationId/codex/accounts/:accountId/activate", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const credentialId = c.req.param("accountId");

    return await coreCodexActivate(
      c,
      deps,
      { accountId: organizationId, workspaceId: null, subjectId: human.subjectId },
      credentialId,
    );
  });

  app.patch("/v1/organizations/:organizationId/codex/settings", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const parsed = parseRequestBody(
      SubscriptionRotationSettingsRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "rotationEnabled is required" },
    );

    return await coreCodexSetRotation(
      c,
      deps,
      { accountId: organizationId, workspaceId: null, subjectId: human.subjectId },
      parsed.rotationEnabled,
    );
  });

  app.patch("/v1/organizations/:organizationId/codex/accounts/:accountId/allocator", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const parsed = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "enabled and expectedVersion are required" },
    );
    const admin = { accountId: organizationId, workspaceId: null, subjectId: human.subjectId };

    return await coreCodexAllocator(
      c,
      deps,
      admin,
      c.req.param("accountId"),
      parsed,
      disconnectAuditActor(c, { subjectId: human.subjectId }),
    );
  });

  app.patch(
    "/v1/organizations/:organizationId/codex/accounts/:accountId/extra-credits",
    async (c) => {
      const organizationId = c.req.param("organizationId");
      requireOrganizationSubscriptionMutationOrigin(c, deps);
      const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
      const parsed = parseRequestBody(
        SubscriptionAccountToggleRequest,
        await c.req.json().catch(() => null),
        { status: 400, message: "enabled and expectedVersion are required" },
      );
      const admin = { accountId: organizationId, workspaceId: null, subjectId: human.subjectId };

      return await coreCodexExtraCredits(c, deps, admin, c.req.param("accountId"), parsed);
    },
  );

  app.patch("/v1/organizations/:organizationId/codex/accounts/:accountId", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const body = (await c.req.json().catch(() => null)) as {
      label?: unknown;
    } | null;

    return await coreCodexRename(
      c,
      deps,
      { accountId: organizationId, workspaceId: null, subjectId: human.subjectId },
      c.req.param("accountId"),
      typeof body?.label === "string" ? body.label : null,
    );
  });

  app.delete("/v1/organizations/:organizationId/codex/accounts/:accountId", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);

    return await coreCodexDisconnect(c, deps, {
      accountId: organizationId,
      workspaceId: null,
      subjectId: human.subjectId,
      connectionId: c.req.param("accountId"),
      audit: disconnectAuditActor(c, { subjectId: human.subjectId }),
    });
  });
}

function registerWorkspaceCodexConnectRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings, githubStateSecret } = deps;
  // Begin device-code login: returns the user code + verification URL and a
  // signed state that carries the device_auth_id back to `poll`.
  app.post("/v1/workspaces/:workspaceId/codex/connect/start", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
    if (await managedCookieHuman(c, deps)) requireSameOriginBrowserMutation(c, deps);
    const body = (await c.req.json().catch(() => null)) as { scope?: unknown } | null;
    if (body?.scope !== undefined && body.scope !== "user" && body.scope !== "workspace")
      throw new HTTPException(400, { message: "invalid Codex scope" });
    const personal = body?.scope === "user";
    // The person's own subscription: the verified person, with their own
    // Personal workspace in this organization, refused before the sign-in.
    if (personal)
      await requireSubscriptionScopeMutation(
        c,
        deps,
        workspaceId,
        "user",
        "Codex",
        "own_personal_workspace",
      );
    // The device-code start touches no account state.
    let start: Awaited<ReturnType<typeof startDeviceCode>>;
    try {
      start = await startDeviceCode();
    } catch (error) {
      throw new HTTPException(502, {
        message:
          error instanceof CodexDeviceError ? error.message : "failed to start Codex device login",
      });
    }
    const state = createSignedState(githubStateSecret, {
      workspaceId,
      actorSubjectId: grant.subjectId,
      deviceAuthId: start.deviceAuthId,
      userCode: start.userCode,
      ...(personal ? { scope: "user" } : {}),
    });
    return c.json({
      userCode: start.userCode,
      verificationUri: start.verificationUri,
      intervalSeconds: start.intervalSeconds,
      state,
    });
  });

  // Poll for authorization: pending | expired | connected (persists on success).
  app.post("/v1/workspaces/:workspaceId/codex/connect/poll", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
    const connectingHuman = await managedCookieHuman(c, deps);
    if (connectingHuman) requireSameOriginBrowserMutation(c, deps);
    const { state } = (await c.req.json()) as { state?: string };
    const payload = (state
      ? readSignedState(state, githubStateSecret)
      : null) as unknown as CodexConnectState | null;
    if (
      !payload ||
      payload.workspaceId !== workspaceId ||
      payload.actorSubjectId !== grant.subjectId ||
      !payload.deviceAuthId ||
      !payload.userCode ||
      (payload.scope !== undefined && payload.scope !== "user")
    ) {
      throw new HTTPException(400, {
        message: "codex connect state is invalid or expired",
      });
    }
    // The person's own subscription: re-checked now, before any sign-in
    // result is read, and written in their own Personal workspace.
    const ownWorkspace = async () => {
      const owner = await requireSubscriptionScopeMutation(
        c,
        deps,
        workspaceId,
        "user",
        "Codex",
        "own_personal_workspace",
      );
      if (owner.subjectId !== grant.subjectId || owner.accountId !== grant.accountId)
        throw new HTTPException(403, { message: "Codex connection identity changed" });
      return owner.workspaceId;
    };
    const personal = payload.scope === "user";
    const startedIn = personal ? await ownWorkspace() : workspaceId;
    // The device code itself expires 15 minutes after start; surface that to the
    // client (the 1-hour signed-state TTL is longer than the device window).
    if (
      typeof payload.iat === "number" &&
      Date.now() / 1000 - payload.iat > CODEX_DEVICE_EXPIRY_SECONDS
    ) {
      return c.json({ status: "expired" });
    }

    let poll: Awaited<ReturnType<typeof pollDeviceCode>>;
    try {
      poll = await pollDeviceCode({
        deviceAuthId: payload.deviceAuthId,
        userCode: payload.userCode,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex device poll failed",
      });
    }
    if (poll.status === "pending") {
      return c.json({ status: "pending" });
    }
    if (poll.status === "expired") {
      return c.json({ status: "expired" });
    }

    let tokens: Awaited<ReturnType<typeof exchangeDeviceCode>>;
    try {
      tokens = await exchangeDeviceCode({
        authorizationCode: poll.authorizationCode,
        codeVerifier: poll.codeVerifier,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex token exchange failed",
      });
    }
    const id = parseIdToken(tokens.idToken);
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new HTTPException(500, {
        message: "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
      });
    }

    // The core writer decides authority from the grant's subject: an
    // organization administrator (new or reconnected shared account), a
    // workspace administrator (reconnect of an account this workspace
    // manages), or the person in their own Personal workspace (also when
    // they connect their own from another workspace of the organization).
    if (personal && (await ownWorkspace()) !== startedIn)
      throw new HTTPException(403, { message: "Codex connection identity changed" });
    return await coreCodexConnected(c, deps, {
      accountId: grant.accountId,
      workspaceId: startedIn,
      subjectId: grant.subjectId,
      ...(personal ? { personal: true } : {}),
      ...(personal && startedIn !== workspaceId ? { addedFrom: workspaceId } : {}),
      credential: {
        credentialEncrypted: encryptEnvironmentValue(
          key,
          JSON.stringify({
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
            id_token: tokens.idToken,
          }),
        ),
        providerAccountId: id.chatgptAccountId,
        providerSubjectId: id.chatgptUserId,
        planType: id.planType,
        isFedramp: id.isFedramp,
        expiresAt: accessTokenExpiry(tokens.accessToken),
        lastRefreshAt: new Date(),
        accountEmail: id.email ?? null,
        label: id.email ?? id.chatgptAccountId ?? null,
        connectedBySubjectId: connectingHuman?.subjectId ?? null,
      },
      offeredModels: async () =>
        await codexConnectOfferedModels({
          settings: (await resolveCatalogSettings(db, settings)).settings,
          accessToken: tokens.accessToken,
          chatgptAccountId: id.chatgptAccountId,
          isFedramp: id.isFedramp,
          fetchImpl: deps.codexFetch as CodexFetch | undefined,
        }),
    });
  });

  // Connection health: the cheapest real call is GET /codex/models (a 200 proves
  // the token is accepted). Never runs a generation. Never returns the token.
  app.get("/v1/workspaces/:workspaceId/codex/status", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexStatus(
      c,
      deps,
      grant.accountId,
      workspaceId,
      (await resolveCatalogSettings(db, settings)).settings,
      grant.subjectId,
    );
  });
}

function registerWorkspaceCodexAccountRoutes(app: Hono, deps: ApiRouteDeps): void {
  // List every connected Codex account (metadata only, never decrypts) + the
  // workspace active pointer + rotation settings. Read access.
  app.get("/v1/workspaces/:workspaceId/codex/accounts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexAccounts(c, deps, grant, workspaceId);
  });

  app.post("/v1/workspaces/:workspaceId/codex/apps", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Authenticate the designating human before any organization state is
    // read, so an unauthenticated caller learns nothing about the cutover row.
    // The core gate fails closed without consulting the historical source.
    const { human, accountId } = await requireCodexAppsHuman(c, deps, workspaceId);

    return await coreCodexDesignateApps(c, deps, workspaceId, { human, accountId });
  });

  app.delete("/v1/workspaces/:workspaceId/codex/apps", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // The Apps designation is its own setting, not part of inference-account
    // routing: a workspace that switched routing to organization accounts (or
    // disabled subscriptions) must still be able to turn Apps off. Clearing
    // only removes authority; the owner/permission checks below still apply.
    const { human, accountId } = await requireCodexAppsHuman(c, deps, workspaceId);

    return await coreCodexClearApps(c, deps, workspaceId, { human, accountId });
  });

  // Manually switch the workspace ACTIVE account (the one unpinned sessions use).
  // Pure pointer flip; in-flight turns pick it up on their next token fetch.
  app.post("/v1/workspaces/:workspaceId/codex/accounts/:accountId/activate", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const writer = await codexWorkspaceSettingsWriter(deps, authorization, workspaceId);

    return await coreCodexActivate(c, deps, writer, c.req.param("accountId"));
  });

  // Update rotation settings. Connection-management access. Sharded-rotation policy: the strategy picker is GONE —
  // rotation-enabled always behaves as sticky-sharded (worker-side
  // effectiveRotationStrategy normalization). `rotationStrategy` in the body is
  // ACCEPTED-BUT-IGNORED so no existing SDK/UI caller breaks (deprecation), and
  // the stored column is historical residue, not authority to restart old binaries.
  app.patch("/v1/workspaces/:workspaceId/codex/settings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const writer = await codexWorkspaceSettingsWriter(deps, authorization, workspaceId);

    const body = (await c.req.json().catch(() => ({}))) as {
      rotationEnabled?: unknown;
      rotationStrategy?: unknown;
    };
    const patch: { rotationEnabled?: boolean } = {};
    if (typeof body.rotationEnabled === "boolean") {
      patch.rotationEnabled = body.rotationEnabled;
    }
    if (patch.rotationEnabled === undefined && body.rotationStrategy === undefined) {
      throw new HTTPException(400, { message: "no settings to update" });
    }
    if (patch.rotationEnabled === undefined) {
      // Strategy-only writes are a deprecated no-op (no db touch): report the
      // (only) truth. Callers that also flip rotationEnabled fall through.
      return c.json({
        rotationStrategy: "sharded",
        rotationStrategyDeprecated: true,
      });
    }

    return await coreCodexSetRotation(c, deps, writer, patch.rotationEnabled);
  });

  // Rename an account (label only in P1).
  app.patch("/v1/workspaces/:workspaceId/codex/accounts/:accountId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    const accountId = c.req.param("accountId");
    const body = (await c.req.json()) as { label?: string | null };
    const label = typeof body.label === "string" ? body.label : null;

    return await coreCodexRename(
      c,
      deps,
      { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
      accountId,
      label,
    );
  });

  // Codex quota: independent OCC for new-turn allocator eligibility. Same-state is
  // idempotent even with a stale expected version; conflicting stale state is
  // an explicit 409 carrying the current version.
  app.patch("/v1/workspaces/:workspaceId/codex/accounts/:accountId/allocator", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    const parsed = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "enabled and expectedVersion are required" },
    );

    return await coreCodexAllocator(
      c,
      deps,
      { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
      c.req.param("accountId"),
      parsed,
      disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
    );
  });

  app.patch("/v1/workspaces/:workspaceId/codex/accounts/:accountId/extra-credits", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    const parsed = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "enabled and expectedVersion are required" },
    );

    return await coreCodexExtraCredits(
      c,
      deps,
      { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
      c.req.param("accountId"),
      parsed,
    );
  });

  // Disconnect ONE account by id. The accessor re-picks active when the removed
  // row was active (FK ON DELETE SET NULL + re-pick in the same RLS txn).
  app.delete("/v1/workspaces/:workspaceId/codex/accounts/:accountId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    return await coreCodexDisconnect(c, deps, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      connectionId: c.req.param("accountId"),
      audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
    });
  });

  // Legacy "disconnect all" (old workspace-wide behavior), deprecated in favor of
  // the by-id route above.
  app.delete("/v1/workspaces/:workspaceId/codex", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    return await coreCodexDisconnectAll(c, deps, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
    });
  });
}

function registerWorkspaceCodexUsageRoutes(app: Hono, deps: ApiRouteDeps): void {
  // Back-compat: remaining usage / limits for the ACTIVE account only. Repointed
  // through the refreshing wrapper (P2) so it no longer 401s on an idle account's
  // stale access token. Deprecated in favor of the /accounts + /usage/refresh pair.
  app.get("/v1/workspaces/:workspaceId/codex/usage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexUsage(c, deps, grant, workspaceId, null);
  });

  // Single-account LIVE usage read (per-row manual refresh): refresh THIS account's
  // bearer, hit /wham/usage, write the cache columns, return the normalized payload.
  app.get("/v1/workspaces/:workspaceId/codex/accounts/:accountId/usage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexUsage(c, deps, grant, workspaceId, c.req.param("accountId"));
  });

  // Batched LIVE refresh across every connected account, keyed by credential id.
  // A small concurrency cap + Promise.allSettled so one account's 401/error/timeout
  // can't sink the batch; each entry is independently statused. Writes the cache
  // columns as a side effect. This is what the "Refresh" button and an on-mount
  // staleness check call — NEVER a browser interval.
  app.post("/v1/workspaces/:workspaceId/codex/usage/refresh", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexUsageRefresh(c, deps, grant, workspaceId);
  });

  // Trustworthy overview: usage and reset details settle independently per
  // account and one failed subscription cannot sink the batch. `?source=stored`
  // answers from saved readings without a provider call; the default live read
  // reads every account at once and never runs on a browser interval.
  app.get("/v1/workspaces/:workspaceId/codex/overview", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const source = codexOverviewSource(c);
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexOverview(c, deps, grant, workspaceId, source);
  });

  // Mint a five-minute HMAC confirmation bound to the actual Better Auth
  // session, human, workspace, credential, credit, and stable logical attempt.
  // This route never calls the consume endpoint and creates no attempt row when
  // the default-focused Cancel button wins.
  app.post(
    "/v1/workspaces/:workspaceId/codex/accounts/:accountId/reset-credits/prepare",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const credentialId = c.req.param("accountId");
      const { human, accountId } = await requireRedemptionHuman(c, deps, workspaceId);

      return await coreCodexResetPrepare(c, deps, {
        human,
        accountId,
        workspaceId,
        credentialId,
      });
    },
  );

  // The only Opengeni reset-credit mutation route: the person in the web app,
  // or an agent they signed in acting as them. Nothing redeems automatically
  // (no worker, scheduled, allocator or rotation path).
  app.post(
    "/v1/workspaces/:workspaceId/codex/accounts/:accountId/reset-credits/redeem",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const credentialId = c.req.param("accountId");
      const { human, accountId } = await requireRedemptionHuman(c, deps, workspaceId);

      return await coreCodexResetRedeem(c, deps, { human, accountId, workspaceId, credentialId });
    },
  );
}

export function registerCodexRoutes(app: Hono, deps: ApiRouteDeps): void {
  registerCodexSourceRoutes(app, deps);
  registerOrganizationCodexRoutes(app, deps);
  registerWorkspaceCodexConnectRoutes(app, deps);
  registerWorkspaceCodexAccountRoutes(app, deps);
  registerWorkspaceCodexUsageRoutes(app, deps);
}
