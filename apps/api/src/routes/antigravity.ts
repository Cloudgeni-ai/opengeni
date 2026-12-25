import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  antigravityAllowedSlugs,
  antigravityModelFamilies,
  antigravitySubscriptionOffersModel,
  environmentsEncryptionKeyBytes,
} from "@opengeni/config";
import {
  AntigravityAccount,
  AntigravityConnectCompleteRequest,
  AntigravityConnectStartRequest,
  SubscriptionAccountRenameRequest,
  SubscriptionAccountToggleRequest,
} from "@opengeni/contracts";
import { humanizeModelSlug } from "@opengeni/contracts/model-display";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  antigravityAuthorizationUrl,
  connectSubscriptionCoreAntigravityConnection,
  decryptEnvironmentValue,
  disconnectSubscriptionCoreConnection,
  encryptEnvironmentValue,
  exchangeAntigravityCode,
  readAntigravityAccounts,
  renameSubscriptionCoreConnection,
  setSubscriptionCoreAllocator,
  SUBSCRIPTION_CORE_ANTIGRAVITY,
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

const core = { binding: SUBSCRIPTION_CORE_ANTIGRAVITY };
const State = z
  .object({
    accountId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    subjectId: z.string().min(1),
    personalOwnerVerified: z.literal(true),
    from: z.string().uuid(),
    /** The OAuth `state` the sign-in page was opened with; the pasted callback must carry it. */
    oauthState: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
    reconnect: z
      .object({ connectionId: z.string().uuid(), expectedVersion: z.number().int().positive() })
      .optional(),
  })
  .strict();

function requireEnabled(deps: ApiRouteDeps) {
  if (
    !deps.settings.antigravitySubscriptionEnabled ||
    deps.settings.productAccessMode !== "managed"
  )
    throw new HTTPException(404, { message: "Antigravity subscriptions are not enabled" });
}

function encryptionKey(deps: ApiRouteDeps) {
  const key = environmentsEncryptionKeyBytes(deps.settings);
  if (!key) throw new HTTPException(503, { message: "Subscription encryption is not configured" });
  return key;
}

// The signed token's random nonce makes each S256 verifier unique. Only the
// server can derive it; neither the token nor the browser stores a verifier.
function verifier(key: Uint8Array, connectToken: string) {
  return createHmac("sha256", key)
    .update("antigravity-pkce-v1:")
    .update(connectToken)
    .digest("base64url");
}

/** What the person pastes: the code itself, or the whole callback URL that carries it. */
function pastedCode(input: string): { code: string; state?: string } | null {
  const text = input.trim();
  if (!text || text.length > 4096) return null;
  if (/^https?:\/\//iu.test(text)) {
    try {
      const url = new URL(text);
      const code = url.searchParams.get("code");
      return code ? { code, state: url.searchParams.get("state") ?? "" } : null;
    } catch {
      return null;
    }
  }
  return /^[\x21-\x7e]+$/u.test(text) ? { code: text } : null;
}

/**
 * The owner in their signed-in browser. Signing in needs exactly that, so the
 * web redirect returns to them and not to a bearer, a service, an acting agent
 * or an anonymous holder of a forwarded URL. The accounts they already
 * connected are also managed by an agent acting as them.
 */
async function owner(c: Context, deps: ApiRouteDeps, from: string, step: "sign-in" | "manage") {
  const human =
    (await managedCookieHuman(c, deps)) ??
    (step === "manage" ? agentActingAsPersonBeforeGrantCheck(c) : null);
  if (!human) throw new HTTPException(401, { message: "Sign in to connect your Google account" });
  const scope = await requirePrivateSubscriptionHuman(
    c,
    deps,
    from,
    "Antigravity",
    "own_personal_workspace",
  );
  if (scope.subjectId !== human.subjectId) throw new HTTPException(403);
  return scope;
}

/** The Gemini models an account can use, one per family with its verified levels. */
function accountModels(deps: ApiRouteDeps, allowedModelIds: readonly string[] | null) {
  const slugs = antigravityAllowedSlugs(
    deps.settings.antigravitySubscriptionModels,
    allowedModelIds ?? [],
  );
  return antigravityModelFamilies(slugs).map(({ family, levels, defaultLevel }) => ({
    id: `antigravity/${family}`,
    label: humanizeModelSlug(family),
    efforts: levels,
    defaultEffort: defaultLevel,
  }));
}

