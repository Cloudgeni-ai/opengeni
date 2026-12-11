import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  createOrganizationInvitation,
  createOrganizationWorkspace,
  ensureCanonicalHumanIdentityForAuthUser,
  entraSsoApiKeyRefusal,
  isEntraSsoAccessPaused,
  listSelfOrganizationMemberships,
  pauseEntraSsoUser,
  recordEntraSsoJoinActor,
  saveEntraSsoConnection,
  synchronizeCanonicalHumanLoginBindings,
  updateEntraSsoConnection,
  type DbClient,
} from "@opengeni/db";
import {
  admitEntraSsoSession,
  admitMicrosoftLink,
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
  const { setup: organizationSetup } = await completeSelfServiceOrganizationSetupWithSignupNetwork(
    client!.db,
    {
      authUserId: ownerId,
      actorSubjectId: `user:${ownerId}`,
      organizationName: "SSO organization",
      operationId: crypto.randomUUID(),
      requestFingerprint: "a".repeat(64),
      trialCreditsEnabled: true,
      trialCreditModelIds: ["model-a"],
      signupNetwork: null,
      signupMailSignal: null,
    },
  );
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

/** A Microsoft sign-in is fresh (the OAuth callback) unless it is a handoff. */
async function admitted(authUserId: string, providerId: string, handoff = false) {
  return admitEntraSsoSession(client!.db, {
    authUserId,
    providerId: providerId as "credential",
    freshMicrosoftSignIn: providerId === "microsoft" && !handoff,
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
  // A Console or app handoff from an old Microsoft session doesn't restore access.
  expect(await admitted(person, "microsoft", true)).toBe("sso_required");
  expect(await entraSsoApiKeyRefusal(client!.db, person)).toBe("paused");
  expect(await admitted(person, "microsoft")).toEqual({ microsoftTenantId: org.tenantId });
  await completeEntraSsoSignIn(client!.db, { authUserId: person, name: "Person" }, warn);
  expect(await isEntraSsoAccessPaused(client!.db, person)).toBe(false);
  expect(await entraSsoApiKeyRefusal(client!.db, person)).toBeNull();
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

test("Require SSO refuses linking another tenant, pauses keys of people outside SSO, and drops a demoted emergency owner", async () => {
  if (!client) return;
  const org = await connectedOrganization({ requireSso: true });
  const person = await user(`keys-${label()}@${org.domain}`, [["credential"]]);
  expect(await entraSsoApiKeyRefusal(client!.db, person)).toBe("sso_required");
  expect(await entraSsoApiKeyRefusal(client!.db, org.ownerId)).toBeNull();
  const link = (microsoftAccountId: string) =>
    admitMicrosoftLink(client!.db, { authUserId: person, microsoftAccountId }).then(
      () => "linked",
      (error: unknown) => (error instanceof EntraSsoRequiredError ? "sso_required" : error),
    );
  expect(await link(`${crypto.randomUUID()}:${crypto.randomUUID()}`)).toBe("sso_required");
  expect(await link(`${org.tenantId}:${crypto.randomUUID()}`)).toBe("linked");

  // The emergency owner keeps password sign-in only while an active owner.
  expect(await admitted(org.ownerId, "credential")).toEqual({ microsoftTenantId: null });
  await shared!.admin`update entra_sso_connections
    set emergency_owner_subject_id = ${`user:${person}`} where account_id = ${org.accountId}::uuid`;
  expect(await admitted(person, "credential")).toBe("sso_required");
  // Their personal API keys don't get the exemption either.
  expect(await entraSsoApiKeyRefusal(client!.db, person)).toBe("sso_required");
});

test("a paused emergency owner still gets in with their password or passkey", async () => {
  if (!client) return;
  const org = await connectedOrganization({ requireSso: true });
  await shared!
    .admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${org.ownerId}, ${`${org.tenantId}:${crypto.randomUUID()}`},
      'microsoft', now(), now())`;
  await completeEntraSsoSignIn(client!.db, { authUserId: org.ownerId, name: null });
  await pauseEntraSsoUser(client!.db, org.ownerId);
  expect(await isEntraSsoAccessPaused(client!.db, org.ownerId)).toBe(true);
  expect(await admitted(org.ownerId, "credential")).toEqual({ microsoftTenantId: null });
  expect(await admitted(org.ownerId, "passkey")).not.toBe("sso_required");
  expect(await admitted(org.ownerId, "google")).toBe("sso_required");
});

test("when the recorded admins have left, any current owner or admin adds people", async () => {
  if (!client) return;
  const org = await connectedOrganization({ requireSso: false });
  await shared!.admin`update entra_sso_connections
    set connected_by_subject_id = ${`user:${crypto.randomUUID()}`}, updated_by_subject_id = null
    where account_id = ${org.accountId}::uuid`;
  // Many earlier workspace members who aren't organization admins come first.
  const workspace = await createOrganizationWorkspace(client!.db, {
    organizationId: org.accountId,
    actorSubjectId: `user:${org.ownerId}`,
    name: "Shared",
    operationId: crypto.randomUUID(),
  });
  await shared!
    .admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, created_at)
    select ${org.accountId}::uuid, ${workspace.id}::uuid, 'user:' || gen_random_uuid(), 'admin',
      now() - interval '1 day'
    from generate_series(1, 60)`;
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const joined = async (person: string) =>
    (await listSelfOrganizationMemberships(client!.db, `user:${person}`)).some(
      (membership) => membership.organizationId === org.accountId,
    );
  const person = await user(`late-${label()}@${org.domain}`, [
    ["microsoft", `${org.tenantId}:${crypto.randomUUID()}`],
  ]);
  await completeEntraSsoSignIn(client!.db, { authUserId: person, name: null }, warn);
  expect(warnings).toEqual([]);
  expect(await joined(person)).toBe(true);
  // The owner found is recorded, so the next person goes straight to them.
  expect(
    await shared!.admin`select 1 from entra_sso_connections
      where account_id = ${org.accountId}::uuid and updated_by_subject_id = ${`user:${org.ownerId}`}`,
  ).toHaveLength(1);
  await recordEntraSsoJoinActor(client!.db, org.accountId, `user:${crypto.randomUUID()}`);
  const next = await user(`next-${label()}@${org.domain}`, [
    ["microsoft", `${org.tenantId}:${crypto.randomUUID()}`],
  ]);
  await completeEntraSsoSignIn(client!.db, { authUserId: next, name: null }, warn);
  expect(warnings).toEqual([]);
  expect(await joined(next)).toBe(true);
});

test("a person with a pending invitation accepts it instead of auto-joining", async () => {
  if (!client) return;
  const org = await connectedOrganization({ requireSso: false });
  const email = `invited-${label()}@${org.domain}`;
  const person = await user(email, [["microsoft", `${org.tenantId}:${crypto.randomUUID()}`]]);
  await createOrganizationInvitation(client!.db, {
    organizationId: org.accountId,
    actorSubjectId: `user:${org.ownerId}`,
    operationId: crypto.randomUUID(),
    targetSubjectId: `user:${person}`,
    targetEmail: email,
    role: "admin",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const warnings: string[] = [];
  await completeEntraSsoSignIn(client!.db, { authUserId: person, name: null }, (message) =>
    warnings.push(message),
  );
  expect(warnings).toEqual([]);
  expect(
    (await listSelfOrganizationMemberships(client!.db, `user:${person}`)).some(
      (membership) => membership.organizationId === org.accountId,
    ),
  ).toBe(false);
});
