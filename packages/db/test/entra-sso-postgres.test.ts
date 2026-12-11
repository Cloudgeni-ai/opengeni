import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  claimDueEntraSsoUsers,
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  deleteEntraSsoConnection,
  entraSsoCoversDomain,
  EntraSsoConflictError,
  entraSsoOfferedToOrganization,
  findEntraSsoPolicyForEmail,
  findMicrosoftIdentity,
  getEntraSsoConnection,
  isEntraSsoAccessPaused,
  pauseEntraSsoUser,
  recordEntraSsoSignIn,
  saveEntraSsoConnection,
  settleEntraSsoCheck,
  updateEntraSsoConnection,
  type DbClient,
} from "../src";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";

// Migration 1703: Entra ID single sign-on (docs/entra-sso.md), run through the
// restricted runtime role. Synthetic tenants and domains only.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("entra-sso", "entra_sso");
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

const tenantId = () => crypto.randomUUID();
const label = () => crypto.randomUUID().slice(0, 8);

async function user(email: string, provider = "credential", accountId?: string) {
  const userId = crypto.randomUUID();
  await shared!.admin`insert into auth_users(id,name,email,email_verified)
    values (${userId},'SSO person',${email},true)`;
  await shared!
    .admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${accountId ?? userId}, ${provider}, now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(client!.db, userId);
  await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  return userId;
}

