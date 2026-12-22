import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  ensureManagedAccessForUser,
  ensureManagedAccessForUserWithOrganizationMemberships,
  getBillingBalance,
  nestedPostgresSqlState,
  upsertOrganizationPlan,
  type DbClient,
} from "../src";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";

// Migration 1923: people whose verified sign-in email is at an operator-set
// domain use no plan seat. The fixture catalog's Free plan has five seats.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const FREE_SEATS = 5;
beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("seat-exempt-domains", "seat_exempt_data");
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

async function sqlState(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    return nestedPostgresSqlState(error);
  }
  return null;
}

async function revision() {
  const [row] = await shared!.admin`select coalesce(max(revision),0)::int as revision
    from opengeni_private.seat_exempt_email_domain_revisions where data_schema = ${shared!.schema}`;
  return row!.revision as number;
}

async function setDomains(domains: string[], expected?: number) {
  const [row] = await shared!.admin`select opengeni_private.set_seat_exempt_email_domains(
    ${domains}::text[], 'operator:test', 'seat exemption test', ${expected ?? (await revision())}::bigint) as result`;
  return row!.result as {
    revision: number;
    domains: string[];
    previousRevision: number;
    previousDomains: string[];
  };
}

/** Runs with the list set, and always leaves it empty for the next test. */
async function withDomains<T>(domains: string[], fn: () => Promise<T>): Promise<T> {
  await setDomains(domains);
  try {
    return await fn();
  } finally {
    await setDomains([]);
  }
}

/** An organization (Free: five seats) whose owner has no sign-in row, so the owner always counts. */
async function organization(planKey = "free") {
  const userId = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@customer.test`,
    name: "Customer owner",
  });
  const accountId = access.defaultAccountId!;
  await upsertOrganizationPlan(client!.db, { accountId, planKey, status: "active" });
  return { accountId, subject: `user:${userId}` };
}

async function person(email: string, verified = true) {
  const userId = crypto.randomUUID();
  await shared!.admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Person', ${email}, ${verified})`;
  return { userId, subject: `user:${userId}`, email };
}

const unique = (domain: string) => `${crypto.randomUUID()}@${domain}`;

const invite = (
  accountId: string,
  actorSubjectId: string,
  targetEmail = unique("customer.test"),
  targetSubjectId: string | null = null,
) =>
  createOrganizationInvitation(client!.db, {
    organizationId: accountId,
    actorSubjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId,
    targetEmail,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

async function member(accountId: string, subjectId: string, status = "provisioning") {
  return await shared!.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
    await tx`insert into organization_memberships(account_id,subject_id,role,status) values (${accountId},${subjectId},'member',${status})`;
  });
}

async function lifecycle(accountId: string, statement: (tx: any) => Promise<unknown>) {
  return await shared!.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
    await statement(tx);
  });
}

const seatsUsed = async (accountId: string) =>
  (await getBillingBalance(client!.db, accountId)).plan?.seatsUsed;

async function asProductionOwnerPosture<T>(fn: () => Promise<T>): Promise<T> {
  // Production's migration owner has BYPASSRLS; the test owner does not.
  const [row] = await shared!.admin<Array<{ owner: string }>>`
    select pg_get_userbyid(proowner)::text as owner from pg_proc
    where oid = 'opengeni_private.enforce_organization_plan_seats()'::regprocedure`;
  const owner = row!.owner;
  await shared!.admin.unsafe(`ALTER ROLE "${owner.replaceAll('"', '""')}" BYPASSRLS`);
  try {
    return await fn();
  } finally {
    await shared!.admin.unsafe(`ALTER ROLE "${owner.replaceAll('"', '""')}" NOBYPASSRLS`);
  }
}

test("with no list, a person at any domain still uses a seat", async () => {
  if (!client || !shared) return;
  const { accountId } = await organization();
  const staff = await person(unique("staff.test"));
  await member(accountId, staff.subject);
  expect(await revision()).toBe(0);
  expect(await seatsUsed(accountId)).toBe(2);
}, 180_000);

