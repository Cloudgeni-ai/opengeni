import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ENTRA_SSO_RETURN_PARAMETER,
  GetEntraSsoResponse,
  StartEntraSsoConnectRequest,
  StartEntraSsoConnectResponse,
  UpdateEntraSsoRequest,
  UpdateEntraSsoResponse,
  type EntraSsoConnection,
} from "@opengeni/contracts/entra-sso";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  deleteEntraSsoConnection,
  EntraSsoConflictError,
  entraSsoOfferedToOrganization,
  getEntraSsoConnection,
  recordEntraSsoJoinActor,
  saveEntraSsoConnection,
  updateEntraSsoConnection,
  type EntraSsoConnectionRow,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { isActiveOrganizationAdmin } from "../auth/entra-sso-sign-in";
import {
  MICROSOFT_AUTHORITY,
  MICROSOFT_CONSUMER_TENANT_ID,
  microsoftAdminConsentTenant,
  microsoftCredentials,
  microsoftTenantAllowed,
  requestMicrosoftToken,
  verifyMicrosoftIdToken,
  type MicrosoftCredentials,
} from "../auth/microsoft-sign-in";
import { ApiHttpError } from "../http/api-error";
import { parseRequestBody } from "../http/request-body";
import { requireOrganizationIntegrationScope } from "./organization-integrations";

/**
 * Organization admins connect their Microsoft Entra tenant for single sign-on
 * (docs/entra-sso.md). Connecting is two Microsoft round trips through the
 * sign-in app's own redirect URI:
 *
 * 1. Admin consent, so everyone in the tenant can sign in without a prompt.
 * 2. A sign-in in exactly that tenant by a tenant administrator (`wids`),
 *    whose access token reads the tenant's verified domains from Microsoft
 *    Graph. Domains come from Entra, so there is no DNS step.
 *
 * The OAuth state is HMAC-signed and binds the step, organization, admin and
 * tenant. The PKCE verifier and OIDC nonce derive from it with the server
 * secret, so nothing is stored between the steps. Each step re-checks that
 * the browser is still that organization admin.
 */

const CALLBACK_PATH = "/v1/sso/microsoft/callback";
const SIGN_IN_SCOPE = "openid profile email User.Read";
const STATE_TTL_MS = 15 * 60_000;
const GRAPH_ORGANIZATION_URL =
  "https://graph.microsoft.com/v1.0/organization?$select=id,displayName,verifiedDomains";
/**
 * Entra roles that may connect a tenant: Global and Privileged Role
 * Administrator. Connecting decides how everyone in the tenant's domains
 * signs in, so the narrower app-administrator roles that can also grant
 * consent are not enough.
 */
const TENANT_ADMIN_ROLES = new Set([
  "62e90394-69f5-4237-9190-012177145e10",
  "e8611ab8-c189-46e8-94e1-60213ab1f814",
]);

const uuid = z.string().uuid();
const State = z
  .object({
    version: z.literal(1),
    step: z.enum(["consent", "verify"]),
    organizationId: uuid,
    subjectId: z.string().min(1).max(1024),
    tenantId: uuid.optional(),
    returnPath: z.string().max(2048),
    nonce: uuid,
    expiresAt: z.number().int(),
  })
  .strict();
type State = z.infer<typeof State>;

type ConnectError =
  | "cancelled"
  | "expired"
  | "consent_failed"
  | "personal_account"
  | "tenant_not_allowed"
  | "not_tenant_admin"
  | "sign_in_failed"
  | "domains_unavailable"
  | "tenant_in_use"
  | "require_sso_on"
  | "not_organization_admin"
  | "sso_not_offered";

function hmac(secret: string, label: string, value: string): Buffer {
  return createHmac("sha256", secret).update(`${label}:${value}`).digest();
}

function mintState(secret: string, state: Omit<State, "version" | "nonce" | "expiresAt">): string {
  const full = State.parse({
    ...state,
    version: 1,
    nonce: randomUUID(),
    expiresAt: Date.now() + STATE_TTL_MS,
  });
  const payload = Buffer.from(JSON.stringify(full)).toString("base64url");
  return `${payload}.${hmac(secret, "entra-sso-state-v1", payload).toString("base64url")}`;
}

