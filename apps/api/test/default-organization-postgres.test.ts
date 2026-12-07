import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  createOrganizationInvitation,
  ensureCanonicalHumanIdentityForAuthUser,
  getSelfServiceOrganizationOnboardingState,
  listSelfOrganizationMemberships,
  nestedPostgresSqlState,
  saveEntraSsoConnection,
  synchronizeCanonicalHumanLoginBindings,
  updateEntraSsoConnection,
  updateOrganizationMember,
  type DbClient,
} from "@opengeni/db";
import {
  checkDefaultOrganizationAtStartup,
  joinDefaultOrganization,
  placeNewManagedAccount,
  type DefaultOrganizationObservability,
} from "../src/auth/default-organization";
import { completeEntraSsoSignIn } from "../src/auth/entra-sso-sign-in";

// A self-hosted deployment's default organization (OPENGENI_DEFAULT_ORGANIZATION_ID,
// docs/deployment.md) against migrated PostgreSQL through the runtime role.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "default-organization",
    "default_organization",
  );
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 8, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const label = () => crypto.randomUUID().slice(0, 8);

async function user(email: string, options: { verified?: boolean; name?: string } = {}) {
  const userId = crypto.randomUUID();
  await shared!.admin`insert into auth_users(id,name,email,email_verified)
    values (${userId},${options.name ?? "Staff person"},${email},${options.verified ?? true})`;
  await shared!
    .admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'google', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(client!.db, userId);
  await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  return userId;
}

async function selfServiceOrganization(ownerId: string) {
  const { setup } = await completeSelfServiceOrganizationSetupWithSignupNetwork(client!.db, {
    authUserId: ownerId,
    actorSubjectId: `user:${ownerId}`,
    organizationName: "Staff",
    operationId: crypto.randomUUID(),
    requestFingerprint: "a".repeat(64),
    trialCreditsEnabled: true,
    trialCreditModelIds: ["model-a"],
    signupNetwork: null,
    signupMailSignal: null,
  });
  return setup.organizationId;
}

async function staffOrganization() {
  const domain = `${label()}.example`;
  const ownerId = await user(`owner@${domain}`);
  const organizationId = await selfServiceOrganization(ownerId);
  return { domain, ownerId, organizationId };
}

function recorder() {
  const logs: Array<{ level: string; message: string; attributes: Record<string, unknown> }> = [];
  const counters: Array<{ name: string; labels?: Record<string, string> }> = [];
  const observability: DefaultOrganizationObservability = {
    info: (message, attributes = {}) => void logs.push({ level: "info", message, attributes }),
    warn: (message, attributes = {}) => void logs.push({ level: "warn", message, attributes }),
    incrementCounter: (input) => void counters.push(input),
  };
  return { logs, counters, observability };
}

async function memberships(authUserId: string, organizationId: string) {
  return (await listSelfOrganizationMemberships(client!.db, `user:${authUserId}`)).filter(
    (membership) => membership.organizationId === organizationId,
  );
}

async function onboardingState(authUserId: string, email: string) {
  return await getSelfServiceOrganizationOnboardingState(client!.db, {
    authUserId,
    email,
    emailVerified: true,
  });
}

test("a verified sign-in joins the default organization once, as a member, and skips onboarding", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  const email = `person-${label()}@${org.domain}`;
  const person = await user(email, { name: "Person" });
  const { logs, counters, observability } = recorder();

  expect(
    await joinDefaultOrganization(client.db, settings, { authUserId: person }, observability),
  ).toBe("joined");
  expect(
    await joinDefaultOrganization(client.db, settings, { authUserId: person }, observability),
  ).toBe("already_member");
  expect(await memberships(person, org.organizationId)).toMatchObject([
    { role: "member", status: "active" },
  ]);
  expect(await onboardingState(person, email)).toBe("complete");
  // One join line, with ids only.
  expect(logs).toEqual([
    {
      level: "info",
      message: "Managed account joined an organization",
      attributes: {
        managedAuthUserId: person,
        placementOrganizationId: org.organizationId,
        placementVia: "default_organization",
      },
    },
  ]);
  expect(JSON.stringify(logs)).not.toContain(email);
  expect(counters).toEqual([
    expect.objectContaining({
      name: "opengeni_managed_account_placements_total",
      labels: { event: "organization_joined", via: "default_organization" },
    }),
  ]);

  // Organization setup is then refused: no stray organization of their own.
  const refused = await selfServiceOrganization(person).then(
    () => null,
    (error: unknown) => nestedPostgresSqlState(error),
  );
  expect(refused).toBe("55000");
});