test("the list is owner-only, revision-fenced, normalized and validated", async () => {
  if (!client || !shared) return;
  const start = await revision();
  const written = await setDomains([" @Staff.Test ", "staff.test", "PARTNER.example"], start);
  expect(written).toMatchObject({
    revision: start + 1,
    previousRevision: start,
    domains: ["partner.example", "staff.test"],
    previousDomains: [],
  });
  // A stale revision writes nothing.
  expect(await sqlState(() => setDomains(["other.test"], start))).toBe("40001");
  for (const invalid of [
    ["no-dot"],
    ["someone@staff.test"],
    ["staff..test"],
    ["-staff.test"],
    ["*.staff.test"],
    [""],
    Array.from({ length: 101 }, (_, index) => `d${index}.test`),
  ]) {
    expect(await sqlState(() => setDomains(invalid, start + 1))).toBe("22023");
  }
  expect(
    await sqlState(
      () =>
        shared!
          .admin`select opengeni_private.set_seat_exempt_email_domains(NULL, 'operator:test', 'seat exemption test', ${start + 1}::bigint)`,
    ),
  ).toBe("22023");
  expect(
    await sqlState(
      () =>
        shared!
          .admin`select opengeni_private.set_seat_exempt_email_domains(ARRAY['staff.test'], 'operator:test', 'short', ${start + 1}::bigint)`,
    ),
  ).toBe("23514");
  expect(await revision()).toBe(start + 1);

  // The runtime role can neither change nor read the list, nor call the helpers.
  for (const statement of [
    sql`select opengeni_private.set_seat_exempt_email_domains(ARRAY['forged.test'], 'operator:forged', 'Runtime role attempt', ${start + 1}::bigint)`,
    sql`select * from opengeni_private.seat_exempt_email_domain_revisions`,
    sql`select opengeni_private.seat_exempt_email_domains()`,
    sql`select opengeni_private.seat_exempt_subject('user:x', ARRAY['staff.test'])`,
    sql`select opengeni_private.seat_exempt_invitation(NULL, 'x@staff.test', ARRAY['staff.test'])`,
  ]) {
    expect(await sqlState(() => Promise.resolve(client!.db.execute(statement)))).toBe("42501");
  }

  const cleared = await setDomains([], start + 1);
  expect(cleared).toMatchObject({
    revision: start + 2,
    domains: [],
    previousDomains: ["partner.example", "staff.test"],
  });
  const history = await shared.admin`select revision::int, domains, operator, reason
    from opengeni_private.seat_exempt_email_domain_revisions where data_schema = ${shared.schema} order by revision`;
  expect(history.map((row) => row.revision)).toEqual(
    Array.from({ length: start + 2 }, (_, index) => index + 1),
  );
  expect(history.at(-1)).toMatchObject({
    operator: "operator:test",
    reason: "seat exemption test",
  });

  const options = {
    expectedRole: "opengeni_app",
    targetSchema: shared.schema,
    rlsStrategy: "force" as const,
  };
  const posture = await inspectRuntimeDatabasePosture(client.db, options);
  expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
  const routines = await shared.admin`select p.proname, p.proconfig,
      has_function_privilege('opengeni_app', p.oid, 'EXECUTE') as runtime_execute
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'opengeni_private' and p.proname in ('set_seat_exempt_email_domains',
        'seat_exempt_email_domains', 'seat_exempt_subject', 'seat_exempt_invitation',
        'enforce_organization_plan_seats'))
      or (n.nspname = ${shared.schema} and p.proname = 'organization_plan_seats_used')
    order by p.proname`;
  expect(routines).toHaveLength(6);
  for (const routine of routines) {
    expect(routine.proconfig).toEqual([
      `search_path=pg_catalog, ${shared.schema}, opengeni_private, pg_temp`,
    ]);
    // The seat trigger's own grants are untouched by this migration.
    if (routine.proname !== "enforce_organization_plan_seats")
      expect(routine.runtime_execute).toBe(routine.proname === "organization_plan_seats_used");
  }
}, 180_000);

test("only a verified sign-in email at a listed domain is exempt", async () => {
  if (!client || !shared) return;
  await withDomains(["staff.test"], async () => {
    const { accountId } = await organization("pro");
    const exempt = await person(unique("STAFF.test"));
    await member(accountId, exempt.subject);
    expect(await seatsUsed(accountId)).toBe(1);
    // Each of these still uses a seat.
    for (const counted of [
      await person(unique("staff.test"), false),
      await person(unique("sub.staff.test")),
      await person(unique("notstaff.test")),
      await person(unique("staff.test.example")),
      await person(`${crypto.randomUUID()}@staff.test@customer.test`),
    ]) {
      const before = (await seatsUsed(accountId))!;
      await member(accountId, counted.subject);
      expect(await seatsUsed(accountId)).toBe(before + 1);
    }
    // A subject with no sign-in row, and non-human subjects, are unchanged.
    await member(accountId, `external_user:${crypto.randomUUID()}`);
    await member(accountId, `service:${crypto.randomUUID()}`);
    expect(await seatsUsed(accountId)).toBe(6);
  });
}, 180_000);

