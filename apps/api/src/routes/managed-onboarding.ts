import { signupCreditModelIds } from "@opengeni/config";
import {
  ChangeSignupUseCaseRequest,
  ChangeSignupUseCaseResponse,
  CompleteSelfServiceOrganizationSetupRequest,
  CompleteSelfServiceOrganizationSetupResponse,
  CompleteOrganizationUserSetupRequest,
  CompleteOrganizationUserSetupResponse,
  OrganizationUserSetupPreview,
  PreviewOrganizationUserSetupRequest,
  SelfServiceOrganizationOnboardingStatus,
} from "@opengeni/contracts";
import { getManagedSession, type ApiRouteDeps } from "@opengeni/core";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  completeOrganizationUserSetup,
  ensureManagedAccessForUserWithOrganizationMemberships,
  getSelfServiceOrganizationOnboardingState,
  listSelfOrganizationMemberships,
  nestedPostgresSqlState,
  preflightOrganizationUserSetup,
  previewOrganizationUserSetup,
  readOrganizationSignupUseCase,
  recordOrganizationSignupUseCase,
  setOrganizationSignupUseCase,
  SIGNUP_NETWORK_RATE_LIMIT_SQLSTATE,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import {
  organizationUserSetupRequestFingerprint,
  organizationUserSetupTokenDigest,
  selfServiceOrganizationSetupRequestFingerprint,
} from "../auth/organization-user-setup";
import { joinDefaultOrganization } from "../auth/default-organization";
import {
  recordManagedAccountPlacement,
  recordOrganizationSetupOutcome,
} from "../auth/signup-funnel-metrics";
import {
  evaluateSignupNetworkAccountsAfterSetup,
  requestSignupMailSignal,
  requestSignupNetworkSource,
  signupNetworkRateLimitError,
} from "../auth/signup-network";
import { hashManagedAuthPassword } from "../auth/managed-auth";
import {
  MANAGED_AUTH_PASSWORD_COMPROMISED_CODE,
  MANAGED_AUTH_PASSWORD_COMPROMISED_MESSAGE,
  managedAuthBreachedPasswordCheckEnabled,
  managedAuthPasswordBreached,
  type PasswordBreachLookup,
} from "../auth/password-breach";
import { trustedRequestSourceRateLimitKey } from "../http/request-source";
import { parseRequestBody, parseRequestJson, requestValidationError } from "../http/request-body";

export type ManagedOnboardingRouteOptions = {
  accountSetupLimiter?: { take(key: string): boolean };
  hashPassword?: (password: string) => Promise<string>;
  /** Breached-password lookup; Have I Been Pwned unless a test replaces it. */
  passwordBreachLookup?: PasswordBreachLookup;
};

const completedSetupReplayPasswordHash = `completed-replay:${"0".repeat(64)}`;

