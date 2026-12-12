import { createHash, createHmac } from "node:crypto";
import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import { AntigravityConnectStartRequest, SubscriptionAccountSummary } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  antigravityAuthorizationUrl,
  connectSubscriptionCoreAntigravityConnection,
  decryptEnvironmentValue,
  disconnectSubscriptionCoreConnection,
  encryptEnvironmentValue,
  exchangeAntigravityCode,
  readAntigravityAccounts,
  SUBSCRIPTION_CORE_ANTIGRAVITY,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { connectOwnerStateFields } from "../connection-ownership";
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

// The signed state's random nonce makes each S256 verifier unique. Only the
// server can derive it; neither the state nor the browser stores a verifier.
function verifier(key: Uint8Array, state: string) {
  return createHmac("sha256", key).update("antigravity-pkce-v1:").update(state).digest("base64url");
}

async function owner(c: Context, deps: ApiRouteDeps, from: string) {
  // A web redirect must return to the actual signed-in browser owner, not a
  // bearer, service, acting agent or an anonymous holder of a forwarded URL.
  const human = await managedCookieHuman(c, deps);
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

export function registerAntigravityRoutes(app: Hono, deps: ApiRouteDeps): void {
  const path = "/v1/workspaces/:workspaceId/antigravity";
  app.get(`${path}/accounts`, async (c) => {
    requireEnabled(deps);
    const scope = await owner(c, deps, c.req.param("workspaceId"));
    const rows = await readAntigravityAccounts(deps.db, scope);
    const activeAccountId =
      rows.find(
        (row) =>
          row.status === "active" &&
          row.allocator_enabled &&
          row.allowed_model_ids?.some((id) =>
            deps.settings.antigravitySubscriptionModels.some(
              (slug) => id === `antigravity/${slug}`,
            ),
          ),
      )?.id ?? null;
    const accounts = rows.map((row) =>
      SubscriptionAccountSummary.parse({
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
    const scope = await owner(c, deps, from);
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
    const state = createSignedState(deps.githubStateSecret, {
      kind: "antigravity",
      antigravity: encryptEnvironmentValue(
        key,
        JSON.stringify(
          State.parse({
            ...connectOwnerStateFields(scope, true),
            from,
            ...(reconnect
              ? { reconnect: { connectionId: reconnect.id, expectedVersion: reconnect.version } }
              : {}),
          }),
        ),
      ),
    });
    const challenge = createHash("sha256").update(verifier(key, state)).digest("base64url");
    c.header("Cache-Control", "no-store");
    return c.json({
      authorizationUrl: antigravityAuthorizationUrl(deps.settings, state, challenge),
    });
  });

  app.get("/v1/antigravity/connect/callback", async (c) => {
    requireEnabled(deps);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const state = c.req.query("state") ?? "";
    const signed = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(state)
      ? readSignedState(state, deps.githubStateSecret)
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
    const { from, reconnect } = claims;
    const redirect = (outcome: "connected" | "failed" | "denied") => {
      const base = (deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl ?? "").replace(
        /\/+$/u,
        "",
      );
      return c.redirect(
        `${base}/workspaces/${from}/organization?section=models&workspace=${from}&antigravity=${outcome}`,
        303,
      );
    };
    const checkOwner = async () => {
      const scope = await owner(c, deps, from);
      if (
        scope.accountId !== claims.accountId ||
        scope.workspaceId !== claims.workspaceId ||
        scope.subjectId !== claims.subjectId
      )
        throw new HTTPException(403);
      return scope;
    };
    try {
      await checkOwner();
      if (c.req.query("error")) return redirect("denied");
      const code = c.req.query("code");
      if (!code) return redirect("failed");
      const signIn = await exchangeAntigravityCode(
        deps.settings,
        { code, verifier: verifier(key, state) },
        deps.antigravityFetch,
      );
      const scope = await checkOwner();
      const result = await connectSubscriptionCoreAntigravityConnection(deps.db, {
        ...scope,
        encryptionKey: key,
        signIn,
        ...(reconnect ? { reconnect } : {}),
      });
      if (result.kind !== "connected") return redirect("failed");
      await deliverPoolCoreWake(deps, core, result.wake);
      if (!reconnect && result.isNew && from !== scope.workspaceId)
        await turnOnOwnSubscriptionWhereAdded(deps.db, {
          ...scope,
          workspaceId: from,
          connectionId: result.id,
        });
      return redirect("connected");
    } catch {
      // No OAuth code, state, provider body or token in logs or browser URLs.
      return redirect("failed");
    }
  });

  app.delete(`${path}/accounts/:accountId`, async (c) => {
    requireEnabled(deps);
    requireSameOriginBrowserMutation(c, deps);
    const scope = await owner(c, deps, c.req.param("workspaceId"));
    const connectionId = c.req.param("accountId");
    if (!(await readAntigravityAccounts(deps.db, scope)).some((row) => row.id === connectionId))
      throw new HTTPException(404, { message: "Antigravity account not found" });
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
}