test("a new account is logged once with where it landed", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  const joined = await user(`new-${label()}@${org.domain}`);
  const unverified = await user(`unverified-${label()}@${org.domain}`, { verified: false });
  const { logs, observability } = recorder();
  await placeNewManagedAccount(
    client.db,
    settings,
    { authUserId: joined, emailVerified: true },
    observability,
  );
  await placeNewManagedAccount(
    client.db,
    settings,
    { authUserId: unverified, emailVerified: false },
    observability,
  );
  // Unset: still one line per account, landing in onboarding.
  const elsewhere = await user(`elsewhere-${label()}@other.example`);
  await placeNewManagedAccount(
    client.db,
    {},
    { authUserId: elsewhere, emailVerified: true },
    observability,
  );
  expect(logs.map((log) => [log.message, log.attributes])).toEqual([
    [
      "Managed account created",
      {
        managedAuthUserId: joined,
        placementOrganizationId: org.organizationId,
        placementVia: "default_organization",
      },
    ],
    [
      "Managed account created",
      {
        managedAuthUserId: unverified,
        placementOrganizationId: "none",
        placementVia: "onboarding",
      },
    ],
    [
      "Managed account created",
      { managedAuthUserId: elsewhere, placementOrganizationId: "none", placementVia: "onboarding" },
    ],
  ]);
  expect(await memberships(unverified, org.organizationId)).toEqual([]);
});

test("a pending invitation keeps its role, even one sent to the email before the account existed", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  // Invited by email only, before they ever signed in.
  const email = `invited-${label()}@${org.domain}`;
  await createOrganizationInvitation(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: `user:${org.ownerId}`,
    operationId: crypto.randomUUID(),
    targetSubjectId: null,
    targetEmail: email,
    role: "admin",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const person = await user(email);
  const { logs, observability } = recorder();
  await placeNewManagedAccount(
    client.db,
    settings,
    { authUserId: person, emailVerified: true },
    observability,
  );
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: person })).toBe(
    "invitation_pending",
  );
  expect(await memberships(person, org.organizationId)).toEqual([]);
  expect(await onboardingState(person, email)).toBe("invitation_pending");
  const [invitation] = await shared!.admin<{ role: string; status: string }[]>`
    select role, status from organization_membership_invitations
    where account_id = ${org.organizationId}::uuid and target_email = ${email}`;
  expect(invitation).toEqual({ role: "admin", status: "pending" });
  expect(logs.map((log) => log.attributes)).toEqual([
    {
      managedAuthUserId: person,
      placementOrganizationId: org.organizationId,
      placementVia: "invitation",
    },
  ]);
});

test("only verified emails in the configured domains join", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = {
    defaultOrganizationId: org.organizationId,
    defaultOrganizationEmailDomains: [org.domain],
  };
  const outsideEmail = `contractor-${label()}@elsewhere.example`;
  const outside = await user(outsideEmail);
  const unverified = await user(`unverified-${label()}@${org.domain}`, { verified: false });
  const inside = await user(`staff-${label()}@${org.domain.toUpperCase()}`);
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: outside })).toBe(
    "not_eligible",
  );
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: unverified })).toBe(
    "not_eligible",
  );
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: inside })).toBe("joined");
  expect(await memberships(outside, org.organizationId)).toEqual([]);
  expect(await memberships(unverified, org.organizationId)).toEqual([]);
  // Outside the list: ordinary onboarding.
  expect(await onboardingState(outside, outsideEmail)).toBe("required");
});