async function session(userId: string, provider: string, microsoftTenantId: string | null = null) {
  const projection = await getCanonicalHumanIdentityProjection(client!.db, userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(client!.db, {
    authUserId: userId,
    providerId: provider as "credential",
  });
  const id = crypto.randomUUID();
  await shared!.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision,
      login_binding_id, login_binding_revision, microsoft_tenant_id
    ) values (
      ${id}, ${userId}, ${`token-${id}`}, now() + interval '1 day',
      ${projection.activeIdentity.id}, ${projection.activeIdentity.identityRevision},
      ${projection.activeIdentity.authRevision}, ${binding.id}, ${binding.revision},
      ${microsoftTenantId}
    )`;
  return id;
}

async function sessionExists(id: string) {
  const rows = await shared!.admin`select 1 from auth_sessions where id = ${id}`;
  return rows.length === 1;
}

async function organization(domain: string) {
  const ownerId = await user(`owner-${label()}@${domain}`);
  const { setup } = await completeSelfServiceOrganizationSetupWithSignupNetwork(client!.db, {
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
  return { accountId: setup.organizationId, ownerId };
}

function skip() {
  return !client;
}

async function conflict(work: Promise<unknown>) {
  return work.then(
    () => "ok",
    (error: unknown) => (error instanceof EntraSsoConflictError ? error.code : String(error)),
  );
}

test("connecting records Entra's verified domains; a tenant and a domain belong to one organization", async () => {
  if (skip()) return;
  const domain = `${label()}.example`;
  const first = await organization(domain);
  const second = await organization(`${label()}.example`);
  const tid = tenantId();
  const saved = await saveEntraSsoConnection(client!.db, {
    accountId: first.accountId,
    tenantId: tid.toUpperCase(),
    tenantName: "Contoso",
    verifiedDomains: [domain.toUpperCase(), `other-${domain}`],
    connectedBySubjectId: `user:${first.ownerId}`,
    connectedByLabel: "owner@example",
  });
  expect(saved).toMatchObject({
    tenantId: tid,
    verifiedDomains: [domain, `other-${domain}`],
    domains: [],
    enabled: false,
    requireSso: false,
    revision: 1,
    userCount: 0,
  });
  expect(
    await conflict(
      saveEntraSsoConnection(client!.db, {
        accountId: second.accountId,
        tenantId: tid,
        tenantName: null,
        verifiedDomains: [domain],
        connectedBySubjectId: `user:${second.ownerId}`,
        connectedByLabel: null,
      }),
    ),
  ).toBe("tenant_in_use");

  expect(
    await conflict(
      updateEntraSsoConnection(client!.db, first.accountId, {
        expectedRevision: 1,
        domains: ["unverified.example"],
      }),
    ),
  ).toBe("domain_not_verified");
  const { connection } = await updateEntraSsoConnection(client!.db, first.accountId, {
    expectedRevision: 1,
    domains: [domain],
    enabled: true,
  });
  expect(connection).toMatchObject({ domains: [domain], enabled: true, revision: 2 });
  expect(
    await conflict(updateEntraSsoConnection(client!.db, first.accountId, { expectedRevision: 1 })),
  ).toBe("revision_conflict");
  expect(
    await conflict(
      updateEntraSsoConnection(client!.db, first.accountId, {
        expectedRevision: 2,
        requireSso: true,
      }),
    ),
  ).toBe("emergency_owner_required");

  // The same domain cannot be claimed by another organization's tenant.
  await saveEntraSsoConnection(client!.db, {
    accountId: second.accountId,
    tenantId: tenantId(),
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${second.ownerId}`,
    connectedByLabel: null,
  });
  expect(
    await conflict(
      updateEntraSsoConnection(client!.db, second.accountId, {
        expectedRevision: 1,
        domains: [domain],
      }),
    ),
  ).toBe("domain_in_use");

  expect(await findEntraSsoPolicyForEmail(client!.db, `Someone@${domain.toUpperCase()}`)).toEqual({
    accountId: first.accountId,
    tenantId: tid,
    requireSso: false,
    emergencyOwnerSubjectId: null,
  });
  expect(await entraSsoCoversDomain(client!.db, tid, `a@${domain}`)).toBe(true);
  expect(await entraSsoCoversDomain(client!.db, tenantId(), `a@${domain}`)).toBe(false);
  expect(await entraSsoCoversDomain(client!.db, tid, `a@other-${domain}`)).toBe(false);

  // Reconnecting the same tenant keeps settings; a domain Entra dropped is no longer covered.
  const refreshed = await saveEntraSsoConnection(client!.db, {
    accountId: first.accountId,
    tenantId: tid,
    tenantName: "Contoso",
    verifiedDomains: [`other-${domain}`],
    connectedBySubjectId: `user:${first.ownerId}`,
    connectedByLabel: null,
  });
  expect(refreshed).toMatchObject({ enabled: true, domains: [], revision: 3 });
  // A different tenant starts over.
  const replaced = await saveEntraSsoConnection(client!.db, {
    accountId: first.accountId,
    tenantId: tenantId(),
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${first.ownerId}`,
    connectedByLabel: null,
  });
  expect(replaced).toMatchObject({ enabled: false, domains: [], revision: 1 });
  await deleteEntraSsoConnection(client!.db, first.accountId);
  expect(await getEntraSsoConnection(client!.db, first.accountId)).toBeNull();
});

test("Require SSO ends the domain's other sessions except the tenant's and the emergency owner's", async () => {
  if (skip()) return;
  const domain = `${label()}.example`;
  const org = await organization(domain);
  const tid = tenantId();
  await saveEntraSsoConnection(client!.db, {
    accountId: org.accountId,
    tenantId: tid,
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${org.ownerId}`,
    connectedByLabel: null,
  });
  const ownerSession = await session(org.ownerId, "credential");
  const passwordPerson = await user(`password-${label()}@${domain}`);
  const passwordSession = await session(passwordPerson, "credential");
  const ssoPerson = await user(
    `sso-${label()}@${domain}`,
    "microsoft",
    `${tid}:${crypto.randomUUID()}`,
  );
  const ssoSession = await session(ssoPerson, "microsoft", tid);
  const outsider = await user(`outsider-${label()}@elsewhere-${domain}`);
  const outsiderSession = await session(outsider, "credential");

  const { connection, endedSessions } = await updateEntraSsoConnection(client!.db, org.accountId, {
    expectedRevision: 1,
    domains: [domain],
    enabled: true,
    requireSso: true,
    emergencyOwnerSubjectId: `user:${org.ownerId}`,
  });
  expect(connection).toMatchObject({
    requireSso: true,
    emergencyOwnerSubjectId: `user:${org.ownerId}`,
  });
  expect(endedSessions).toBe(1);
  expect(await sessionExists(passwordSession)).toBe(false);
  expect(await sessionExists(ownerSession)).toBe(true);
  expect(await sessionExists(ssoSession)).toBe(true);
  expect(await sessionExists(outsiderSession)).toBe(true);
  expect(await findMicrosoftIdentity(client!.db, ssoPerson)).toMatchObject({ tenantId: tid });

  // Turning SSO off turns Require SSO off too and forgets the emergency owner.
  const off = await updateEntraSsoConnection(client!.db, org.accountId, {
    expectedRevision: connection.revision,
    enabled: false,
  });
  expect(off.connection).toMatchObject({
    enabled: false,
    requireSso: false,
    emergencyOwnerSubjectId: null,
  });
  expect(await findEntraSsoPolicyForEmail(client!.db, `x@${domain}`)).toBeNull();
});