function readState(secret: string, token: string | undefined): State | "invalid" | "expired" {
  if (!token || token.length > 4096) return "invalid";
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return "invalid";
  const expected = hmac(secret, "entra-sso-state-v1", payload);
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return "invalid";
  let state: State;
  try {
    state = State.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    return "invalid";
  }
  return state.expiresAt <= Date.now() || state.expiresAt > Date.now() + STATE_TTL_MS
    ? "expired"
    : state;
}

function derived(secret: string, label: string, state: State): string {
  return hmac(secret, label, state.nonce).toString("base64url");
}

/** An app path to return to; anything else returns to the app's home. */
function safeReturnPath(value: string | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/";
  }
  try {
    const url = new URL(value, "https://opengeni.invalid");
    if (url.origin !== "https://opengeni.invalid") return "/";
    url.searchParams.delete(ENTRA_SSO_RETURN_PARAMETER);
    return `${url.pathname}${url.search}`;
  } catch {
    return "/";
  }
}

function projection(row: EntraSsoConnectionRow): EntraSsoConnection {
  return {
    tenantId: row.tenantId,
    tenantName: row.tenantName,
    verifiedDomains: row.verifiedDomains,
    domains: row.domains,
    enabled: row.enabled,
    requireSso: row.requireSso,
    emergencyOwner: row.emergencyOwnerSubjectId,
    connectedBy: row.connectedByLabel,
    connectedAt: row.connectedAt,
    userCount: row.userCount,
    revision: row.revision,
  };
}

function conflict(error: unknown): never {
  if (error instanceof EntraSsoConflictError) {
    const messages: Record<EntraSsoConflictError["code"], string> = {
      tenant_in_use: "This Microsoft tenant is already connected to another organization.",
      domain_in_use: `${error.detail ?? "A domain"} already uses single sign-on in another organization.`,
      domain_not_verified: `${error.detail ?? "A domain"} isn't a verified domain of your Microsoft tenant.`,
      revision_conflict: "Single sign-on changed in the meantime. Reload and try again.",
      not_connected: "Connect your Microsoft tenant first.",
      emergency_owner_required: "Require SSO needs an owner who keeps their password sign-in.",
      require_sso_on: "Turn off Require SSO before connecting a different Microsoft tenant.",
    };
    throw new ApiHttpError(error.code === "revision_conflict" ? 409 : 422, {
      code: error.code === "revision_conflict" ? "conflict" : "validation_failed",
      message: messages[error.code],
      details: { code: error.code },
    });
  }
  throw error;
}

type IntegrationScope = Awaited<ReturnType<typeof requireOrganizationIntegrationScope>>;

function requireOwner(
  context: IntegrationScope["context"],
  accountId: string,
  subjectId: string,
): void {
  const owner = context.accountGrants.some(
    (grant) =>
      grant.accountId === accountId && grant.subjectId === subjectId && grant.role === "owner",
  );
  if (!owner || !subjectId.startsWith("user:")) {
    throw new ApiHttpError(403, {
      code: "forbidden",
      message: "Only an organization owner can do this while Require SSO is on or to turn it on.",
      details: { code: "owner_required" },
    });
  }
}

function requireOffered(offered: boolean): void {
  if (!offered) {
    throw new ApiHttpError(403, {
      code: "forbidden",
      message: "Single sign-on is part of the Enterprise plan. Contact us to turn it on.",
      details: { code: "sso_not_offered" },
    });
  }
}

/**
 * Whether an organization may connect Entra SSO: every organization when the
 * deployment says so (`OPENGENI_ENTRA_SSO_AVAILABILITY=all_organizations`),
 * otherwise only one on the operator-assigned `enterprise` plan.
 */
export async function entraSsoOffered(
  settings: Pick<ApiRouteDeps["settings"], "entraSsoAvailability">,
  planOffers: () => Promise<boolean>,
): Promise<boolean> {
  return settings.entraSsoAvailability === "all_organizations" || (await planOffers());
}

