import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_REDIRECT_URL,
  CLAUDE_OAUTH_TOKEN_URL,
  CLAUDE_OAUTH_SCOPES,
  ClaudeOAuthTokenResponse,
  ClaudeSubscriptionCredential,
  claudeAuthorizationUrl,
  claudeSubscriptionPlanUpdate,
} from "@opengeni/config";
import {
  ClaudeSubscriptionOAuthStartResponse,
  ClaudeSubscriptionOAuthCompleteResponse,
  ClaudeProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { requireEnvironmentEncryption, type ApiRouteDeps } from "@opengeni/core";
import {
  consumeIntegrationOAuthPendingState,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  loadIntegrationOAuthPendingState,
  resolveSubscriptionAdministration,
  storeIntegrationOAuthPendingState,
  withRlsContext,
} from "@opengeni/db";
import { readResponseJsonBounded } from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { offerClaudeDefaultModels } from "./claude-default-models";
import { prepareClaudeSubscriptionCredential } from "./claude-workspace-connection";
import {
  fetchClaudeSubscriptionProfile,
  parseClaudeSubscriptionProfile,
} from "./claude-subscription-profile";
import {
  claudeCoreAccount,
  connectClaudeCore,
  deliverClaudeCoreWake,
} from "./claude-subscription-core";
import { turnOnOwnSubscriptionWhereAdded } from "./own-subscription-turned-on";

export type ClaudeOAuthScope = {
  accountId: string;
  workspaceId: string | null;
  actorSubjectId: string;
  browserSessionHash: string;
};
const AttemptScope = z
  .object({
    purpose: z.literal("claude-subscription-oauth"),
    accountId: z.string().uuid(),
    workspaceId: z.string().uuid().nullable(),
    actorSubjectId: z.string().min(1),
    browserSessionHash: z.string().min(1),
    poolScope: z.enum(["organization", "workspace", "user"]),
    credentialId: z.string().uuid().nullable(),
    credentialVersion: z.number().int().nonnegative(),
    authoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1.nullable(),
    /**
     * Started on the shared core (C2b). An attempt completes only on the
     * runtime it started on; an older pod's strict schema rejects the key
     * (410, start again), which fails closed too.
     */
    runtime: z.literal("core").optional(),
  })
  .strict();
const Attempt = z.discriminatedUnion("stage", [
  AttemptScope.extend({
    stage: z.literal("pending"),
    state: z.string().min(32).max(128),
    verifier: z.string().min(32).max(128),
  }),
  AttemptScope.extend({ stage: z.literal("complete") }),
]);
const Tokens = ClaudeOAuthTokenResponse.extend({
  refresh_token: z.string().min(1).max(16384),
  account: z.object({ uuid: z.string().uuid() }).passthrough().optional(),
}).passthrough();
function same(left: string, right: string) {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
const changed = () =>
  new HTTPException(409, { message: "Claude account changed during sign-in. Start again." });
/**
 * Claude on the shared core for this attempt (the route read the `claude`
 * provider route). A core attempt records `runtime: "core"`, names the
 * canonical connection and its row version, and carries no v1 authority
 * snapshot; an attempt completes only on the runtime it started on, so one
 * started on the legacy path (adding or reconnecting) never writes a core
 * connection, nor a core one a legacy row (409, start again).
 */
export type ClaudeOAuthCore = { connectedBySubjectId: string | null };

/**
 * Where the attempt's account lives: the route's place (a private account's
 * owner's Personal workspace), else the scope's own workspace. The attempt
 * itself stays bound to the scope the person signs in from.
 */
function placed(
  scope: ClaudeOAuthScope,
  place: string | null | undefined | void,
): ClaudeOAuthScope {
  return place ? { ...scope, workspaceId: place } : scope;
}

async function coreTarget(deps: ApiRouteDeps, scope: ClaudeOAuthScope, credentialId: string) {
  const account = await claudeCoreAccount(
    deps,
    { accountId: scope.accountId, workspaceId: scope.workspaceId, subjectId: scope.actorSubjectId },
    credentialId,
  );
  return account ? { account, authoritySnapshot: null } : null;
}

export async function startClaudeSubscriptionOAuth(
  deps: ApiRouteDeps,
  scope: ClaudeOAuthScope,
  input: { scope?: "workspace" | "user" | undefined; reconnectAccountId?: string | undefined } = {},
  core: ClaudeOAuthCore | null = { connectedBySubjectId: null },
  place: string | null = null,
) {
  if (!core) throw changed();
  const key = requireEnvironmentEncryption(deps.settings);
  const poolScope = scope.workspaceId ? (input.scope ?? "workspace") : "organization";
  const current = input.reconnectAccountId
    ? await coreTarget(deps, placed(scope, place), input.reconnectAccountId)
    : null;
  if (input.reconnectAccountId && (!current || current.account.scope !== poolScope))
    throw changed();
  const verifier = randomBytes(32).toString("base64url"),
    state = randomBytes(32).toString("base64url");
  const id = randomUUID(),
    expiresAt = new Date(Date.now() + 10 * 60_000);
  const attempt = Attempt.parse({
    stage: "pending",
    purpose: "claude-subscription-oauth",
    ...scope,
    poolScope,
    state,
    verifier,
    credentialId: current?.account.id ?? null,
    credentialVersion: current?.account.version ?? 0,
    authoritySnapshot: current?.authoritySnapshot ?? null,
    runtime: "core",
  });
  await storeIntegrationOAuthPendingState(deps.db, {
    ...scope,
    id,
    expiresAt,
    stateEncrypted: encryptEnvironmentValue(key, JSON.stringify(attempt)),
  });
  return ClaudeSubscriptionOAuthStartResponse.parse({
    attemptId: id,
    expiresAt: expiresAt.toISOString(),
    authorizationUrl: claudeAuthorizationUrl({
      state,
      challenge: createHash("sha256").update(verifier).digest("base64url"),
    }),
  });
}

/** Each attempt adds one account or reconnects one exact, generation-fenced target. */
export async function completeClaudeSubscriptionOAuth(
  deps: ApiRouteDeps,
  scope: ClaudeOAuthScope,
  input: { attemptId: string; code: string },
  /** Re-checks the caller's authority; answers where the account lives (null: the scope's own). */
  reauthorize: (poolScope?: "workspace" | "user" | "organization") => Promise<string | null | void>,
  fetchImpl: typeof fetch = globalThis.fetch,
  core: ClaudeOAuthCore | null = { connectedBySubjectId: null },
) {
  if (!core) throw changed();
  const key = requireEnvironmentEncryption(deps.settings);
  const encrypted = await loadIntegrationOAuthPendingState(deps.db, {
    ...scope,
    id: input.attemptId,
  });
  const parsed = (() => {
    try {
      return Attempt.safeParse(JSON.parse(decryptEnvironmentValue(key, encrypted!)));
    } catch {
      return { success: false as const };
    }
  })();
  if (!parsed.success)
    throw new HTTPException(410, {
      message: "Claude sign-in expired or was already used. Start again.",
    });
  const attempt = parsed.data;
  if (
    attempt.accountId !== scope.accountId ||
    attempt.workspaceId !== scope.workspaceId ||
    attempt.actorSubjectId !== scope.actorSubjectId ||
    !same(attempt.browserSessionHash, scope.browserSessionHash)
  )
    throw new HTTPException(403, {
      message: "Complete Claude sign-in in the browser where you started it.",
    });
  if (attempt.runtime !== "core") throw changed();
  const where = placed(scope, await reauthorize(attempt.poolScope));
  const current = attempt.credentialId ? await coreTarget(deps, where, attempt.credentialId) : null;
  if (
    attempt.credentialId &&
    (!current ||
      current.account.version !== attempt.credentialVersion ||
      current.account.scope !== attempt.poolScope ||
      JSON.stringify(current.authoritySnapshot) !== JSON.stringify(attempt.authoritySnapshot))
  )
    throw changed();
  if (attempt.stage === "complete")
    return ClaudeSubscriptionOAuthCompleteResponse.parse({
      connected: true,
      accountId: attempt.credentialId,
      scope: attempt.poolScope,
      credentialVersion: attempt.credentialVersion,
    });
  const parts = input.code.trim().split("#");
  if (parts.length !== 2 || !parts[0] || !same(parts[1]!, attempt.state))
    throw new HTTPException(422, {
      message: "Copy the full authorization code from the Claude page.",
    });
  if (
    !(await consumeIntegrationOAuthPendingState(deps.db, {
      ...scope,
      id: input.attemptId,
      stateEncrypted: encrypted!,
    }))
  )
    throw new HTTPException(410, {
      message: "Claude sign-in expired or was already used. Start again.",
    });
  let tokens: z.infer<typeof Tokens>;
  try {
    const signal = AbortSignal.timeout(30_000);
    const response = await fetchImpl(CLAUDE_OAUTH_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: CLAUDE_OAUTH_CLIENT_ID,
        redirect_uri: CLAUDE_OAUTH_REDIRECT_URL,
        code: parts[0],
        code_verifier: attempt.verifier,
        state: attempt.state,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Token exchange refused");
    }
    tokens = Tokens.parse(
      await readResponseJsonBounded(response, 64 * 1024, "Claude sign-in", { signal }),
    );
    if (!CLAUDE_OAUTH_SCOPES.every((required) => tokens.scope.split(/\s+/).includes(required)))
      throw new Error("Required scopes missing");
  } catch {
    throw new HTTPException(502, {
      message: "Claude sign-in could not be completed. Start sign-in again.",
    });
  }
  const scopes = tokens.scope.split(/\s+/).filter(Boolean);
  const direct = parseClaudeSubscriptionProfile({
    account: tokens.account,
    organization: tokens.organization,
  });
  const profile = await fetchClaudeSubscriptionProfile(tokens.access_token, scopes, fetchImpl);
  if (tokens.account && profile && tokens.account.uuid !== profile.accountUuid)
    throw new HTTPException(502, {
      message: "Claude returned inconsistent account details. Start sign-in again.",
    });
  const accountUuid = tokens.account?.uuid ?? profile?.accountUuid ?? "";
  if (
    current?.account.providerAccountId &&
    !/^(setup|oauth):/.test(current.account.providerAccountId) &&
    current.account.providerAccountId !== accountUuid
  )
    throw new HTTPException(409, {
      message:
        "Sign in to the same Claude account to reconnect. Use Add account for a different subscription.",
    });
  if (placed(scope, await reauthorize(attempt.poolScope)).workspaceId !== where.workspaceId)
    throw changed();
  const expiresAt = new Date(Date.now() + tokens.expires_in * 1000);
  const bundle = ClaudeSubscriptionCredential.parse({
    ...JSON.parse(
      prepareClaudeSubscriptionCredential(
        deps.settings,
        where.workspaceId ? "workspace:" + where.workspaceId : "organization:" + where.accountId,
        tokens.access_token,
      ),
    ),
    identity: {
      accountUuid,
      deviceId: createHmac("sha256", key)
        .update("claude-device:" + (where.workspaceId ?? where.accountId))
        .digest("hex"),
    },
    oauth: { refreshToken: tokens.refresh_token, expiresAt: expiresAt.toISOString(), scopes },
  });
  const providerAccountId =
    accountUuid || "oauth:" + createHmac("sha256", key).update(tokens.access_token).digest("hex");

  const personal = attempt.poolScope === "user";
  // Before the transaction: it must not wait for a second connection.
  const administration = await resolveSubscriptionAdministration({
    accountId: where.accountId,
    subjectId: where.actorSubjectId,
  });
  const saved = await withRlsContext(deps.db, scope, async (tx) => {
    const connected = await connectClaudeCore(
      tx,
      {
        accountId: where.accountId,
        workspaceId: where.workspaceId,
        subjectId: where.actorSubjectId,
        ...(personal ? { personal: true } : {}),
        encryptionKey: key,
        credential: bundle,
        providerAccountId,
        accountEmail: profile?.email ?? direct?.email ?? null,
        planType: claudeSubscriptionPlanUpdate(
          profile?.plan ?? direct?.plan ?? null,
          current?.account.planType,
        ),
        label: current?.account.label ?? null,
        connectedBySubjectId: core.connectedBySubjectId,
        administration,
        ...(current
          ? {
              reconnectTarget: {
                connectionId: current.account.id,
                expectedVersion: current.account.version,
                providerAccountId: current.account.providerAccountId,
              },
            }
          : {}),
      },
      "Claude account changed during sign-in. Start again.",
    );
    await storeIntegrationOAuthPendingState(tx, {
      ...scope,
      id: input.attemptId,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      stateEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          purpose: "claude-subscription-oauth",
          ...scope,
          stage: "complete",
          poolScope: attempt.poolScope,
          credentialId: connected.id,
          credentialVersion: connected.version,
          authoritySnapshot: null,
          runtime: "core",
        }),
      ),
    });
    return connected;
  });
  await deliverClaudeCoreWake(deps, saved.wake);
  // Their own account added from a shared workspace starts turned on there
  // for the messages they send (D-53).
  if (personal && scope.workspaceId && where.workspaceId && scope.workspaceId !== where.workspaceId)
    await turnOnOwnSubscriptionWhereAdded(deps.db, {
      accountId: where.accountId,
      workspaceId: scope.workspaceId,
      subjectId: where.actorSubjectId,
      connectionId: saved.id,
    });
  await offerClaudeDefaultModels(deps, {
    ...(where.workspaceId
      ? { accountId: where.accountId, workspaceId: where.workspaceId }
      : { organizationId: where.accountId }),
    actorSubjectId: where.actorSubjectId,
    providerKind: "claude_subscription",
  });
  return ClaudeSubscriptionOAuthCompleteResponse.parse({
    connected: true,
    accountId: saved.id,
    scope: attempt.poolScope,
    credentialVersion: saved.version,
  });
}