export function registerAntigravityRoutes(app: Hono, deps: ApiRouteDeps): void {
  const path = "/v1/workspaces/:workspaceId/antigravity";
  /** One of the person's own accounts, or 404. */
  const ownAccount = async (c: Context) => {
    const scope = await owner(c, deps, c.req.param("workspaceId")!, "manage");
    const connectionId = c.req.param("accountId")!;
    const row = (await readAntigravityAccounts(deps.db, scope)).find(
      (candidate) => candidate.id === connectionId,
    );
    if (!row) throw new HTTPException(404, { message: "Antigravity account not found" });
    return { scope, connectionId, row };
  };
  app.get(`${path}/accounts`, async (c) => {
    requireEnabled(deps);
    const scope = await owner(c, deps, c.req.param("workspaceId"), "manage");
    const rows = await readAntigravityAccounts(deps.db, scope);
    const activeAccountId =
      rows.find(
        (row) =>
          row.status === "active" &&
          row.allocator_enabled &&
          row.allowed_model_ids?.some((id) =>
            antigravitySubscriptionOffersModel(deps.settings, id),
          ),
      )?.id ?? null;
    const accounts = rows.map((row) =>
      AntigravityAccount.parse({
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
        // Never project upstream diagnostic text, even after a runtime refusal.
        lastError:
          row.status === "needs_relogin"
            ? "Reconnect your Google Antigravity account."
            : row.status === "error"
              ? "Google Antigravity is unavailable."
              : null,
        allocatorEnabled: row.allocator_enabled,
        allocatorVersion: Number(row.allocator_version),
        allocatorUpdatedAt: new Date(row.updated_at).toISOString(),
        usage: row.usage,
        models: accountModels(deps, row.allowed_model_ids),
      }),
    );
    c.header("Cache-Control", "no-store");
    return c.json({
      accounts,
      source: "user",
      organizationId: scope.accountId,
      activeAccountId,
      settings: {
        rotationEnabled: false,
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
      AntigravityConnectStartRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Choose a personal Antigravity account" },
    );
    const reconnect = accountId
      ? (await readAntigravityAccounts(deps.db, scope)).find((row) => row.id === accountId)
      : null;
    if (accountId && !reconnect?.version)
      throw new HTTPException(404, { message: "Antigravity account not found" });
    const key = encryptionKey(deps);
    const oauthState = randomBytes(16).toString("base64url");
    const connectToken = createSignedState(deps.githubStateSecret, {
      kind: "antigravity",
      antigravity: encryptEnvironmentValue(
        key,
        JSON.stringify(
          State.parse({
            ...connectOwnerStateFields(scope, true),
            from,
            oauthState,
            ...(reconnect
              ? { reconnect: { connectionId: reconnect.id, expectedVersion: reconnect.version } }
              : {}),
          }),
        ),
      ),
    });
    const challenge = createHash("sha256").update(verifier(key, connectToken)).digest("base64url");
    c.header("Cache-Control", "no-store");
    return c.json({
      authorizationUrl: antigravityAuthorizationUrl(deps.settings, oauthState, challenge),
      connectToken,
    });
  });

  // The sign-in page of the OAuth client shows a code; the person pastes it here.
  app.post(`${path}/connect/complete`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    c.header("Cache-Control", "no-store");
    const from = c.req.param("workspaceId");
    const { connectToken, code: pasted } = parseRequestBody(
      AntigravityConnectCompleteRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Paste the code Google showed you" },
    );
    const signed = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(connectToken)
      ? readSignedState(connectToken, deps.githubStateSecret)
      : null;
    const key = encryptionKey(deps);
    let claims: z.infer<typeof State>;
    try {
      if (signed?.kind !== "antigravity" || typeof signed.antigravity !== "string")
        throw new Error();
      claims = State.parse(JSON.parse(decryptEnvironmentValue(key, signed.antigravity)));
    } catch {
      throw new HTTPException(400, { message: "Antigravity sign-in expired or is invalid" });
    }
    if (claims.from !== from)
      throw new HTTPException(400, { message: "Antigravity sign-in expired or is invalid" });
    const { reconnect } = claims;
    const checkOwner = async () => {
      const scope = await owner(c, deps, from, "sign-in");
      if (
        scope.accountId !== claims.accountId ||
        scope.workspaceId !== claims.workspaceId ||
        scope.subjectId !== claims.subjectId
      )
        throw new HTTPException(403);
      return scope;
    };
    await checkOwner();
    const grant = pastedCode(pasted);
    if (!grant || (grant.state !== undefined && grant.state !== claims.oauthState))
      throw new HTTPException(400, { message: "That code isn't valid. Start the sign-in again." });
    try {
      const signIn = await exchangeAntigravityCode(
        deps.settings,
        { code: grant.code, verifier: verifier(key, connectToken) },
        deps.antigravityFetch,
      );
      const scope = await checkOwner();
      const result = await connectSubscriptionCoreAntigravityConnection(deps.db, {
        ...scope,
        encryptionKey: key,
        signIn,
        ...(reconnect ? { reconnect } : {}),
      });
      if (result.kind !== "connected") return c.json({ outcome: "failed" }, 409);
      await deliverPoolCoreWake(deps, core, result.wake);
      if (!reconnect && result.isNew && from !== scope.workspaceId)
        await turnOnOwnSubscriptionWhereAdded(deps.db, {
          ...scope,
          workspaceId: from,
          connectionId: result.id,
        });
      return c.json({ outcome: "connected" });
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      // No OAuth code, token, provider body or URL in logs or responses.
      return c.json({ outcome: "failed" }, 502);
    }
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
        message: "Cannot disconnect this Antigravity account",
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
    if (!renamed) throw new HTTPException(404, { message: "Antigravity account not found" });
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
      throw new HTTPException(404, { message: "Antigravity account not found" });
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