export function registerEntraSsoRoutes(app: Hono, deps: ApiRouteDeps): void {
  const base = "/v1/organizations/:organizationId/sso/microsoft";
  const offeredTo = (accountId: string) =>
    entraSsoOffered(deps.settings, () => entraSsoOfferedToOrganization(deps.db, accountId));
  const credentials = (): MicrosoftCredentials => {
    const value = microsoftCredentials(deps.settings);
    if (!value || !deps.settings.betterAuthSecret) {
      throw new HTTPException(404, { message: "Microsoft sign-in is not set up on this server" });
    }
    return value;
  };
  const redirectUri = () => new URL(CALLBACK_PATH, deps.settings.publicBaseUrl).toString();
  /**
   * SSO adds people as an admin it recorded. When none of them is an active
   * admin any more, the admin viewing the settings takes over.
   */
  const keepJoinActor = async (
    row: EntraSsoConnectionRow,
    accountId: string,
    subjectId: string,
  ): Promise<void> => {
    const recorded = [
      ...new Set(
        [row.connectedBySubjectId, row.updatedBySubjectId, row.emergencyOwnerSubjectId].filter(
          (actor): actor is string => Boolean(actor),
        ),
      ),
    ];
    if (recorded.includes(subjectId)) return;
    for (const actor of recorded) {
      if (await isActiveOrganizationAdmin(deps.db, actor, accountId)) return;
    }
    await recordEntraSsoJoinActor(deps.db, accountId, subjectId);
  };

  app.get(base, async (c) => {
    const { accountId, subjectId } = await requireOrganizationIntegrationScope(
      c,
      deps,
      c.req.param("organizationId"),
    );
    const row = await getEntraSsoConnection(deps.db, accountId);
    if (row && subjectId.startsWith("user:")) {
      await keepJoinActor(row, accountId, subjectId).catch(() => undefined);
    }
    // Shown to organizations it is offered to, and to any that is still connected.
    const offered = row !== null || (await offeredTo(accountId));
    return c.json(
      GetEntraSsoResponse.parse({
        available:
          offered && Boolean(microsoftCredentials(deps.settings) && deps.settings.betterAuthSecret),
        connection: row ? projection(row) : null,
      }),
    );
  });

  app.post(`${base}/connect`, async (c) => {
    const { accountId, subjectId, context } = await requireOrganizationIntegrationScope(
      c,
      deps,
      c.req.param("organizationId"),
    );
    requireOffered(await offeredTo(accountId));
    if ((await getEntraSsoConnection(deps.db, accountId))?.requireSso) {
      requireOwner(context, accountId, subjectId);
    }
    const signInApp = credentials();
    const body = parseRequestBody(
      StartEntraSsoConnectRequest,
      await c.req.json().catch(() => ({})),
      { status: 422 },
    );
    const state = mintState(deps.settings.betterAuthSecret!, {
      step: "consent",
      organizationId: accountId,
      subjectId,
      returnPath: safeReturnPath(body.returnPath),
    });
    const url = new URL(
      `${MICROSOFT_AUTHORITY}/${microsoftAdminConsentTenant(deps.settings.managedAuthMicrosoftTenantId)}/v2.0/adminconsent`,
    );
    url.searchParams.set("client_id", signInApp.clientId);
    url.searchParams.set("scope", "https://graph.microsoft.com/.default");
    url.searchParams.set("redirect_uri", redirectUri());
    url.searchParams.set("state", state);
    return c.json(StartEntraSsoConnectResponse.parse({ url: url.toString() }));
  });

  app.patch(base, async (c) => {
    const { accountId, subjectId, context } = await requireOrganizationIntegrationScope(
      c,
      deps,
      c.req.param("organizationId"),
    );
    const request = parseRequestBody(UpdateEntraSsoRequest, await c.req.json().catch(() => null), {
      status: 422,
    });
    const current = await getEntraSsoConnection(deps.db, accountId);
    const turningOn = request.requireSso === true && !current?.requireSso;
    // Turning SSO or Require SSO on, or adding a domain to SSO that is on (or
    // turned on by this change). Turning them off and removing domains are not.
    const addsDomains = Boolean(
      request.domains?.some((domain) => !current?.domains.includes(domain.trim().toLowerCase())),
    );
    const widens =
      (request.enabled === true && !current?.enabled) ||
      turningOn ||
      (Boolean(request.enabled ?? current?.enabled) && addsDomains);
    // A deployment restricted to another Microsoft tenant signs nobody in from
    // this one (the restriction can come after connecting), so SSO for it could
    // only lock its domains out. Widening it is refused for everyone; turning it
    // off, narrowing it and disconnecting stay available.
    if (
      current &&
      widens &&
      !microsoftTenantAllowed(deps.settings.managedAuthMicrosoftTenantId, current.tenantId)
    ) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message:
          "This Opengeni server only accepts Microsoft sign-in from another tenant, so single sign-on for this tenant can't be turned on or extended. Turn it off or disconnect it.",
        details: { code: "tenant_not_allowed" },
      });
    }
    // Only an owner signed in as themselves turns Require SSO on, and they
    // become the emergency owner who keeps password and passkey sign-in.
    // While it is on, only owners change single sign-on.
    let emergencyOwnerSubjectId: string | undefined;
    if (turningOn || current?.requireSso) requireOwner(context, accountId, subjectId);
    if (turningOn) emergencyOwnerSubjectId = subjectId;
    // Widening SSO needs it offered to the organization; turning it off and
    // removing domains never do, so an organization it stopped being offered
    // to can still release its domains.
    if (widens) requireOffered(await offeredTo(accountId));
    try {
      const result = await updateEntraSsoConnection(deps.db, accountId, {
        expectedRevision: request.expectedRevision,
        ...(request.domains ? { domains: request.domains } : {}),
        ...(request.enabled === undefined ? {} : { enabled: request.enabled }),
        ...(request.requireSso === undefined ? {} : { requireSso: request.requireSso }),
        ...(emergencyOwnerSubjectId ? { emergencyOwnerSubjectId } : {}),
        ...(subjectId.startsWith("user:") ? { actorSubjectId: subjectId } : {}),
      });
      return c.json(
        UpdateEntraSsoResponse.parse({
          connection: projection(result.connection),
          endedSessions: result.endedSessions,
        }),
      );
    } catch (error) {
      conflict(error);
    }
  });

  app.delete(base, async (c) => {
    const { accountId, subjectId, context } = await requireOrganizationIntegrationScope(
      c,
      deps,
      c.req.param("organizationId"),
    );
    if ((await getEntraSsoConnection(deps.db, accountId))?.requireSso) {
      requireOwner(context, accountId, subjectId);
    }
    await deleteEntraSsoConnection(deps.db, accountId);
    return c.body(null, 204);
  });

  app.get(CALLBACK_PATH, async (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    const secret = deps.settings.betterAuthSecret;
    const parsed = secret ? readState(secret, c.req.query("state")) : "invalid";
    if (parsed === "invalid") {
      throw new HTTPException(400, { message: "This Microsoft sign-in link is not valid." });
    }
    const back = (state: State | null, outcome: "connected" | ConnectError) => {
      const url = new URL(state?.returnPath ?? "/", deps.settings.publicBaseUrl);
      url.searchParams.set(ENTRA_SSO_RETURN_PARAMETER, outcome);
      return c.redirect(url.toString(), 303);
    };
    if (parsed === "expired") return back(null, "expired");
    const state = parsed;
    try {
      // The browser must still be the admin who started connecting.
      const scope = await requireOrganizationIntegrationScope(c, deps, state.organizationId);
      if (scope.subjectId !== state.subjectId) return back(state, "not_organization_admin");
      // Require SSO may have turned on since connecting started.
      if ((await getEntraSsoConnection(deps.db, state.organizationId))?.requireSso) {
        requireOwner(scope.context, state.organizationId, scope.subjectId);
      }
    } catch {
      return back(state, "not_organization_admin");
    }
    // SSO may have stopped being offered to the organization since connecting
    // started; a fresh Connect would be refused, so this one is too.
    if (!(await offeredTo(state.organizationId))) return back(state, "sso_not_offered");
    const signInApp = credentials();
    const error = c.req.query("error");
    if (error) return back(state, error === "access_denied" ? "cancelled" : "consent_failed");

    if (state.step === "consent") {
      const tenant = c.req.query("tenant")?.toLowerCase();
      if (c.req.query("admin_consent")?.toLowerCase() !== "true" || !uuid.safeParse(tenant).success)
        return back(state, "consent_failed");
      if (tenant === MICROSOFT_CONSUMER_TENANT_ID) return back(state, "personal_account");
      // A deployment restricted to one tenant signs nobody in from another,
      // so connecting another could only lock its domains out.
      if (!microsoftTenantAllowed(deps.settings.managedAuthMicrosoftTenantId, tenant!)) {
        return back(state, "tenant_not_allowed");
      }
      const next = mintState(secret!, {
        step: "verify",
        organizationId: state.organizationId,
        subjectId: state.subjectId,
        tenantId: tenant,
        returnPath: state.returnPath,
      });
      const verifyState = readState(secret!, next) as State;
      const url = new URL(`${MICROSOFT_AUTHORITY}/${tenant}/oauth2/v2.0/authorize`);
      url.searchParams.set("client_id", signInApp.clientId);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("response_mode", "query");
      url.searchParams.set("redirect_uri", redirectUri());
      url.searchParams.set("scope", SIGN_IN_SCOPE);
      url.searchParams.set("state", next);
      url.searchParams.set("nonce", derived(secret!, "entra-sso-nonce-v1", verifyState));
      url.searchParams.set(
        "code_challenge",
        createHash("sha256")
          .update(derived(secret!, "entra-sso-pkce-v1", verifyState))
          .digest("base64url"),
      );
      url.searchParams.set("code_challenge_method", "S256");
      return c.redirect(url.toString(), 303);
    }

    const tenantId = state.tenantId;
    const code = c.req.query("code");
    if (!tenantId || !code) return back(state, "sign_in_failed");
    // The deployment's tenant setting may have changed since consent.
    if (!microsoftTenantAllowed(deps.settings.managedAuthMicrosoftTenantId, tenantId)) {
      return back(state, "tenant_not_allowed");
    }
    let tokens;
    try {
      tokens = await requestMicrosoftToken(signInApp, tenantId, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(),
        code_verifier: derived(secret!, "entra-sso-pkce-v1", state),
        scope: SIGN_IN_SCOPE,
      });
    } catch {
      return back(state, "sign_in_failed");
    }
    if (!tokens.ok || !tokens.body.id_token || !tokens.body.access_token) {
      return back(state, "sign_in_failed");
    }
    let claims;
    try {
      claims = await verifyMicrosoftIdToken(tokens.body.id_token, {
        clientId: signInApp.clientId,
        tenantId,
        nonce: derived(secret!, "entra-sso-nonce-v1", state),
      });
    } catch {
      return back(state, "sign_in_failed");
    }
    const roles = Array.isArray(claims.wids)
      ? claims.wids.filter((role): role is string => typeof role === "string")
      : [];
    if (!roles.some((role) => TENANT_ADMIN_ROLES.has(role.toLowerCase()))) {
      return back(state, "not_tenant_admin");
    }
    let organization: { displayName?: string; verifiedDomains: string[] };
    try {
      const response = await fetch(GRAPH_ORGANIZATION_URL, {
        headers: {
          authorization: `Bearer ${tokens.body.access_token}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await response.json()) as {
        value?: Array<{ id?: string; displayName?: string; verifiedDomains?: { name?: string }[] }>;
      };
      const tenant = body.value?.find((entry) => entry.id?.toLowerCase() === tenantId);
      if (!response.ok || !tenant) throw new Error("organization_unavailable");
      organization = {
        ...(tenant.displayName ? { displayName: tenant.displayName.slice(0, 256) } : {}),
        verifiedDomains: (tenant.verifiedDomains ?? [])
          .map((domain) => domain.name?.trim().toLowerCase())
          .filter((name): name is string => Boolean(name && name.length <= 253)),
      };
    } catch {
      return back(state, "domains_unavailable");
    }
    const label =
      [claims.preferred_username, claims.email, claims.name].find(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      ) ?? null;
    try {
      await saveEntraSsoConnection(deps.db, {
        accountId: state.organizationId,
        tenantId,
        tenantName: organization.displayName ?? null,
        verifiedDomains: organization.verifiedDomains,
        connectedBySubjectId: state.subjectId,
        connectedByLabel: label?.slice(0, 320) ?? null,
      });
    } catch (saveError) {
      if (saveError instanceof EntraSsoConflictError && saveError.code === "tenant_in_use") {
        return back(state, "tenant_in_use");
      }
      if (saveError instanceof EntraSsoConflictError && saveError.code === "require_sso_on") {
        return back(state, "require_sso_on");
      }
      throw saveError;
    }
    return back(state, "connected");
  });
}

/** The Entra SSO connection state for tests. */
export const entraSsoTesting = { mintState, readState, safeReturnPath };
