import { createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import type { Settings } from "@opengeni/config";
import type { MicrosoftEntraIDProfile, MicrosoftOptions } from "better-auth/social-providers";
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from "jose";

/**
 * Microsoft sign-in (Better Auth's built-in `microsoft` provider) through one
 * Entra app, multi-tenant by default or single-tenant with
 * OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID, plus the token helpers Entra ID
 * single sign-on uses (docs/entra-sso.md).
 *
 * People are identified by Entra tenant and object ID (`tid:oid`), never by
 * email. An email is verified only when Entra says its domain is verified for
 * the tenant (`xms_edov`), when it is a personal Microsoft account, or when the
 * tenant's organization turned on SSO for that domain.
 */

export const MICROSOFT_AUTHORITY = "https://login.microsoftonline.com";
/** Microsoft's fixed tenant of personal (consumer) Microsoft accounts. */
export const MICROSOFT_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
const KEYS_URL = new URL(`${MICROSOFT_AUTHORITY}/common/discovery/v2.0/keys`);
const REQUEST_TIMEOUT_MS = 10_000;
const ASSERTION_LIFETIME_SECONDS = 300;
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

type MicrosoftCredentialSettings = Pick<
  Settings,
  | "managedAuthMicrosoftClientId"
  | "managedAuthMicrosoftPrivateKey"
  | "managedAuthMicrosoftCertificateThumbprint"
  | "managedAuthMicrosoftClientSecret"
  | "managedAuthMicrosoftTenantId"
>;

export type MicrosoftCredentials = {
  clientId: string;
  /**
   * The one tenant a single-tenant app registration signs in, lowercase.
   * Unset for a multi-tenant app.
   */
  tenantId?: string;
  /** A certificate-signed client assertion (preferred) or a client secret. */
  auth:
    | { kind: "certificate"; privateKey: KeyObject; thumbprint: string }
    | { kind: "secret"; clientSecret: string };
};

const credentialCache = new WeakMap<object, MicrosoftCredentials | null>();

export function microsoftCredentials(
  settings: MicrosoftCredentialSettings,
): MicrosoftCredentials | null {
  const cached = credentialCache.get(settings);
  if (cached !== undefined) return cached;
  const {
    managedAuthMicrosoftClientId: clientId,
    managedAuthMicrosoftPrivateKey: pem,
    managedAuthMicrosoftCertificateThumbprint: thumbprint,
    managedAuthMicrosoftClientSecret: clientSecret,
    managedAuthMicrosoftTenantId: tenantId,
  } = settings;
  const tenant = tenantId ? { tenantId: tenantId.toLowerCase() } : {};
  let credentials: MicrosoftCredentials | null = null;
  if (clientId && pem && thumbprint) {
    credentials = {
      clientId,
      ...tenant,
      auth: {
        kind: "certificate",
        privateKey: microsoftPrivateKey(pem),
        thumbprint: sha256Thumbprint(thumbprint),
      },
    };
  } else if (clientId && clientSecret) {
    credentials = { clientId, ...tenant, auth: { kind: "secret", clientSecret } };
  }
  credentialCache.set(settings, credentials);
  return credentials;
}

function microsoftPrivateKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem.replaceAll("\\n", "\n"));
    if (key.asymmetricKeyType !== "rsa") throw new Error();
    return key;
  } catch {
    throw new Error(
      "OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY must contain an RSA PEM private key",
    );
  }
}

/** The certificate's SHA-256 thumbprint as base64url (`x5t#S256`); hex is accepted too. */
function sha256Thumbprint(value: string): string {
  const trimmed = value.trim().replaceAll(":", "");
  if (/^[0-9a-fA-F]{64}$/u.test(trimmed)) return Buffer.from(trimmed, "hex").toString("base64url");
  if (/^[A-Za-z0-9_-]{43}$/u.test(trimmed)) return trimmed;
  throw new Error(
    "OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT must be the certificate's SHA-256 thumbprint (hex or base64url)",
  );
}

export function microsoftTokenEndpoint(tenant: string): string {
  return `${MICROSOFT_AUTHORITY}/${tenant}/oauth2/v2.0/token`;
}

/**
 * Where an organization admin grants the app consent: any work tenant, or
 * only its own tenant for a single-tenant app registration.
 */
export function microsoftAdminConsentUrl(credentials: Pick<MicrosoftCredentials, "tenantId">): URL {
  return new URL(
    `${MICROSOFT_AUTHORITY}/${credentials.tenantId ?? "organizations"}/v2.0/adminconsent`,
  );
}