test("unset runs no query at all", async () => {
  const untouchable = new Proxy(
    {},
    {
      get() {
        throw new Error("the database was used");
      },
    },
  ) as never;
  expect(await joinDefaultOrganization(untouchable, {}, { authUserId: crypto.randomUUID() })).toBe(
    "disabled",
  );
  await checkDefaultOrganizationAtStartup(untouchable, {});
});

test("concurrent first sign-ins produce one membership", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  const person = await user(`tabs-${label()}@${org.domain}`);
  const { logs, observability } = recorder();
  const outcomes = await Promise.all(
    Array.from({ length: 6 }, () =>
      joinDefaultOrganization(client!.db, settings, { authUserId: person }, observability),
    ),
  );
  expect(outcomes).not.toContain("failed");
  // One of them joined; the others found them a member. One join line.
  expect(outcomes.filter((outcome) => outcome === "joined")).toHaveLength(1);
  expect(outcomes.filter((outcome) => outcome !== "joined")).toEqual(
    Array(5).fill("already_member"),
  );
  expect(
    logs.filter((log) => log.message === "Managed account joined an organization"),
  ).toHaveLength(1);
  expect(await memberships(person, org.organizationId)).toMatchObject([
    { role: "member", status: "active" },
  ]);
  expect(logs.filter((log) => log.level === "warn")).toEqual([]);
  const [invitations] = await shared!.admin<{ count: number }[]>`
    select count(*)::int as count from organization_membership_invitations
    where account_id = ${org.organizationId}::uuid and target_subject_id = ${`user:${person}`}`;
  expect(invitations?.count).toBe(1);
});

test("a person an admin suspended or removed is not added back", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  for (const kind of ["suspend", "offboard"] as const) {
    const person = await user(`${kind}-${label()}@${org.domain}`);
    expect(await joinDefaultOrganization(client.db, settings, { authUserId: person })).toBe(
      "joined",
    );
    const [membership] = await shared!.admin<{ id: string; authorization_revision: number }[]>`
      select id, authorization_revision from organization_memberships
      where account_id = ${org.organizationId}::uuid and subject_id = ${`user:${person}`}`;
    await updateOrganizationMember(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: `user:${org.ownerId}`,
      operationId: crypto.randomUUID(),
      membershipId: membership!.id,
      transition: { kind, expectedAuthorizationRevision: membership!.authorization_revision },
    });
    expect(await joinDefaultOrganization(client.db, settings, { authUserId: person })).toBe(
      "already_member",
    );
    expect((await memberships(person, org.organizationId)).map((row) => row.status)).toEqual([
      kind === "suspend" ? "suspended" : "revoked",
    ]);
  }
});

test("an organization that doesn't exist warns and joins nobody", async () => {
  if (!client) return;
  const settings = { defaultOrganizationId: crypto.randomUUID() };
  const email = `lost-${label()}@missing.example`;
  const person = await user(email);
  const { logs, observability } = recorder();
  await checkDefaultOrganizationAtStartup(client.db, settings, observability);
  expect(
    await joinDefaultOrganization(client.db, settings, { authUserId: person }, observability),
  ).toBe("failed");
  expect(logs.map((log) => [log.level, log.message, log.attributes])).toEqual([
    [
      "warn",
      "OPENGENI_DEFAULT_ORGANIZATION_ID adds anyone who signs up with a verified email; set OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS or OPENGENI_ALLOWED_USER_EMAILS to limit it to your staff",
      {},
    ],
    [
      "warn",
      "OPENGENI_DEFAULT_ORGANIZATION_ID names an organization that does not exist; nobody joins it until it does",
      {},
    ],
    [
      "warn",
      "Could not add a person to the default organization; they set up their own",
      { reason: "missing_organization", placementOrganizationId: settings.defaultOrganizationId },
    ],
  ]);
  // At most once a minute per reason and organization.
  expect(
    await joinDefaultOrganization(client.db, settings, { authUserId: person }, observability),
  ).toBe("failed");
  expect(logs).toHaveLength(3);
  // They set up their own as usual.
  expect(await onboardingState(person, email)).toBe("required");
  await selfServiceOrganization(person);
});