for (const posture of ["production", "restricted"] as const) {
  test(`a full organization can still add exempt people, and nobody else (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    await withDomains(["staff.test"], async () => {
      const { accountId, subject } = await organization();
      for (let seats = 1; seats < FREE_SEATS; seats++) await invite(accountId, subject);
      expect(await seatsUsed(accountId)).toBe(FREE_SEATS);
      expect(await sqlState(() => invite(accountId, subject))).toBe("P0S01");

      // An invitation to a listed address, a new member, and a reactivation.
      const invited = await person(unique("staff.test"));
      const invitation = await run(() => invite(accountId, subject, invited.email));
      const direct = await person(unique("staff.test"));
      await run(() => member(accountId, direct.subject));
      const suspended = await person(unique("staff.test"));
      await member(accountId, suspended.subject, "suspended");
      await run(() =>
        lifecycle(
          accountId,
          (tx) =>
            tx`update organization_memberships set status='provisioning' where account_id=${accountId} and subject_id=${suspended.subject}`,
        ),
      );
      expect(await seatsUsed(accountId)).toBe(FREE_SEATS);

      // Sign-in binds the invitation and acceptance joins, all without a seat.
      const fresh = createDb(shared!.appUrl, { max: 1, searchPath: shared!.schema });
      try {
        await run(() =>
          ensureManagedAccessForUserWithOrganizationMemberships(fresh.db, {
            userId: invited.userId,
            email: invited.email,
            name: "Person",
            emailVerified: true,
          }),
        );
      } finally {
        await fresh.close();
      }
      const [bound] = await shared!.admin<
        Array<{ target_subject_id: string | null; revision: string }>
      >`select target_subject_id, revision::text from organization_membership_invitations where id = ${invitation.id}`;
      expect(bound?.target_subject_id).toBe(invited.subject);
      await run(() =>
        acceptOrganizationInvitation(client!.db, {
          organizationId: accountId,
          actorSubjectId: invited.subject,
          operationId: crypto.randomUUID(),
          invitationId: invitation.id,
          expectedRevision: Number(bound!.revision),
        }),
      );
      expect(await seatsUsed(accountId)).toBe(FREE_SEATS);

      // The cap still holds for everyone else, including an unverified
      // address at the listed domain.
      expect(await sqlState(() => invite(accountId, subject))).toBe("P0S01");
      const unverified = await person(unique("staff.test"), false);
      expect(await sqlState(() => member(accountId, unverified.subject))).toBe("P0S01");
      expect(await sqlState(() => member(accountId, `user:${crypto.randomUUID()}`))).toBe("P0S01");
    });
  }, 180_000);
}

test("an exempt invitation cannot be turned into a seat for someone else", async () => {
  if (!client || !shared) return;
  await withDomains(["staff.test"], async () => {
    const { accountId, subject } = await organization();
    for (let seats = 1; seats < FREE_SEATS; seats++) await invite(accountId, subject);
    const free = await invite(accountId, subject, unique("staff.test"));
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS);

    // Binding it to a person who is not exempt needs a seat, and there is none.
    const outsider = await person(unique("customer.test"));
    expect(
      await sqlState(() =>
        lifecycle(
          accountId,
          (tx) =>
            tx`update organization_membership_invitations set target_subject_id=${outsider.subject} where id=${free.id}`,
        ),
      ),
    ).toBe("P0S01");
    // The outsider cannot join through it either.
    expect(await sqlState(() => member(accountId, outsider.subject))).toBe("P0S01");

    // An invitation that names a person follows that person, not its address.
    expect(
      await sqlState(() => invite(accountId, subject, unique("staff.test"), outsider.subject)),
    ).toBe("P0S01");
    const staff = await person(unique("staff.test"));
    await invite(accountId, subject, unique("customer.test"), staff.subject);
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS);
  });
}, 180_000);

test("an invitation that holds a seat keeps it when bound, and frees it when an exempt person takes it", async () => {
  if (!client || !shared) return;
  await withDomains(["staff.test"], async () => {
    const { accountId, subject } = await organization();
    const held = await invite(accountId, subject);
    for (let seats = 2; seats < FREE_SEATS; seats++) await invite(accountId, subject);
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS);
    const outsider = await person(unique("customer.test"));
    await lifecycle(
      accountId,
      (tx) =>
        tx`update organization_membership_invitations set target_subject_id=${outsider.subject} where id=${held.id}`,
    );
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS);
    const staff = await person(unique("staff.test"));
    await lifecycle(
      accountId,
      (tx) =>
        tx`update organization_membership_invitations set target_subject_id=${staff.subject} where id=${held.id}`,
    );
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS - 1);
    await invite(accountId, subject);
    expect(await sqlState(() => invite(accountId, subject))).toBe("P0S01");
  });
}, 180_000);

test("taking a domain off the list makes its people count again, and nobody loses access", async () => {
  if (!client || !shared) return;
  const { accountId, subject } = await organization();
  const staff = [await person(unique("staff.test")), await person(unique("staff.test"))];
  await withDomains(["staff.test"], async () => {
    for (const each of staff) await member(accountId, each.subject);
    for (let seats = 1; seats < FREE_SEATS; seats++) await invite(accountId, subject);
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS);
  });
  expect(await seatsUsed(accountId)).toBe(FREE_SEATS + 2);
  expect(await sqlState(() => invite(accountId, subject))).toBe("P0S01");
  const active = await shared.admin`select count(*)::int as count from organization_memberships
    where account_id=${accountId} and status in ('active','provisioning')`;
  expect(active[0]!.count).toBe(3);
  // A person who changes to another address counts again too.
  await withDomains(["staff.test"], async () => {
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS);
    await shared!
      .admin`update auth_users set email=${unique("customer.test")} where id=${staff[0]!.userId}`;
    expect(await seatsUsed(accountId)).toBe(FREE_SEATS + 1);
  });
}, 180_000);
