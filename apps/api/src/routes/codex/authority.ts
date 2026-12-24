import * as z from "zod/v4";
import type { CodexFetch, CodexRateLimitResetCredit } from "@opengeni/codex";
import {
  type ApiRouteDeps,
  getManagedSession,
  requireAccessContext,
  requireAccessGrant,
  requireCanonicalLocalAccountAdministrator,
  resolveAccountAdminAuthorizationStamp,
} from "@opengeni/core";
import {
  assertOrganizationCodexAdministrator,
  buildOrganizationCodexAdministratorTokenResolver,
  findOrganizationCodexConnectionForAdministrator,
  nestedPostgresSqlState,
  withSessionRlsActorContext,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { hashCodexBrowserSession } from "../../codex-redemption-security";
import {
  agentActingAsPerson,
  agentActingAsPersonBeforeGrantCheck,
  organizationSettingsPermission,
  requireNotAgent,
} from "../../http/acting-person";
import { isConfiguredDeploymentKeyRequest } from "../../http/auth";
import { requireSameOriginBrowserMutation } from "../../http/browser-mutation-origin";

export type ManagedCookieHuman = {
  subjectId: string;
  browserSessionHash: string;
  /**
   * Admitted as an account administrator without a person (no organization
   * membership to read people, gateways or defaults through).
   */
  accountAdministrator?: true;
  /** An agent acting as this person, on its stand-in session (agentHuman). */
  agent?: true;
};

/**
 * An agent acting as a person, on a stand-in browser session: stable per
 * person, so a sign-in or reset attempt it started stays its own, and never
 * equal to a real browser session's hash.
 */
export async function agentHuman(subjectId: string): Promise<ManagedCookieHuman> {
  return {
    subjectId,
    browserSessionHash: await hashCodexBrowserSession(`agent:${subjectId}`),
    agent: true,
  };
}

export async function managedCookieHuman(
  c: Context,
  deps: ApiRouteDeps,
): Promise<ManagedCookieHuman | null> {
  if (
    deps.settings.productAccessMode !== "managed" ||
    !deps.managedAuth ||
    !c.req.header("cookie") ||
    c.req.header("authorization")
  ) {
    return null;
  }
  const session = await getManagedSession(c, deps.managedAuth, {
    db: deps.db,
    sessionAdapter: deps.managedAuthSessionAdapter,
    sessionSetMode: deps.settings.managedAuthSessionSetMode,
  });
  if (!session?.user?.id || !session.session?.id) return null;
  return {
    subjectId: `user:${session.user.id}`,
    browserSessionHash: await hashCodexBrowserSession(session.session.id),
  };
}

/**
 * The person in this browser, or an agent acting as them. Only for routes that
 * then require the same person's workspace grant; provider sign-in steps keep
 * managedCookieHuman. An agent has no browser session, so its hash never
 * matches a sign-in started in one.
 */
export async function managedHumanOrAgent(
  c: Context,
  deps: ApiRouteDeps,
): Promise<ManagedCookieHuman | null> {
  const human = await managedCookieHuman(c, deps);
  if (human) return human;
  const agent = agentActingAsPersonBeforeGrantCheck(c);
  return agent ? await agentHuman(agent.subjectId) : null;
}

export async function requireOrganizationCodexHuman(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
  options: {
    /** A provider sign-in step: the person does it in the browser, never an agent. */
    providerConsent?: boolean;
    /**
     * Also admit an account administrator the request authenticated as
     * without a person (configured key, account-scoped key, signed
     * delegation with account:admin). Only for routes whose database writes
     * accept the same proof (subscription connections and their settings).
     */
    accountAdministrator?: boolean;
  } = {},
): Promise<ManagedCookieHuman> {
  if (options.providerConsent) requireNotAgent(c, "Signing in to a provider");
  const parsed = z.string().uuid().safeParse(organizationId);
  if (!parsed.success) throw new HTTPException(422, { message: "invalid organization id" });
  let human = await managedCookieHuman(c, deps);
  if (!human) {
    const agent = agentActingAsPerson(c, parsed.data, organizationSettingsPermission(c));
    // An agent has no browser session, so it never matches a sign-in started in one.
    if (agent) human = await agentHuman(agent.subjectId);
  }
  if (
    !human &&
    options.accountAdministrator &&
    (deps.settings.productAccessMode !== "local" || c.req.header("authorization"))
  ) {
    const context = await requireAccessContext(c, deps);
    const stamp = await resolveAccountAdminAuthorizationStamp(c, deps, {
      accountId: parsed.data,
      subjectId: context.subjectId,
    });
    if (stamp) {
      // No browser: a sign-in this principal starts is only ever continued by
      // the same principal, and never matches a person's browser session.
      return {
        subjectId: stamp.actorSubjectId,
        browserSessionHash: await hashCodexBrowserSession(`account-admin:${stamp.actorSubjectId}`),
        accountAdministrator: true,
      };
    }
  }
  if (!human && deps.settings.productAccessMode === "local") {
    const local = await requireCanonicalLocalAccountAdministrator(c, deps, organizationId);
    human = {
      subjectId: local.subjectId,
      browserSessionHash: await hashCodexBrowserSession(`local:${local.subjectId}`),
    };
  }
  if (!human) {
    throw new HTTPException(401, {
      message: "organization administrator session required",
    });
  }
  try {
    // The generic organization administrator check only: after 0680 the
    // legacy organization Codex tables must not be read on this path.
    await assertOrganizationCodexAdministrator(deps.db, {
      organizationId,
      actorSubjectId: human.subjectId,
    });
  } catch (error) {
    const state = nestedPostgresSqlState(error);
    if (state === "42501") {
      throw new HTTPException(403, {
        message: "organization administration is not authorized",
      });
    }
    if (state === "P0002") {
      throw new HTTPException(404, { message: "organization not found" });
    }
    throw error;
  }
  return human;
}

/**
 * The organization's subscription model administrator: an organization
 * owner or admin (or an agent acting as one), or any account administrator
 * the request authenticated as. The subscription writers accept the same
 * set; organization gateways, defaults and reset redemption stay with people.
 */
export async function requireOrganizationSubscriptionAdministrator(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
  options: { providerConsent?: boolean } = {},
): Promise<ManagedCookieHuman> {
  return await requireOrganizationCodexHuman(c, deps, organizationId, {
    ...options,
    accountAdministrator: true,
  });
}

/**
 * The browser-origin rule for organization subscription changes. It guards
 * cookie-authenticated requests. A request carrying its own credential (a
 * bearer token or the deployment access key header) is not authenticated by
 * a cookie and cannot be forged cross-site, as the workspace subscription
 * routes already accept.
 */
export function requireOrganizationSubscriptionMutationOrigin(
  c: Context,
  deps: ApiRouteDeps,
): void {
  if (c.req.header("authorization") || isConfiguredDeploymentKeyRequest(c, deps.settings)) return;
  requireSameOriginBrowserMutation(c, deps);
}

export async function requireCodexAppsHuman(
  c: Context,
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<{ human: ManagedCookieHuman; accountId: string }> {
  if (c.req.header("authorization")) {
    throw new HTTPException(403, {
      message: "authorization bearer is not allowed for Codex Apps designation",
    });
  }
  requireSameOriginBrowserMutation(c, deps);
  const human = await managedHumanOrAgent(c, deps);
  if (!human) {
    throw new HTTPException(401, {
      message: "managed browser session required",
    });
  }
  const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
  if (grant.subjectId !== human.subjectId) {
    throw new HTTPException(403, {
      message: "managed browser identity mismatch",
    });
  }
  return { human, accountId: grant.accountId };
}

export function actionableCredit(
  credit: CodexRateLimitResetCredit,
  nowSeconds = Date.now() / 1000,
) {
  return (
    credit.resetType === "codexRateLimits" &&
    credit.status === "available" &&
    (credit.expiresAt == null || credit.expiresAt > nowSeconds)
  );
}

/**
 * Where an overview reads from. `stored` answers from the account's last saved
 * usage reading and reset count alone, with no provider call: it never waits
 * on the provider or on any other account. `live` (the default) also reads the
 * provider now; clients show `stored` at once and replace it when `live` lands.
 */
export type CodexOverviewSource = "stored" | "live";

/**
 * The account a redemption targets, and how its provider calls are made. A
 * workspace page reaches it through the workspace's pool; the organization
 * page reaches an organization-managed account directly, as an organization
 * administrator, whether or not any workspace uses it.
 */
export type RedemptionTarget = {
  credentialId: string;
  organizationManaged: boolean;
  provider: () => {
    getToken: () => Promise<{
      accessToken: string;
      chatgptAccountId: string | null;
      isFedramp: boolean;
    }>;
    fetch: CodexFetch;
  };
};

/** Ledger and authority reads run as the browser human, never the ambient actor. */
export function asRedemptionHuman<T>(human: ManagedCookieHuman, fn: () => Promise<T>): Promise<T> {
  return withSessionRlsActorContext({ subjectId: human.subjectId }, fn);
}

/** An organization-managed account, read by an organization administrator. */
export async function organizationRedemptionTarget(
  deps: ApiRouteDeps,
  input: { organizationId: string; subjectId: string; credentialId: string },
): Promise<RedemptionTarget> {
  const found = z.uuid().safeParse(input.credentialId).success
    ? await findOrganizationCodexConnectionForAdministrator(deps.db, deps.settings, {
        organizationId: input.organizationId,
        actorSubjectId: input.subjectId,
        credentialId: input.credentialId,
      })
    : null;
  if (!found) throw new HTTPException(404, { message: "codex account not found" });
  return {
    credentialId: found.credentialId,
    organizationManaged: true,
    provider: () => ({
      getToken: () =>
        buildOrganizationCodexAdministratorTokenResolver(deps.db, deps.settings, {
          organizationId: input.organizationId,
          actorSubjectId: input.subjectId,
          credentialId: found.credentialId,
        }).getToken(),
      fetch: (deps.codexFetch ?? fetch) as CodexFetch,
    }),
  };
}

export function coreCodexConnectionScope(
  input: { accountId: string; workspaceId: string },
  subjectId: string,
) {
  return {
    kind: "workspace" as const,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId,
  };
}