test("the startup check warns only when nothing limits who joins", async () => {
  if (!client) return;
  const org = await staffOrganization();
  for (const limited of [
    { defaultOrganizationEmailDomains: [org.domain] },
    { allowedUserEmails: [`owner@${org.domain}`] },
    { managedAuthNewSignupsEnabled: false },
  ]) {
    const { logs, observability } = recorder();
    await checkDefaultOrganizationAtStartup(
      client.db,
      { defaultOrganizationId: org.organizationId, ...limited },
      observability,
    );
    expect(logs).toEqual([]);
  }
  const { logs, observability } = recorder();
  await checkDefaultOrganizationAtStartup(
    client.db,
    { defaultOrganizationId: org.organizationId },
    observability,
  );
  expect(logs.map((log) => log.message)).toEqual([
    "OPENGENI_DEFAULT_ORGANIZATION_ID adds anyone who signs up with a verified email; set OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS or OPENGENI_ALLOWED_USER_EMAILS to limit it to your staff",
  ]);
});

test("a passkey-only account never joins", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const id = crypto.randomUUID();
  const person = await user(`${id}@passkey.invalid`);
  expect(
    await joinDefaultOrganization(
      client.db,
      { defaultOrganizationId: org.organizationId },
      { authUserId: person },
    ),
  ).toBe("not_eligible");
  expect(await memberships(person, org.organizationId)).toEqual([]);
});

test("a suspended or removed person doesn't get back in with another account of the same mailbox", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  for (const kind of ["suspend", "offboard"] as const) {
    const local = `${kind}-${label()}`;
    const person = await user(`${local}@${org.domain}`);
    expect(await joinDefaultOrganization(client.db, settings, { authUserId: person })).toBe(
      "joined",
    );
    const [membership] = await shared!.admin<{ id: string; authorization_revision: number }[]>`
      select id, authorization_revision from organization_memberships
      where account_id = ${org.organizationId}::uuid and subject_id = ${`user:${person}`}`;
    await updateOrganizationMember(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: `user:${org.ownerId}`,
      operationId: crypto.randomUUID(),
      membershipId: membership!.id,
      transition: { kind, expectedAuthorizationRevision: membership!.authorization_revision },
    });
    for (const email of [`${local}+second@${org.domain}`, `${local}+third@${org.domain}`]) {
      const second = await user(email);
      expect(await joinDefaultOrganization(client.db, settings, { authUserId: second })).toBe(
        "not_added_back",
      );
      expect(await memberships(second, org.organizationId)).toEqual([]);
      // They go through ordinary onboarding; an admin can invite them.
      expect(await onboardingState(second, email)).toBe("required");
    }
  }
  // Someone else in the same domain still joins.
  const colleague = await user(`colleague-${label()}@${org.domain}`);
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: colleague })).toBe(
    "joined",
  );
});

test("a removed person's mailbox is remembered from their invitation after the account is gone", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  const local = `gone-${label()}`;
  const person = await user(`${local}@${org.domain}`);
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: person })).toBe("joined");
  const [membership] = await shared!.admin<{ id: string; authorization_revision: number }[]>`
    select id, authorization_revision from organization_memberships
    where account_id = ${org.organizationId}::uuid and subject_id = ${`user:${person}`}`;
  await updateOrganizationMember(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: `user:${org.ownerId}`,
    operationId: crypto.randomUUID(),
    membershipId: membership!.id,
    transition: {
      kind: "offboard",
      expectedAuthorizationRevision: membership!.authorization_revision,
    },
  });
  // Their account's email changed out of reach (as after deletion); only the
  // invitation they accepted still names the mailbox.
  await shared!.admin`update auth_users set email = ${`${crypto.randomUUID()}@deleted.invalid`}
    where id = ${person}`;
  const again = await user(`${local}@${org.domain}`);
  expect(await joinDefaultOrganization(client.db, settings, { authUserId: again })).toBe(
    "not_added_back",
  );
});

