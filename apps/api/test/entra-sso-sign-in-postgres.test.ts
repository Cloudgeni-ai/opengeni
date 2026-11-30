import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  ensureCanonicalHumanIdentityForAuthUser,
  isEntraSsoAccessPaused,
  listSelfOrganizationMemberships,
  pauseEntraSsoUser,
  saveEntraSsoConnection,
  synchronizeCanonicalHumanLoginBindings,
  updateEntraSsoConnection,
  type DbClient,
} from "@opengeni/db";
import {
  admitEntraSsoSession,
  completeEntraSsoSignIn,
  EntraSsoRequiredError,
} from "../src/auth/entra-sso-sign-in";

// Sign-in admission and joining for Entra ID SSO (docs/entra-sso.md) against
// migrated PostgreSQL through the runtime role.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("entra-sso-sign-in", "entra_sso_sign_in");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const label = () => crypto.randomUUID().slice(0, 8);

async function user(email: string, identities: Array<[provider: string, accountId?: string]>) {
  const userId = crypto.randomUUID();
  await shared!.admin`insert into auth_users(id,name,email,email_verified)
    values (${userId},'SSO person',${email},true)`;
  for (const [provider, accountId] of identities) {
    await shared!
      .admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
      values (${crypto.randomUUID()}, ${userId}, ${accountId ?? userId}, ${provider}, now(), now())`;
  }
  await ensureCanonicalHumanIdentityForAuthUser(client!.db, userId);
  await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  return userId;
}

async function connectedOrganization(options: { requireSso: boolean }) {
  const domain = `${label()}.example`;
  const tenantId = crypto.randomUUID();
  const ownerId = await user(`owner@${domain}`, [["credential"]]);
  const { setup: organizationSetup } = await completeSelfServiceOrganizationSetupWithSignupNetwork(client!.db, {
    authUserId: ownerId,
    actorSubjectId: `user:${ownerId}`,
    organizationName: "SSO organization",
    operationId: crypto.randomUUID(),
    requestFingerprint: "a".repeat(64),
    trialCreditsEnabled: true,
    trialCreditModelIds: ["model-a"],
    signupNetwork: null,
    signupMailSignal: null,
  });
  const accountId = organizationSetup.organizationId;
  await saveEntraSsoConnection(client!.db, {
    accountId,
    tenantId,
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${ownerId}`,
    connectedByLabel: null,
  });
  await updateEntraSsoConnection(client!.db, accountId, {
    expectedRevision: 1,
    domains: [domain],
    enabled: true,
    requireSso: options.requireSso,
    ...(options.requireSso ? { emergencyOwnerSubjectId: `user:${ownerId}` } : {}),
  });
  return { domain, tenantId, ownerId, accountId };
}

async function admitted(authUserId: string, providerId: string) {
  return admitEntraSsoSession(client!.db, {
    authUserId,
    providerId: providerId as "credential",
  }).then(
    (result) => result,
    (error: unknown) => (error instanceof EntraSsoRequiredError ? "sso_required" : error),
  );
}

test("Require SSO admits only the tenant's Microsoft sign-in, plus the emergency owner's password and passkey", async () => {
  if (!client) return;
  const org = await connectedOrganization({ requireSso: true });
  const member = await user(`member-${label()}@${org.domain}`, [
    ["credential"],
    ["microsoft", `${org.tenantId}:${crypto.randomUUID()}`],
  ]);
  expect(await admitted(member, "microsoft")).toEqual({ microsoftTenantId: org.tenantId });
  for (const provider of ["credential", "passkey", "google", "github", "apple"]) {
    expect(await admitted(member, provider)).toBe("sso_required");
  }
  // A Microsoft account from another tenant does not satisfy Require SSO.
  const foreign = await user(`foreign-${label()}@${org.domain}`, [
    ["microsoft", `${crypto.randomUUID()}:${crypto.randomUUID()}`],
  ]);
  expect(await admitted(foreign, "microsoft")).toBe("sso_required");
  expect(await admitted(org.ownerId, "credential")).toEqual({ microsoftTenantId: null });
  expect(await admitted(org.ownerId, "passkey")).toEqual({ microsoftTenantId: null });
  expect(await admitted(org.ownerId, "google")).toBe("sso_required");
  // Other domains are untouched.
  const outsider = await user(`someone-${label()}@elsewhere.example`, [["credential"]]);
  expect(await admitted(outsider, "credential")).toEqual({ microsoftTenantId: null });
});

test("a Microsoft sign-in joins the organization once; a paused person needs Microsoft to come back", async () => {
  if (!client) return;
  const org = await connectedOrganization({ requireSso: false });
  const objectId = crypto.randomUUID();
  const person = await user(`person-${label()}@${org.domain}`, [
    ["credential"],
    ["microsoft", `${org.tenantId}:${objectId}`],
  ]);
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  expect(await admitted(person, "credential")).toEqual({ microsoftTenantId: null });
  await completeEntraSsoSignIn(client!.db, { authUserId: person, name: "Person" }, warn);
  await completeEntraSsoSignIn(client!.db, { authUserId: person, name: "Person" }, warn);
  expect(warnings).toEqual([]);
  const memberships = await listSelfOrganizationMemberships(client!.db, `user:${person}`);
  expect(
    memberships.filter((membership) => membership.organizationId === org.accountId),
  ).toMatchObject([{ role: "member" }]);

  await pauseEntraSsoUser(client!.db, person);
  expect(await admitted(person, "credential")).toBe("sso_required");
  expect(await admitted(person, "microsoft")).toEqual({ microsoftTenantId: org.tenantId });
  await completeEntraSsoSignIn(client!.db, { authUserId: person, name: "Person" }, warn);
  expect(await isEntraSsoAccessPaused(client!.db, person)).toBe(false);
  expect(await admitted(person, "credential")).toEqual({ microsoftTenantId: null });

  // Another tenant's Microsoft account at the same domain never joins.
  const other = await user(`other-${label()}@${org.domain}`, [
    ["microsoft", `${crypto.randomUUID()}:${crypto.randomUUID()}`],
  ]);
  await completeEntraSsoSignIn(client!.db, { authUserId: other, name: null }, warn);
  expect(
    (await listSelfOrganizationMemberships(client!.db, `user:${other}`)).some(
      (membership) => membership.organizationId === org.accountId,
    ),
  ).toBe(false);
});
