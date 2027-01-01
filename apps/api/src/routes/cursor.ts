import {
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  newestCursorModelsFirst,
  cursorSubscriptionEnabledFor,
} from "@opengeni/config";
import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import {
  CursorAccount,
  CursorConnectPollRequest,
  CursorConnectStartRequest,
  SubscriptionAccountRenameRequest,
  SubscriptionAccountToggleRequest,
} from "@opengeni/contracts";
import { humanizeModelSlug } from "@opengeni/contracts/model-display";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  connectSubscriptionCoreCursorConnection,
  decryptEnvironmentValue,
  disconnectSubscriptionCoreConnection,
  encryptEnvironmentValue,
  readCursorAccounts,
  refreshCursorModels,
  refreshCursorUsage,
  renameSubscriptionCoreConnection,
  setSubscriptionCoreAllocator,
  SUBSCRIPTION_CORE_CURSOR,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { connectOwnerStateFields } from "../connection-ownership";
import { agentActingAsPersonBeforeGrantCheck } from "../http/acting-person";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { disconnectAuditActor } from "../http/disconnect-audit-actor";
import { parseRequestBody } from "../http/request-body";
import { turnOnOwnSubscriptionWhereAdded } from "../own-subscription-turned-on";
import { managedCookieHuman, requirePrivateSubscriptionHuman } from "./subscription-pool-access";
import { deliverPoolCoreWake } from "./subscription-pool-core";

const core = { binding: SUBSCRIPTION_CORE_CURSOR };
const State = z
  .object({
    accountId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    subjectId: z.string().min(1),
    personalOwnerVerified: z.literal(true),
    from: z.string().uuid(),
    /** The sign-in the engine service is waiting on. */
    loginId: z.string().uuid(),
    reconnect: z
      .object({ connectionId: z.string().uuid(), expectedVersion: z.number().int().positive() })
      .optional(),
  })
  .strict();
const Started = z.object({ id: z.string().uuid(), url: z.url() });
const Taken = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("failed") }),
  z.object({
    status: z.literal("connected"),
    account: z.object({
      apiKey: z.string().min(1),
      expiresAtMs: z.number().int().positive(),
      userId: z.string().min(1),
      email: z.string().email(),
      models: z.array(z.string().min(1)),
    }),
  }),
]);

function requireEnabled(deps: ApiRouteDeps) {
  if (!deps.settings.cursorSubscriptionEnabled || deps.settings.productAccessMode !== "managed")
    throw new HTTPException(404, { message: "Cursor subscriptions are not enabled" });
}

function encryptionKey(deps: ApiRouteDeps) {
  const key = environmentsEncryptionKeyBytes(deps.settings);
  if (!key) throw new HTTPException(503, { message: "Subscription encryption is not configured" });
  return key;
}