export function registerManagedOnboardingRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: ManagedOnboardingRouteOptions = {},
): void {
  const accountSetupLimiter = options.accountSetupLimiter ?? new PublicSetupRateLimiter();
  const hashPassword = options.hashPassword ?? hashManagedAuthPassword;
  // Back from a later onboarding step, after the organization exists: the
  // person's new answer becomes their current one, only in an organization
  // they actively belong to.
  app.put("/v1/auth/organization-onboarding/use-case", async (context) => {
    const session = await requireManagedHuman(context, deps);
    const payload = await parseRequestJson(context, ChangeSignupUseCaseRequest, {
      status: 422,
      message: "invalid signup use case",
    });
    try {
      const { organizationMemberships } =
        await ensureManagedAccessForUserWithOrganizationMemberships(deps.db, {
          userId: session.user.id,
          email: session.user.email,
          name: session.user.name,
          emailVerified: session.user.emailVerified,
          provisionFallbackOrganization: false,
        });
      if (
        !organizationMemberships.some(
          (membership) => membership.organizationId === payload.organizationId,
        )
      ) {
        throw new HTTPException(403, { message: "organization membership is not active" });
      }
      return context.json(
        ChangeSignupUseCaseResponse.parse({
          useCase: await setOrganizationSignupUseCase(deps.db, {
            organizationId: payload.organizationId,
            subjectId: `user:${session.user.id}`,
            useCase: payload.useCase,
          }),
        }),
      );
    } catch (error) {
      const sqlState = nestedPostgresSqlState(error);
      if (sqlState === "42501") {
        throw new HTTPException(403, { message: "organization membership is not active" });
      }
      if (sqlState === "22023") {
        throw new HTTPException(422, { message: "invalid signup use case" });
      }
      throw error;
    }
  });

  app.get("/v1/auth/organization-onboarding", async (context) => {
    const session = await requireManagedHuman(context, deps);
    // A deployment's default organization replaces onboarding: the person
    // joins it here when their sign-in has not already, so this answers
    // "complete" and every client (any version) skips organization setup.
    await joinDefaultOrganization(
      deps.db,
      deps.settings,
      { authUserId: session.user.id },
      deps.observability,
    );
    return context.json(
      SelfServiceOrganizationOnboardingStatus.parse({
        state: await getSelfServiceOrganizationOnboardingState(deps.db, {
          authUserId: session.user.id,
          email: session.user.email,
          emailVerified: session.user.emailVerified,
        }),
      }),
    );
  });

  app.post("/v1/auth/organization-onboarding", async (context) => {
    const session = await requireManagedHuman(context, deps);
    const parsed = CompleteSelfServiceOrganizationSetupRequest.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      recordOrganizationSetupOutcome(deps.observability, "failed");
      throw requestValidationError(parsed.error, "body", {
        status: 422,
        message: "invalid organization setup request",
      });
    }
    const organizationName = parsed.data.organizationName.trim();
    // A client that showed setup before the person joined the default
    // organization gets "no longer available; refresh" instead of a second
    // organization of their own.
    await joinDefaultOrganization(
      deps.db,
      deps.settings,
      { authUserId: session.user.id },
      deps.observability,
    );
    // A replay of a completed setup (the person is already in it) is not a
    // second join, so it doesn't log one.
    const firstOrganization = await listSelfOrganizationMemberships(
      deps.db,
      `user:${session.user.id}`,
    ).then(
      (memberships) => memberships.length === 0,
      () => false,
    );
    // Bounded and failing open (migration 1493): only the flag is recorded.
    // Started now so the MX lookup overlaps the fingerprint; never throws.
    const pendingSignupMailSignal = requestSignupMailSignal(session.user.email, deps.settings);
    try {
      const requestFingerprint = await selfServiceOrganizationSetupRequestFingerprint({
        authUserId: session.user.id,
        organizationName,
      });
      // Keyed hashes only; the receipt trigger records them for a new
      // organization and applies the per-network rate limit (migration 1354).
      const signupNetwork = requestSignupNetworkSource(context, deps.settings);
      const { setup, evaluateAccountIds } =
        await completeSelfServiceOrganizationSetupWithSignupNetwork(deps.db, {
          authUserId: session.user.id,
          actorSubjectId: `user:${session.user.id}`,
          organizationName,
          operationId: parsed.data.operationId,
          requestFingerprint,
          trialCreditModelIds: signupCreditModelIds(deps.settings),
          trialCreditsEnabled:
            deps.settings.productAccessMode === "managed" &&
            deps.settings.verifiedSignupTrialCreditsEnabled,
          signupNetwork,
          signupMailSignal: await pendingSignupMailSignal,
          ownerEmail: session.user.email,
        });
      const completed = CompleteSelfServiceOrganizationSetupResponse.parse(setup);
      // Committed. Evaluate this organization and recent same-network ones,
      // each in its own account transaction, so reserve accounts of a burst
      // are held before they spend. Best-effort: Free issuance and admission
      // evaluate each account lazily anyway.
      await evaluateSignupNetworkAccountsAfterSetup(deps.db, evaluateAccountIds);
      // An idempotent replay of the same operation returns the same committed
      // setup and is counted again; clients retry only on an ambiguous response.
      recordOrganizationSetupOutcome(deps.observability, "created");
      if (firstOrganization) {
        recordManagedAccountPlacement(deps.observability, {
          event: "organization_joined",
          authUserId: session.user.id,
          organizationId: completed.organizationId,
          via: "self_created",
        });
      }
      if (parsed.data.useCase) {
        // The organization is already committed, so a failure to keep the
        // signup answer must not fail its setup. The first answer is kept
        // for analytics; the current one is what the app follows.
        const answer = {
          organizationId: completed.organizationId,
          subjectId: `user:${session.user.id}`,
          useCase: parsed.data.useCase,
        };
        await recordOrganizationSignupUseCase(deps.db, answer).catch((error: unknown) => {
          console.warn("[api] could not record the signup use case", {
            sqlState: nestedPostgresSqlState(error) ?? null,
          });
        });
        // An idempotent replay of setup keeps an answer changed since.
        await readOrganizationSignupUseCase(deps.db, answer)
          .then((current) => (current ? null : setOrganizationSignupUseCase(deps.db, answer)))
          .catch((error: unknown) => {
            console.warn("[api] could not keep the current signup use case", {
              sqlState: nestedPostgresSqlState(error) ?? null,
            });
          });
      }
      return context.json(completed);
    } catch (error) {
      const sqlState = nestedPostgresSqlState(error);
      recordOrganizationSetupOutcome(
        deps.observability,
        sqlState === SIGNUP_NETWORK_RATE_LIMIT_SQLSTATE ? "rate_limited" : "failed",
      );
      if (sqlState === SIGNUP_NETWORK_RATE_LIMIT_SQLSTATE) {
        throw signupNetworkRateLimitError();
      }
      if (sqlState === "22023") {
        throw new HTTPException(422, {
          message: "invalid organization setup request",
        });
      }
      if (sqlState === "42501") {
        throw new HTTPException(403, {
          message: "verified managed user required",
        });
      }
      if (sqlState === "23505" || sqlState === "55000") {
        throw new HTTPException(409, {
          message: "organization setup is no longer available; refresh to continue",
        });
      }
      throw error;
    }
  });

  app.post("/v1/auth/organization-setup/preview", async (context) => {
    if (deps.settings.productAccessMode !== "managed" || !deps.managedAuth) {
      throw new HTTPException(404, { message: "account setup is unavailable" });
    }
    enforceAccountSetupRateLimit(context, deps, accountSetupLimiter);
    const parsed = parseRequestBody(
      PreviewOrganizationUserSetupRequest,
      await context.req.json().catch(() => null),
      { status: 422, message: "invalid account setup preview request" },
    );
    return context.json(
      OrganizationUserSetupPreview.parse(
        await previewOrganizationUserSetup(
          deps.db,
          await organizationUserSetupTokenDigest(parsed.token),
        ),
      ),
    );
  });

  app.post("/v1/auth/organization-setup", async (context) => {
    if (deps.settings.productAccessMode !== "managed" || !deps.managedAuth) {
      throw new HTTPException(404, { message: "account setup is unavailable" });
    }
    enforceAccountSetupRateLimit(context, deps, accountSetupLimiter);
    const parsed = parseRequestBody(
      CompleteOrganizationUserSetupRequest,
      await context.req.json().catch(() => null),
      { status: 422, message: "invalid account setup request" },
    );
    const name = parsed.name.trim();
    const tokenDigest = await organizationUserSetupTokenDigest(parsed.token);
    const preflight = await preflightOrganizationUserSetup(deps.db, tokenDigest);
    if (preflight === "unavailable") {
      throw new HTTPException(404, {
        message: "account setup link is invalid, expired, or already belongs to an account",
      });
    }
    const requestFingerprint = await organizationUserSetupRequestFingerprint(deps.settings, {
      tokenDigest,
      name,
      password: parsed.password,
    });
    if (
      preflight !== "completed" &&
      (await managedAuthPasswordBreached(parsed.password, {
        enabled: managedAuthBreachedPasswordCheckEnabled(deps.settings),
        ...(options.passwordBreachLookup ? { lookup: options.passwordBreachLookup } : {}),
        onUnavailable: (reason) =>
          deps.observability?.warn("Breached-password lookup unavailable", { reason }),
      }))
    ) {
      return context.json(
        {
          code: MANAGED_AUTH_PASSWORD_COMPROMISED_CODE,
          message: MANAGED_AUTH_PASSWORD_COMPROMISED_MESSAGE,
        },
        422,
      );
    }
    const passwordHash =
      preflight === "completed"
        ? completedSetupReplayPasswordHash
        : await hashPassword(parsed.password);
    const authUserId = crypto.randomUUID();
    try {
      const completed = CompleteOrganizationUserSetupResponse.parse(
        await completeOrganizationUserSetup(deps.db, {
          tokenDigest,
          operationId: parsed.operationId,
          requestFingerprint,
          authUserId,
          name,
          passwordHash,
        }),
      );
      if (preflight === "pending") {
        // A new account, created inside the invitation's organization. A
        // replay of a completed setup created nothing, so logs nothing.
        const [membership] = await listSelfOrganizationMemberships(
          deps.db,
          `user:${authUserId}`,
        ).catch(() => []);
        if (membership) {
          recordManagedAccountPlacement(deps.observability, {
            event: "account_created",
            authUserId,
            organizationId: membership.organizationId,
            via: "invitation",
          });
        }
      }
      return context.json(completed);
    } catch (error) {
      const sqlState = nestedPostgresSqlState(error);
      if (sqlState === "22023") {
        throw new HTTPException(422, {
          message: "invalid account setup request",
        });
      }
      if (sqlState === "23505") {
        throw new HTTPException(409, {
          message: "account setup request changed; reopen the original link and try again",
        });
      }
      if (sqlState === "P0002" || sqlState === "42501" || sqlState === "55000") {
        throw new HTTPException(404, {
          message: "account setup link is invalid, expired, or already belongs to an account",
        });
      }
      throw error;
    }
  });
}