/** Whether the app signs people in from this tenant. */
export function microsoftTenantAllowed(
  credentials: Pick<MicrosoftCredentials, "tenantId">,
  tenant: string,
): boolean {
  return !credentials.tenantId || credentials.tenantId === tenant.toLowerCase();
}

/** An RFC 7523 client assertion signed with the app's certificate (Entra's certificate credential). */
export function microsoftClientAssertion(
  credentials: MicrosoftCredentials,
  tokenEndpoint: string,
  now = Date.now,
): string {
  if (credentials.auth.kind !== "certificate") throw new Error("No Microsoft certificate");
  const issuedAt = Math.floor(now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = `${encode({ alg: "RS256", typ: "JWT", "x5t#S256": credentials.auth.thumbprint })}.${encode(
    {
      aud: tokenEndpoint,
      iss: credentials.clientId,
      sub: credentials.clientId,
      jti: randomUUID(),
      nbf: issuedAt,
      iat: issuedAt,
      exp: issuedAt + ASSERTION_LIFETIME_SECONDS,
    },
  )}`;
  const signature = sign("sha256", Buffer.from(payload), credentials.auth.privateKey);
  return `${payload}.${signature.toString("base64url")}`;
}

/** Form fields that authenticate the app at a Microsoft token endpoint. */
export function microsoftClientAuthentication(
  credentials: MicrosoftCredentials,
  tokenEndpoint: string,
): Record<string, string> {
  return credentials.auth.kind === "certificate"
    ? {
        client_id: credentials.clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: microsoftClientAssertion(credentials, tokenEndpoint),
      }
    : { client_id: credentials.clientId, client_secret: credentials.auth.clientSecret };
}

export type MicrosoftTokenResponse = {
  ok: boolean;
  status: number;
  body: {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
    error_codes?: number[];
  };
};

/** POSTs to a tenant's token endpoint with the app's credentials. Never throws on an OAuth error body. */
export async function requestMicrosoftToken(
  credentials: MicrosoftCredentials,
  tenant: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<MicrosoftTokenResponse> {
  const endpoint = microsoftTokenEndpoint(tenant);
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...params,
      ...microsoftClientAuthentication(credentials, endpoint),
    }).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let body: MicrosoftTokenResponse["body"] = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") body = parsed as MicrosoftTokenResponse["body"];
  } catch {
    /* A non-JSON body is a transport failure the caller sees through `ok`. */
  }
  return { ok: response.ok, status: response.status, body };
}

const microsoftKeys = createRemoteJWKSet(KEYS_URL, {
  timeoutDuration: REQUEST_TIMEOUT_MS,
  cooldownDuration: 30_000,
  cacheMaxAge: 6 * 60 * 60_000,
});

export type MicrosoftIdClaims = JWTPayload & {
  tid: string;
  oid: string;
  email?: unknown;
  preferred_username?: unknown;
  name?: unknown;
  xms_edov?: unknown;
  acct?: unknown;
  wids?: unknown;
  nonce?: unknown;
};

/**
 * Verifies a Microsoft ID token: signature from Microsoft's published keys,
 * RS256, audience, expiry, and an issuer naming the token's own tenant. With
 * `tenantId`, the token must come from exactly that tenant.
 */
export async function verifyMicrosoftIdToken(
  idToken: string,
  options: {
    clientId: string;
    tenantId?: string;
    nonce?: string;
    keys?: Parameters<typeof jwtVerify>[1];
  },
): Promise<MicrosoftIdClaims> {
  const unverified = decodeJwt(idToken);
  const tid = typeof unverified.tid === "string" ? unverified.tid.toLowerCase() : "";
  if (!TENANT_ID.test(tid)) throw new Error("microsoft_id_token_tenant_missing");
  if (options.tenantId && tid !== options.tenantId.toLowerCase()) {
    throw new Error("microsoft_id_token_tenant_mismatch");
  }
  const { payload } = await jwtVerify(idToken, options.keys ?? microsoftKeys, {
    issuer: `${MICROSOFT_AUTHORITY}/${tid}/v2.0`,
    audience: options.clientId,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "iat", "tid", "oid"],
    clockTolerance: 120,
  });
  if (typeof payload.oid !== "string" || !payload.oid.trim()) {
    throw new Error("microsoft_id_token_object_missing");
  }
  if (options.nonce !== undefined && payload.nonce !== options.nonce) {
    throw new Error("microsoft_id_token_nonce_mismatch");
  }
  return { ...payload, tid, oid: payload.oid.toLowerCase() } as MicrosoftIdClaims;
}