/** One call to the engine service. Its text never reaches a log or a response. */
async function engine(deps: ApiRouteDeps, path: string): Promise<unknown> {
  try {
    const response = await fetch(`${deps.settings.localEnginesUrl!.replace(/\/$/u, "")}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${deps.settings.localEnginesKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (response.ok) return await response.json();
  } catch {
    /* Reported below without the cause. */
  }
  throw new HTTPException(502, { message: "Cursor sign-in isn't available right now" });
}

/** The owner in their signed-in browser; their connected accounts also through their agent. */
async function owner(c: Context, deps: ApiRouteDeps, from: string, step: "sign-in" | "manage") {
  const human =
    (await managedCookieHuman(c, deps)) ??
    (step === "manage" ? agentActingAsPersonBeforeGrantCheck(c) : null);
  if (!human) throw new HTTPException(401, { message: "Sign in to connect your Cursor account" });
  const scope = await requirePrivateSubscriptionHuman(
    c,
    deps,
    from,
    "Cursor",
    "own_personal_workspace",
  );
  if (scope.subjectId !== human.subjectId) throw new HTTPException(403);
  if (!cursorSubscriptionEnabledFor(deps.settings, scope.subjectId))
    throw new HTTPException(404, { message: "Cursor subscriptions are not enabled" });
  return scope;
}

export function registerCursorRoutes(app: Hono, deps: ApiRouteDeps): void {
  const path = "/v1/workspaces/:workspaceId/cursor";
  /** One of the person's own accounts, or 404. */
  const ownAccount = async (c: Context) => {
    const scope = await owner(c, deps, c.req.param("workspaceId")!, "manage");
    const connectionId = c.req.param("accountId")!;
    const row = (await readCursorAccounts(deps.db, scope)).find(
      (candidate) => candidate.id === connectionId,
    );
    if (!row) throw new HTTPException(404, { message: "Cursor account not found" });
    return { scope, connectionId, row };
  };

  app.get(`${path}/accounts`, async (c) => {
    requireEnabled(deps);
    const scope = await owner(c, deps, c.req.param("workspaceId"), "manage");
    const key = environmentsEncryptionKeyBytes(deps.settings);
    if (key) {
      const wakes = await refreshCursorModels(
        deps.db,
        deps.settings,
        {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          subjectId: scope.subjectId,
        },
        { encryptionKey: key },
      ).catch(() => []);
      for (const wake of wakes) await deliverPoolCoreWake(deps, core, wake);
    }
    // Best effort: the accounts are listed also when Cursor's usage can't be read.
    await refreshCursorUsage(
      deps.db,
      deps.settings,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        subjectId: scope.subjectId,
      },
      deps.cursorUsageFetch ? { fetchImpl: deps.cursorUsageFetch } : {},
    ).catch(() => undefined);
    const rows = await readCursorAccounts(deps.db, scope);
    const activeAccountId =
      rows.find((row) => row.status === "active" && row.allocator_enabled)?.id ?? null;
    const accounts = rows.map((row) =>
      CursorAccount.parse({
        id: row.id,
        scope: "user",
        subject: row.provider_account_id ?? row.id,
        email: row.account_email,
        label: row.label,
        plan: row.plan_type,
        status: row.status,
        active: row.id === activeAccountId,
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
        lastRefreshAt: row.last_refresh_at ? new Date(row.last_refresh_at).toISOString() : null,
        signedInAt: row.provider_state?.signedInAt ?? null,
        // Never project upstream diagnostic text.
        lastError:
          row.status === "needs_relogin"
            ? "Sign in to your Cursor account again."
            : row.status === "error"
              ? "Cursor is unavailable."
              : null,
        allocatorEnabled: row.allocator_enabled,
        allocatorVersion: Number(row.allocator_version),
        allocatorUpdatedAt: new Date(row.updated_at).toISOString(),
        usage: row.usage,
        models: newestCursorModelsFirst(row.allowed_model_ids ?? []).map((id) => {
          const until = row.modelCooldowns[id] ?? 0;
          return {
            id,
            label: humanizeModelSlug(id.slice(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX.length)),
            ...(until > Date.now() ? { limitedUntil: new Date(until).toISOString() } : {}),
          };
        }),
      }),
    );
    c.header("Cache-Control", "no-store");
    return c.json({
      accounts,
      source: "user",
      organizationId: scope.accountId,
      activeAccountId,
      settings: {
        rotationEnabled: accounts.length > 1,
        rotationStrategy: "sharded",
        activeCredentialId: activeAccountId,
      },
    });
  });

  app.post(`${path}/connect/start`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    const from = c.req.param("workspaceId");
    const scope = await owner(c, deps, from, "sign-in");
    const { accountId } = parseRequestBody(
      CursorConnectStartRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Choose a personal Cursor account" },
    );
    const reconnect = accountId
      ? (await readCursorAccounts(deps.db, scope)).find((row) => row.id === accountId)
      : null;
    if (accountId && !reconnect?.version)
      throw new HTTPException(404, { message: "Cursor account not found" });
    const key = encryptionKey(deps);
    const started = Started.safeParse(await engine(deps, "/cursor/logins"));
    if (!started.success || new URL(started.data.url).protocol !== "https:")
      throw new HTTPException(502, { message: "Cursor sign-in isn't available right now" });
    const state = State.parse({
      ...connectOwnerStateFields(scope, true),
      from,
      loginId: started.data.id,
      ...(reconnect
        ? { reconnect: { connectionId: reconnect.id, expectedVersion: reconnect.version } }
        : {}),
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      authorizationUrl: started.data.url,
      connectToken: createSignedState(deps.githubStateSecret, {
        kind: "cursor",
        cursor: encryptEnvironmentValue(key, JSON.stringify(state)),
      }),
    });
  });

  app.post(`${path}/connect/poll`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    c.header("Cache-Control", "no-store");
    const from = c.req.param("workspaceId");
    const { connectToken } = parseRequestBody(
      CursorConnectPollRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Start the Cursor sign-in again" },
    );
    const key = encryptionKey(deps);
    let claims: z.infer<typeof State>;
    try {
      const signed = readSignedState(connectToken, deps.githubStateSecret);
      if (signed?.kind !== "cursor" || typeof signed.cursor !== "string") throw new Error();
      claims = State.parse(JSON.parse(decryptEnvironmentValue(key, signed.cursor)));
      if (claims.from !== from) throw new Error();
    } catch {
      throw new HTTPException(400, { message: "Cursor sign-in expired or is invalid" });
    }
    const scope = await owner(c, deps, from, "sign-in");
    if (
      scope.accountId !== claims.accountId ||
      scope.workspaceId !== claims.workspaceId ||
      scope.subjectId !== claims.subjectId
    )
      throw new HTTPException(403);
    const taken = Taken.safeParse(await engine(deps, `/cursor/logins/${claims.loginId}/take`));
    if (!taken.success || taken.data.status === "failed") return c.json({ outcome: "failed" });
    if (taken.data.status === "pending") return c.json({ outcome: "pending" });
    const { apiKey, expiresAtMs, userId, email, models } = taken.data.account;
    if (!models.length) return c.json({ outcome: "no_models" });
    const { reconnect } = claims;
    const result = await connectSubscriptionCoreCursorConnection(deps.db, {
      ...scope,
      encryptionKey: key,
      signIn: { credential: { apiKey, expiresAtMs }, userId, email, models },
      ...(reconnect ? { reconnect } : {}),
    });
    // Reconnecting an account with another Cursor user is refused here.
    if (result.kind !== "connected") return c.json({ outcome: "other_account" });
    await deliverPoolCoreWake(deps, core, result.wake);
    if (!reconnect && result.isNew && from !== scope.workspaceId)
      await turnOnOwnSubscriptionWhereAdded(deps.db, {
        ...scope,
        workspaceId: from,
        connectionId: result.id,
      });
    return c.json({ outcome: "connected", accountId: result.id });
  });

  app.delete(`${path}/accounts/:accountId`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    const { scope, connectionId } = await ownAccount(c);
    const result = await disconnectSubscriptionCoreConnection(deps.db, core.binding, {
      ...scope,
      connectionId,
      personal: true,
      audit: disconnectAuditActor(c, { subjectId: scope.subjectId }),
    });
    if (result.outcome !== "removed")
      throw new HTTPException(result.outcome === "not_found" ? 404 : 409, {
        message: "Cannot disconnect this Cursor account",
      });
    await deliverPoolCoreWake(deps, core, result.wake);
    return c.json({ ok: true });
  });

  app.patch(`${path}/accounts/:accountId`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    const { label } = parseRequestBody(
      SubscriptionAccountRenameRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Enter a name for this account" },
    );
    const { scope, connectionId } = await ownAccount(c);
    const renamed = await renameSubscriptionCoreConnection(deps.db, core.binding, {
      ...scope,
      connectionId,
      label,
    });
    if (!renamed) throw new HTTPException(404, { message: "Cursor account not found" });
    return c.json({ updated: true });
  });

  // Whether the account is used for new work (the shared allocator switch).
  app.patch(`${path}/accounts/:accountId/allocator`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    const body = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Choose whether to use this account" },
    );
    const { scope, connectionId } = await ownAccount(c);
    const mutation = await setSubscriptionCoreAllocator(deps.db, core.binding, {
      ...scope,
      connectionId,
      ...body,
      audit: disconnectAuditActor(c, { subjectId: scope.subjectId }),
    });
    const result = mutation.result;
    if (result.kind === "not_found")
      throw new HTTPException(404, { message: "Cursor account not found" });
    await deliverPoolCoreWake(deps, core, mutation.wake);
    const response = {
      allocatorEnabled: result.allocatorEnabled,
      allocatorVersion: result.allocatorVersion,
      allocatorUpdatedAt: result.allocatorUpdatedAt?.toISOString() ?? null,
      changed: result.kind === "updated",
    };
    return result.kind === "conflict" ? c.json(response, 409) : c.json(response);
  });
}
