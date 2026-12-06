import { expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { microsoft } from "better-auth/social-providers";
import { createLocalJWKSet, exportJWK, SignJWT } from "jose";
import {
  MICROSOFT_CONSUMER_TENANT_ID,
  managedMicrosoftProviderOptions,
  microsoftAdminConsentTenant,
  microsoftClientAssertion,
  microsoftCredentials,
  microsoftEmail,
  microsoftTenantAllowed,
  requestMicrosoftToken,
  verifyMicrosoftIdToken,
} from "./microsoft-sign-in";

const app = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuer = generateKeyPairSync("rsa", { modulusLength: 2048 });
const clientId = "5c7d97a1-adc9-44d5-af40-d1f39c048370";
const tenant = "017dcee4-abab-4d45-9546-a26f65d15431";
const thumbprintHex = "ab".repeat(32);
const settings = {
  managedAuthMicrosoftClientId: clientId,
  managedAuthMicrosoftPrivateKey: app.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString()
    .replaceAll("\n", "\\n"),
  managedAuthMicrosoftCertificateThumbprint: thumbprintHex,
  managedAuthMicrosoftClientSecret: undefined,
  managedAuthMicrosoftTenantId: "common",
};
const otherTenant = "9d2f4b8e-1c3a-4f6b-8e7d-2a5c9b1e0f43";

async function keys() {
  const jwk = await exportJWK(issuer.publicKey);
  return createLocalJWKSet({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
}

async function idToken(
  claims: Record<string, unknown>,
  options: { aud?: string; iss?: string } = {},
) {
  const tid = (claims.tid as string | undefined) ?? tenant;
  return new SignJWT({ tid, oid: "6F1B2C3D-0000-4000-8000-000000000001", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(options.iss ?? `https://login.microsoftonline.com/${tid}/v2.0`)
    .setAudience(options.aud ?? clientId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(issuer.privateKey);
}

function part(jwt: string, index: number) {
  return JSON.parse(Buffer.from(jwt.split(".")[index]!, "base64url").toString());
}

test("credentials prefer the certificate and accept a client secret", () => {
  const certificate = microsoftCredentials(settings);
  expect(certificate?.auth.kind).toBe("certificate");
  expect(certificate && "thumbprint" in certificate.auth && certificate.auth.thumbprint).toBe(
    Buffer.from(thumbprintHex, "hex").toString("base64url"),
  );
  expect(
    microsoftCredentials({
      managedAuthMicrosoftClientId: clientId,
      managedAuthMicrosoftPrivateKey: undefined,
      managedAuthMicrosoftCertificateThumbprint: undefined,
      managedAuthMicrosoftClientSecret: "secret",
    })?.auth,
  ).toEqual({ kind: "secret", clientSecret: "secret" });
  expect(microsoftCredentials({ ...settings, managedAuthMicrosoftClientId: undefined })).toBeNull();
  expect(() =>
    microsoftCredentials({ ...settings, managedAuthMicrosoftCertificateThumbprint: "sha1-not-ok" }),
  ).toThrow(/SHA-256 thumbprint/);
});

test("client assertion is an RS256 JWT bound to the token endpoint", () => {
  const credentials = microsoftCredentials(settings)!;
  const endpoint = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
  const assertion = microsoftClientAssertion(credentials, endpoint, () => 1_800_000_000_000);
  expect(part(assertion, 0)).toMatchObject({ alg: "RS256", "x5t#S256": expect.any(String) });
  expect(part(assertion, 1)).toMatchObject({
    aud: endpoint,
    iss: clientId,
    sub: clientId,
    iat: 1_800_000_000,
    exp: 1_800_000_300,
  });
  const [header, payload, signature] = assertion.split(".");
  expect(
    verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      app.publicKey,
      Buffer.from(signature!, "base64url"),
    ),
  ).toBe(true);
});

test("token requests authenticate with the assertion and never throw on OAuth errors", async () => {
  let body = "";
  const response = await requestMicrosoftToken(
    microsoftCredentials(settings)!,
    tenant,
    { grant_type: "refresh_token", refresh_token: "r" },
    (async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body);
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }) as unknown as typeof fetch,
  );
  expect(response).toEqual({ ok: false, status: 400, body: { error: "invalid_grant" } });
  const form = new URLSearchParams(body);
  expect(form.get("client_assertion_type")).toBe(
    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
  );
  expect(form.get("client_secret")).toBeNull();
});

test("ID tokens must be signed by Microsoft for our app by the token's own tenant", async () => {
  const jwks = await keys();
  const claims = await verifyMicrosoftIdToken(await idToken({ nonce: "n" }), {
    clientId,
    tenantId: tenant,
    nonce: "n",
    keys: jwks,
  });
  expect(claims.tid).toBe(tenant);
  expect(claims.oid).toBe("6f1b2c3d-0000-4000-8000-000000000001");

  const reject = async (token: Promise<string>, options: Record<string, string> = {}) =>
    verifyMicrosoftIdToken(await token, { clientId, keys: jwks, ...options }).then(
      () => "accepted",
      (error: Error) => error.message,
    );
  expect(await reject(idToken({}, { aud: "someone-else" }))).not.toBe("accepted");
  // An issuer for a different tenant than the token's `tid` (the multi-tenant issuer trap).
  expect(
    await reject(
      idToken(
        {},
        { iss: `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT_ID}/v2.0` },
      ),
    ),
  ).not.toBe("accepted");
  expect(await reject(idToken({}), { tenantId: MICROSOFT_CONSUMER_TENANT_ID })).toBe(
    "microsoft_id_token_tenant_mismatch",
  );
  expect(await reject(idToken({ nonce: "x" }), { nonce: "n" })).toBe(
    "microsoft_id_token_nonce_mismatch",
  );
  expect(await reject(idToken({ tid: "not-a-tenant" }))).toBe("microsoft_id_token_tenant_missing");
  const foreign = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const forged = await new SignJWT({ tid: tenant, oid: "x" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
    .setAudience(clientId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(foreign.privateKey);
  expect(await reject(Promise.resolve(forged))).not.toBe("accepted");
});

test("email comes from email or a mail-shaped sign-in name, never a guest placeholder", () => {
  const base = { tid: tenant, oid: "o" };
  expect(microsoftEmail({ ...base, email: " Ada@Example.com " })).toBe("ada@example.com");
  expect(microsoftEmail({ ...base, preferred_username: "ada@example.com" })).toBe(
    "ada@example.com",
  );
  expect(
    microsoftEmail({ ...base, preferred_username: "ada_gmail.com#EXT#@contoso.onmicrosoft.com" }),
  ).toBeUndefined();
  expect(microsoftEmail({ ...base, preferred_username: "ada" })).toBeUndefined();
});

test("the provider keys people by tenant and object ID and verifies email only when Microsoft vouches", async () => {
  const jwks = await keys();
  const ssoDomains = new Set<string>();
  const options = managedMicrosoftProviderOptions(
    settings,
    {},
    {
      keys: jwks,
      ssoDomain: async (email) => ssoDomains.has(email.split("@")[1]!),
    },
  )!;
  expect(options).toMatchObject({ clientId, tenantId: "common", prompt: "select_account" });
  expect("clientAssertion" in options && typeof options.clientAssertion).toBe("function");
  const info = async (claims: Record<string, unknown>) =>
    options.getUserInfo!({ idToken: await idToken(claims) } as never);

  const unverified = await info({ email: "ada@example.com", name: "Ada" });
  expect(unverified?.user as unknown).toEqual({
    id: `${tenant}:6f1b2c3d-0000-4000-8000-000000000001`,
    name: "Ada",
    email: "ada@example.com",
    emailVerified: false,
  });
  expect((await info({ email: "ada@example.com", xms_edov: true }))?.user.emailVerified).toBe(true);
  expect(
    (await info({ email: "ada@example.com", tid: MICROSOFT_CONSUMER_TENANT_ID }))?.user
      .emailVerified,
  ).toBe(true);
  // A member without a mail address signs in with their UPN.
  expect((await info({ preferred_username: "ada@example.com", acct: 0 }))?.user.emailVerified).toBe(
    true,
  );
  // A personal account never vouches for a domain an organization's SSO covers.
  ssoDomains.add("example.com");
  expect(
    (await info({ email: "ada@example.com", tid: MICROSOFT_CONSUMER_TENANT_ID }))?.user
      .emailVerified,
  ).toBe(false);
  expect((await info({ email: "ada@example.com" }))?.user.emailVerified).toBe(false);
  // A guest is never verified, even with xms_edov.
  expect(
    (await info({ email: "ada@example.com", xms_edov: true, acct: 1 }))?.user.emailVerified,
  ).toBe(false);
  expect(await options.getUserInfo!({ idToken: "not-a-jwt" } as never)).toBeNull();
  expect(await options.getUserInfo!({} as never)).toBeNull();
});

test("the sign-in tenant setting decides which token tenants are accepted", () => {
  for (const tid of [tenant, otherTenant, MICROSOFT_CONSUMER_TENANT_ID]) {
    expect(microsoftTenantAllowed("common", tid)).toBe(true);
  }
  expect(microsoftTenantAllowed("organizations", tenant)).toBe(true);
  expect(microsoftTenantAllowed("organizations", MICROSOFT_CONSUMER_TENANT_ID)).toBe(false);
  expect(microsoftTenantAllowed(tenant, tenant)).toBe(true);
  expect(microsoftTenantAllowed(tenant.toUpperCase(), tenant)).toBe(true);
  expect(microsoftTenantAllowed(tenant, otherTenant)).toBe(false);
  expect(microsoftTenantAllowed(tenant, MICROSOFT_CONSUMER_TENANT_ID)).toBe(false);

  // Admin consent is for a work or school tenant.
  expect(microsoftAdminConsentTenant("common")).toBe("organizations");
  expect(microsoftAdminConsentTenant("organizations")).toBe("organizations");
  expect(microsoftAdminConsentTenant(tenant)).toBe(tenant);
});

test("ID tokens from a tenant the sign-in setting excludes are refused", async () => {
  const jwks = await keys();
  const verdict = (tid: string, signInTenant: string) =>
    idToken({ tid })
      .then((token) => verifyMicrosoftIdToken(token, { clientId, signInTenant, keys: jwks }))
      .then(
        (claims) => claims.tid,
        (error: Error) => error.message,
      );
  expect(await verdict(tenant, tenant)).toBe(tenant);
  expect(await verdict(otherTenant, tenant)).toBe("microsoft_id_token_tenant_not_allowed");
  expect(await verdict(MICROSOFT_CONSUMER_TENANT_ID, tenant)).toBe(
    "microsoft_id_token_tenant_not_allowed",
  );
  expect(await verdict(otherTenant, "organizations")).toBe(otherTenant);
  expect(await verdict(MICROSOFT_CONSUMER_TENANT_ID, "organizations")).toBe(
    "microsoft_id_token_tenant_not_allowed",
  );
  expect(await verdict(MICROSOFT_CONSUMER_TENANT_ID, "common")).toBe(MICROSOFT_CONSUMER_TENANT_ID);
});

test("a restricted deployment signs in only its own tenant, at that tenant's endpoints", async () => {
  const jwks = await keys();
  const options = managedMicrosoftProviderOptions(
    { ...settings, managedAuthMicrosoftTenantId: tenant },
    {},
    { keys: jwks },
  )!;
  expect(options.tenantId).toBe(tenant);
  const info = async (claims: Record<string, unknown>) =>
    options.getUserInfo!({ idToken: await idToken(claims) } as never);
  expect((await info({ email: "ada@example.com", xms_edov: true }))?.user).toMatchObject({
    id: `${tenant}:6f1b2c3d-0000-4000-8000-000000000001`,
    emailVerified: true,
  });
  // Correctly signed tokens from another tenant or a personal account sign nobody in.
  expect(await info({ email: "ada@example.com", xms_edov: true, tid: otherTenant })).toBeNull();
  expect(await info({ email: "ada@example.com", tid: MICROSOFT_CONSUMER_TENANT_ID })).toBeNull();

  // Better Auth sends the browser to, and redeems the code at, that tenant.
  const authorizationUrl = async (tenantId: string) =>
    (
      await microsoft(
        managedMicrosoftProviderOptions({ ...settings, managedAuthMicrosoftTenantId: tenantId })!,
      ).createAuthorizationURL({
        state: "state",
        codeVerifier: "verifier".repeat(8),
        redirectURI: "https://app.example.test/v1/auth/callback/microsoft",
      })
    ).pathname;
  expect(await authorizationUrl(tenant)).toBe(`/${tenant}/oauth2/v2.0/authorize`);
  expect(await authorizationUrl("organizations")).toBe("/organizations/oauth2/v2.0/authorize");
  expect(await authorizationUrl("common")).toBe("/common/oauth2/v2.0/authorize");
});