/** The person's email from Microsoft's claims: `email`, else a mail-shaped sign-in name. */
export function microsoftEmail(claims: MicrosoftIdClaims): string | undefined {
  for (const value of [claims.email, claims.preferred_username]) {
    if (typeof value !== "string") continue;
    const email = value.trim().toLowerCase();
    // `#EXT#` names a guest's placeholder sign-in name, not a mailbox.
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) && !email.includes("#ext#")) return email;
  }
  return undefined;
}

function edovTrue(value: unknown): boolean {
  return value === true || value === 1 || value === "true" || value === "1";
}

/** `tid:oid`, the account key a Microsoft identity is stored under. */
export function microsoftAccountKey(claims: Pick<MicrosoftIdClaims, "tid" | "oid">): string {
  return `${claims.tid}:${claims.oid}`;
}

export type MicrosoftProviderDeps = {
  /** Whether an organization's Entra SSO lists this email's domain. */
  ssoDomain?: (email: string) => Promise<boolean>;
  /** Whether the deployment admits this email only by its domain (`OPENGENI_ALLOWED_USER_EMAIL_DOMAINS`). */
  domainAdmissionOnly?: (email: string) => boolean;
  keys?: Parameters<typeof jwtVerify>[1];
};

/** Better Auth `microsoft` provider options, or null when not configured. */
export function managedMicrosoftProviderOptions(
  settings: MicrosoftCredentialSettings,
  signup: { disableSignUp?: boolean; disableImplicitSignUp?: boolean } = {},
  deps: MicrosoftProviderDeps = {},
) {
  const credentials = microsoftCredentials(settings);
  if (!credentials) return null;
  return {
    ...signup,
    clientId: credentials.clientId,
    tenantId: credentials.tenantId ?? "common",
    prompt: "select_account" as const,
    disableProfilePhoto: true,
    ...(credentials.auth.kind === "certificate"
      ? {
          clientAssertion: ({ tokenEndpoint }: { tokenEndpoint: string }) =>
            microsoftClientAssertion(credentials, tokenEndpoint),
        }
      : { clientSecret: credentials.auth.clientSecret }),
    // Better Auth's default only decodes the ID token. Verify it, and key the
    // account by tenant and object ID.
    getUserInfo: (async (token: { idToken?: string | undefined }) => {
      if (!token.idToken) return null;
      let claims: MicrosoftIdClaims;
      try {
        claims = await verifyMicrosoftIdToken(token.idToken, {
          clientId: credentials.clientId,
          // A single-tenant app accepts only its own tenant's tokens.
          ...(credentials.tenantId ? { tenantId: credentials.tenantId } : {}),
          ...(deps.keys ? { keys: deps.keys } : {}),
        });
      } catch {
        return null;
      }
      const email = microsoftEmail(claims);
      const emailVerified = await microsoftEmailVerified(claims, email, deps);
      const name =
        (typeof claims.name === "string" && claims.name.trim()) || email || "Microsoft user";
      return {
        user: { id: microsoftAccountKey(claims), name, email, emailVerified },
        data: {
          ...claims,
          entraObjectId: claims.oid,
          oid: microsoftAccountKey(claims),
        } as unknown as MicrosoftEntraIDProfile,
      };
    }) as NonNullable<MicrosoftOptions["getUserInfo"]>,
  };
}

/**
 * Whether Microsoft vouches for the email, so it may match an existing
 * Opengeni account:
 * - Work or school: the tenant verified the email's domain (`xms_edov`), or,
 *   for a member without a mail address, the sign-in name (a UPN, always in
 *   a tenant-verified domain). A guest (`acct` 1) never.
 * - Personal: Microsoft confirmed the address, except in a domain an
 *   organization's Entra SSO covers, which only that tenant vouches for, or
 *   at an address the deployment admits only by its domain: a personal
 *   account made with a company address keeps working after its owner leaves.
 */
async function microsoftEmailVerified(
  claims: MicrosoftIdClaims,
  email: string | undefined,
  deps: MicrosoftProviderDeps,
): Promise<boolean> {
  if (email === undefined || claims.acct === 1 || claims.acct === "1") return false;
  if (claims.tid === MICROSOFT_CONSUMER_TENANT_ID) {
    if (deps.domainAdmissionOnly?.(email)) return false;
    return !((await deps.ssoDomain?.(email).catch(() => true)) ?? false);
  }
  if (typeof claims.email === "string" && claims.email.trim()) return edovTrue(claims.xms_edov);
  return claims.acct === 0 || claims.acct === "0";
}