function enforceAccountSetupRateLimit(
  context: Context,
  deps: ApiRouteDeps,
  limiter: { take(key: string): boolean },
): void {
  let allowed = false;
  try {
    allowed = limiter.take(trustedRequestSourceRateLimitKey(context, deps.settings));
  } catch {
    // A public credential-setting endpoint must fail closed if its abuse gate
    // cannot make a decision.
  }
  if (!allowed) {
    throw new HTTPException(429, { message: "too many account setup requests; slow down" });
  }
}

/**
 * Bounded application-tier protection for the public setup bearer endpoint.
 * The global bucket prevents spoofed/high-cardinality client keys from
 * multiplying password-hash work, while the per-client bucket limits bursts.
 * A full key map rejects new clients until an idle bucket can be pruned.
 * A request spends a token from both buckets only when both admit it, so a
 * client its own bucket refuses never drains the capacity others share.
 */
export class PublicSetupRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private global: { tokens: number; updatedAt: number };

  constructor(
    private readonly options: {
      globalCapacity?: number;
      globalRefillPerSecond?: number;
      clientCapacity?: number;
      clientRefillPerSecond?: number;
      maxClientKeys?: number;
      now?: () => number;
    } = {},
  ) {
    this.global = {
      tokens: options.globalCapacity ?? 50,
      updatedAt: options.now?.() ?? Date.now(),
    };
  }

  take(key: string): boolean {
    const now = this.options.now?.() ?? Date.now();
    const clientCapacity = this.options.clientCapacity ?? 5;
    const clientRefillPerSecond = this.options.clientRefillPerSecond ?? 0.1;
    const maxClientKeys = this.options.maxClientKeys ?? 2_048;
    let bucket = this.buckets.get(key);
    if (!bucket && this.buckets.size >= maxClientKeys) {
      for (const [candidateKey, candidate] of this.buckets) {
        refillSetupRateLimitBucket(candidate, clientCapacity, clientRefillPerSecond, now);
        if (candidate.tokens >= clientCapacity) this.buckets.delete(candidateKey);
      }
      if (this.buckets.size >= maxClientKeys) return false;
    }
    bucket ??= { tokens: clientCapacity, updatedAt: now };
    refillSetupRateLimitBucket(bucket, clientCapacity, clientRefillPerSecond, now);
    if (bucket.tokens < 1) return false;
    refillSetupRateLimitBucket(
      this.global,
      this.options.globalCapacity ?? 50,
      this.options.globalRefillPerSecond ?? 5,
      now,
    );
    if (this.global.tokens < 1) return false;
    bucket.tokens -= 1;
    this.global.tokens -= 1;
    this.buckets.set(key, bucket);
    return true;
  }
}

function refillSetupRateLimitBucket(
  bucket: { tokens: number; updatedAt: number },
  capacity: number,
  refillPerSecond: number,
  now: number,
): void {
  const elapsedSeconds = Math.max(0, (now - bucket.updatedAt) / 1_000);
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSeconds * refillPerSecond);
  bucket.updatedAt = now;
}

async function requireManagedHuman(context: Context, deps: ApiRouteDeps) {
  if (
    deps.settings.productAccessMode !== "managed" ||
    !deps.managedAuth ||
    !context.req.header("cookie") ||
    context.req.header("authorization")
  ) {
    throw new HTTPException(401, { message: "managed human session required" });
  }
  const session = await getManagedSession(context, deps.managedAuth, {
    db: deps.db,
    sessionAdapter: deps.managedAuthSessionAdapter,
    sessionSetMode: deps.settings.managedAuthSessionSetMode,
  });
  if (!session?.user) {
    throw new HTTPException(401, { message: "managed human session required" });
  }
  return session;
}