test("a pending member invitation is accepted for the person; a half-finished join completes", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const settings = { defaultOrganizationId: org.organizationId };
  const person = await user(`leftover-${label()}@${org.domain}`);
  // As if an earlier join created its invitation and then failed to accept it.
  await createOrganizationInvitation(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: `user:${org.ownerId}`,
    operationId: crypto.randomUUID(),
    targetSubjectId: `user:${person}`,
    targetEmail: `leftover@${org.domain}`,
    role: "member",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const { logs, observability } = recorder();
  expect(
    await joinDefaultOrganization(client.db, settings, { authUserId: person }, observability),
  ).toBe("joined");
  expect(await memberships(person, org.organizationId)).toMatchObject([
    { role: "member", status: "active" },
  ]);
  expect(logs.map((log) => log.message)).toEqual(["Managed account joined an organization"]);
});

test("concurrent joins on two API replicas produce one membership and one join", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const person = await user(`replicas-${label()}@${org.domain}`);
  // A second instance of the module: its own in-process single flight, as on
  // another replica.
  const modulePath = new URL("../src/auth/organization-auto-join.ts", import.meta.url).pathname;
  const replicas = [
    (await import(modulePath)) as typeof import("../src/auth/organization-auto-join"),
    (await import(
      `${modulePath}?replica=2`
    )) as typeof import("../src/auth/organization-auto-join"),
  ];
  // The default organization accepts a pending member invitation, so a replica
  // that sees the other's invitation before its accept commits accepts it too
  // and finds the membership. Without that (Entra) it reports the invitation
  // pending; the person is a member at their next request either way.
  for (let round = 0; round < 8; round += 1) {
    const acceptPendingMemberInvitation = round % 2 === 0;
    const subject = round === 0 ? person : await user(`replicas-${label()}@${org.domain}`);
    const outcomes = await Promise.all(
      replicas.flatMap((replica) =>
        Array.from({ length: 2 }, () =>
          replica.joinOrganizationAsMember(client!.db, {
            organizationId: org.organizationId,
            authUserId: subject,
            email: `replicas@${org.domain}`,
            emailVerified: false,
            name: null,
            operationLabel: "opengeni:default-organization",
            acceptPendingMemberInvitation,
          }),
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome === "joined")).toHaveLength(1);
    for (const outcome of outcomes.filter((outcome) => outcome !== "joined")) {
      expect(
        acceptPendingMemberInvitation
          ? ["already_member"]
          : ["already_member", "invitation_pending"],
      ).toContain(outcome);
    }
    expect(await memberships(subject, org.organizationId)).toMatchObject([
      { role: "member", status: "active" },
    ]);
  }
});

test("Entra SSO keeps an emailed invitation's role instead of replacing it", async () => {
  if (!client) return;
  const org = await staffOrganization();
  const tenantId = crypto.randomUUID();
  await saveEntraSsoConnection(client.db, {
    accountId: org.organizationId,
    tenantId,
    tenantName: null,
    verifiedDomains: [org.domain],
    connectedBySubjectId: `user:${org.ownerId}`,
    connectedByLabel: null,
  });
  await updateEntraSsoConnection(client.db, org.organizationId, {
    expectedRevision: 1,
    domains: [org.domain],
    enabled: true,
    requireSso: false,
  });
  const email = `entra-${label()}@${org.domain}`;
  await createOrganizationInvitation(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: `user:${org.ownerId}`,
    operationId: crypto.randomUUID(),
    targetSubjectId: null,
    targetEmail: email,
    role: "admin",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const person = await user(email);
  await shared!
    .admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${person}, ${`${tenantId}:${crypto.randomUUID()}`},
      'microsoft', now(), now())`;
  const warnings: string[] = [];
  const joined: string[] = [];
  await completeEntraSsoSignIn(
    client.db,
    { authUserId: person, name: null },
    (message) => warnings.push(message),
    (organizationId) => joined.push(organizationId),
  );
  expect(warnings).toEqual([]);
  expect(joined).toEqual([]);
  const [invitation] = await shared!.admin<{ role: string; status: string }[]>`
    select role, status from organization_membership_invitations
    where account_id = ${org.organizationId}::uuid and target_email = ${email}`;
  expect(invitation).toEqual({ role: "admin", status: "pending" });
});