test("the daily check claims due people once, and a pause ends sessions and MCP tokens until the next SSO sign-in", async () => {
  if (skip()) return;
  const domain = `${label()}.example`;
  const org = await organization(domain);
  const tid = tenantId();
  await saveEntraSsoConnection(client!.db, {
    accountId: org.accountId,
    tenantId: tid,
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${org.ownerId}`,
    connectedByLabel: null,
  });
  await updateEntraSsoConnection(client!.db, org.accountId, {
    expectedRevision: 1,
    domains: [domain],
    enabled: true,
  });
  const objectId = crypto.randomUUID();
  const person = await user(`person-${label()}@${domain}`, "microsoft", `${tid}:${objectId}`);
  await recordEntraSsoSignIn(client!.db, {
    authUserId: person,
    accountId: org.accountId,
    tenantId: tid,
    objectId,
  });
  expect((await getEntraSsoConnection(client!.db, org.accountId))?.userCount).toBe(1);
  const due = async () =>
    (await claimDueEntraSsoUsers(client!.db, 1000)).filter((row) => row.authUserId === person);
  expect(await due()).toEqual([]);

  await shared!.admin`update entra_sso_users set next_check_at = now() - interval '1 minute'
    where auth_user_id = ${person}`;
  const [claim] = await due();
  expect(claim).toMatchObject({ authUserId: person, accountId: org.accountId, tenantId: tid });
  // A sign-in during the check wins over its late refusal.
  await recordEntraSsoSignIn(client!.db, {
    authUserId: person,
    accountId: org.accountId,
    tenantId: tid,
    objectId,
  });
  const fresh = await session(person, "microsoft", tid);
  expect(await pauseEntraSsoUser(client!.db, person, claim!.generation)).toBe(0);
  expect(await sessionExists(fresh)).toBe(true);
  expect(await isEntraSsoAccessPaused(client!.db, person)).toBe(false);
  await shared!.admin`update entra_sso_users set next_check_at = now() - interval '1 minute'
    where auth_user_id = ${person}`;
  expect((await due()).map((row) => row.generation)).toEqual([claim!.generation + 1]);
  // Claimed: not due again within the lease.
  expect(await due()).toEqual([]);
  await settleEntraSsoCheck(client!.db, person, "allowed");
  const [allowed] = await shared!.admin`select next_check_at > now() + interval '23 hours' as later,
    failure_count from entra_sso_users where auth_user_id = ${person}`;
  expect(allowed).toMatchObject({ later: true, failure_count: 0 });

  const sessionId = await session(person, "microsoft", tid);
  expect(await pauseEntraSsoUser(client!.db, person)).toBe(2);
  expect(await sessionExists(sessionId)).toBe(false);
  expect(await isEntraSsoAccessPaused(client!.db, person)).toBe(true);
  await shared!.admin`update entra_sso_users set next_check_at = now() - interval '1 minute'
    where auth_user_id = ${person}`;
  expect(await due()).toEqual([]);

  await recordEntraSsoSignIn(client!.db, {
    authUserId: person,
    accountId: org.accountId,
    tenantId: tid,
    objectId,
  });
  expect(await isEntraSsoAccessPaused(client!.db, person)).toBe(false);

  // Microsoft unreachable: back off, and pause after three unconfirmed days.
  expect(await settleEntraSsoCheck(client!.db, person, "retry")).toBe("settled");
  expect(await settleEntraSsoCheck(client!.db, person, "retry")).toBe("settled");
  const [backoff] = await shared!
    .admin`select next_check_at > now() + interval '110 minutes' as later,
    failure_count from entra_sso_users where auth_user_id = ${person}`;
  expect(backoff).toMatchObject({ later: true, failure_count: 2 });
  await shared!.admin`update entra_sso_users set last_checked_at = now() - interval '73 hours'
    where auth_user_id = ${person}`;
  expect(await settleEntraSsoCheck(client!.db, person, "retry")).toBe("expired");
});

test("claims take turns across tenants", async () => {
  if (skip()) return;
  const busy = { domain: `${label()}.example`, tid: tenantId() };
  const quiet = { domain: `${label()}.example`, tid: tenantId() };
  const people: Record<string, string[]> = {};
  for (const [name, tenant, count] of [
    ["busy", busy, 5],
    ["quiet", quiet, 1],
  ] as const) {
    const org = await organization(tenant.domain);
    await saveEntraSsoConnection(client!.db, {
      accountId: org.accountId,
      tenantId: tenant.tid,
      tenantName: null,
      verifiedDomains: [tenant.domain],
      connectedBySubjectId: `user:${org.ownerId}`,
      connectedByLabel: null,
    });
    await updateEntraSsoConnection(client!.db, org.accountId, {
      expectedRevision: 1,
      domains: [tenant.domain],
      enabled: true,
    });
    people[name] = [];
    for (let index = 0; index < count; index += 1) {
      const objectId = crypto.randomUUID();
      const person = await user(
        `p${index}-${label()}@${tenant.domain}`,
        "microsoft",
        `${tenant.tid}:${objectId}`,
      );
      await recordEntraSsoSignIn(client!.db, {
        authUserId: person,
        accountId: org.accountId,
        tenantId: tenant.tid,
        objectId,
      });
      people[name]!.push(person);
    }
  }
  // Everyone else's due rows are not ours; make ours the oldest due.
  await shared!.admin`update entra_sso_users set next_check_at = now() - interval '1 day'
    where auth_user_id = any(${people.busy!})`;
  await shared!.admin`update entra_sso_users set next_check_at = now() - interval '1 hour'
    where auth_user_id = any(${people.quiet!})`;
  const claimed = (await claimDueEntraSsoUsers(client!.db, 2)).map((row) => row.tenantId);
  expect(claimed).toContain(quiet.tid);
});

test("SSO is offered to Enterprise organizations; Require SSO keeps the tenant", async () => {
  if (skip()) return;
  const domain = `${label()}.example`;
  const org = await organization(domain);
  expect(await entraSsoOfferedToOrganization(client!.db, org.accountId)).toBe(false);
  // A self-hosted install offers it to every organization, without a plan.
  expect(
    await entraSsoOfferedToOrganization(client!.db, org.accountId, { allOrganizations: true }),
  ).toBe(true);
  await shared!.admin`insert into organization_plans (account_id, plan_key, status)
    values (${org.accountId}::uuid, 'enterprise', 'active')
    on conflict (account_id) do update set plan_key = 'enterprise', status = 'active'`;
  expect(await entraSsoOfferedToOrganization(client!.db, org.accountId)).toBe(true);

  const tid = tenantId();
  await saveEntraSsoConnection(client!.db, {
    accountId: org.accountId,
    tenantId: tid,
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${org.ownerId}`,
    connectedByLabel: null,
  });
  await updateEntraSsoConnection(client!.db, org.accountId, {
    expectedRevision: 1,
    domains: [domain],
    enabled: true,
    requireSso: true,
    emergencyOwnerSubjectId: `user:${org.ownerId}`,
  });
  expect(
    await conflict(
      saveEntraSsoConnection(client!.db, {
        accountId: org.accountId,
        tenantId: tenantId(),
        tenantName: null,
        verifiedDomains: [domain],
        connectedBySubjectId: `user:${org.ownerId}`,
        connectedByLabel: null,
      }),
    ),
  ).toBe("require_sso_on");
});
