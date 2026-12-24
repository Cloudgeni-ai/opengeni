import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  evaluateSignupNetworkAccounts,
  getSpendableCreditBalance,
  grantPlanCreditPeriod,
  readSignupNetworkVelocitySettings,
  setSignupNetworkVelocitySettings,
  upsertOrganizationPlan,
  type DbClient,
  type SignupNetworkSource,
  type SignupNetworkVelocityChanges,
} from "../src";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { withAccountRls } from "../src/database";
import { evaluateSignupRules } from "../src/signup-decisions";
import { grantSignupRules } from "./fixtures/signup-rule-grant";

// Migration 2163: the service decides, the database says when. Synthetic
// organizations, networks and domains only.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let ownerClient: DbClient | null = null;
const HOUR = 3_600_000;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("signup-decisions", "signup_decisions");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
  ownerClient = createDb(shared.ownerUrl, { max: 2, searchPath: shared.schema });
  await shared.admin`select opengeni_private.set_promotion_enforcement(true,'test','signup decisions',true)`;
}, 180_000);
beforeEach(async () => {
  if (!shared) return;
  await grantSignupRules(shared.admin, true);
  await configure({
    mode: "enforce",
    signInNetworkMode: "enforce",
    deniedNetworkMode: "enforce",
    burstMode: "off",
  });
}, 180_000);
afterAll(async () => {
  if (shared) await grantSignupRules(shared.admin, false);
  await client?.close();
  await ownerClient?.close();
  await shared?.release();
}, 180_000);

const hex = (label: string) => new Bun.CryptoHasher("sha256").update(label).digest("hex");
function network(): SignupNetworkSource {
  const name = crypto.randomUUID();
  return { addressHash: hex(`address:${name}`), prefixHash: hex(`prefix:${name}`) };
}
type Owner = { accountId: string; userId: string };
async function configure(changes: SignupNetworkVelocityChanges) {
  await setSignupNetworkVelocitySettings(ownerClient!.db, {
    changes,
    operator: "operator:test",
    reason: "signup decisions test",
    expectedRevision: (await readSignupNetworkVelocitySettings(ownerClient!.db)).revision,
  });
}
const setupInput = (userId: string, email: string, source: SignupNetworkSource | null) => ({
  authUserId: userId,
  actorSubjectId: `user:${userId}`,
  organizationName: "Decision organization",
  operationId: crypto.randomUUID(),
  requestFingerprint: "a".repeat(64),
  trialCreditsEnabled: true,
  trialCreditModelIds: ["model-a"],
  signupNetwork: source,
  ownerEmail: email,
});
async function user(domain: string) {
  const userId = crypto.randomUUID();
  const email = `${userId}@${domain}`;
  await shared!.admin`insert into auth_users(id,name,email,email_verified)
    values (${userId},'Owner',${email},true)`;
  return { userId, email };
}
/** Signs up and gets Free credit; the evaluation after setup is left out. */
async function owner(source: SignupNetworkSource | null, domain = "example.test"): Promise<Owner> {
  const { userId, email } = await user(domain);
  const { setup } = await completeSelfServiceOrganizationSetupWithSignupNetwork(
    client!.db,
    setupInput(userId, email, source),
  );
  return { accountId: setup.organizationId, userId };
}
async function freeCredit(org: Owner) {
  const periodStart = new Date(Date.now() - 1000);
  const periodEnd = new Date(Date.now() + HOUR);
  const plan = { accountId: org.accountId, planKey: "free" as const };
  await upsertOrganizationPlan(client!.db, {
    ...plan,
    status: "active",
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
  });
  await grantPlanCreditPeriod(client!.db, { ...plan, periodStart, periodEnd });
}
/** What one model call may spend, as admission asks. */
async function admit(org: Owner) {
  return (await getSpendableCreditBalance(client!.db, org.accountId, "model-a")).balanceMicros;
}
async function evaluate(...orgs: Owner[]) {
  const failures: unknown[] = [];
  await evaluateSignupNetworkAccounts(
    client!.db,
    orgs.map((org) => org.accountId),
    (_id, error) => failures.push(error),
  );
  expect(failures).toEqual([]);
}
async function decision(org: Owner) {
  const [row] = await shared!.admin`select d.decision, h.rule_id
    from promotion_decisions d join opengeni_private.promotion_decision_history h
      on h.account_id = d.account_id and h.revision = d.revision
    where d.account_id = ${org.accountId}`;
  return row ? `${row.decision} ${row.rule_id}` : null;
}
async function decide(org: Owner, value: string) {
  await shared!
    .admin`select opengeni_private.set_promotion_decision(${org.accountId}::uuid, ${value},
    'operator-v1', 'manual-review', '{"reason":"test"}'::jsonb, 'operator:test',
    coalesce((select revision from promotion_decisions where account_id = ${org.accountId}), 0))`;
}
async function keptAt(org: Owner) {
  const [row] = await shared!.admin`select evaluated_at::text as at
    from opengeni_private.signup_rule_evaluations where account_id = ${org.accountId}`;
  return (row?.at as string | undefined) ?? null;
}
async function signIn({ userId }: Owner, address: string) {
  const { admin } = shared!;
  const { db } = client!;
  await admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(db, userId);
  await synchronizeCanonicalHumanLoginBindings(db, userId);
  const { activeIdentity } = (await getCanonicalHumanIdentityProjection(db, userId))!;
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(db, {
    authUserId: userId,
    providerId: "credential",
  });
  await admin`insert into auth_sessions (id, user_id, token, expires_at, ip_address, created_at,
      updated_at, identity_id, identity_revision, auth_revision, login_binding_id, login_binding_revision)
    values (${crypto.randomUUID()}, ${userId}, ${crypto.randomUUID()}, now() + interval '7 days',
      ${address}, clock_timestamp(), clock_timestamp(), ${activeIdentity!.id},
      ${activeIdentity!.identityRevision}, ${activeIdentity!.authRevision}, ${binding!.id},
      ${binding!.revision})`;
}
/** Setup inside a transaction the test holds open, with the settings the API hands over. */
async function setupIn(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  person: { userId: string; email: string },
  handed: { network?: SignupNetworkSource; mailDomain?: object },
): Promise<Owner> {
  const settings = {
    "opengeni.subject_id": `user:${person.userId}`,
    "opengeni.signup_credit_model_ids": '["model-a"]',
    "opengeni.signup_network_source": handed.network ? JSON.stringify(handed.network) : "",
    "opengeni.signup_owner_mail_domain": handed.mailDomain ? JSON.stringify(handed.mailDomain) : "",
  };
  for (const [name, value] of Object.entries(settings))
    await tx.execute(sql`select set_config(${name}, ${value}, true)`);
  const { authUserId, actorSubjectId, organizationName, operationId, requestFingerprint } =
    setupInput(person.userId, person.email, null);
  const [row] = (await tx.execute(
    sql`select complete_self_service_organization_setup(${JSON.stringify({
      authUserId,
      actorSubjectId,
      organizationName,
      operationId,
      requestFingerprint,
    })}::jsonb) as result`,
  )) as { result: { organizationId: string } }[];
  return { accountId: row!.result.organizationId, userId: person.userId };
}

test("an evaluation is kept and not repeated while nothing it depends on changes", async () => {
  if (!shared) return;
  const org = await owner(network());
  await freeCredit(org);
  expect(await admit(org)).toBeGreaterThan(0);
  const first = await keptAt(org);
  expect(first).not.toBeNull();
  await owner(network()); // unrelated
  expect(await admit(org)).toBeGreaterThan(0);
  expect(await keptAt(org)).toBe(first);
  await shared.admin`update opengeni_private.signup_rule_evaluations
    set evaluated_at = now() - interval '6 hours 1 minute' where account_id = ${org.accountId}`;
  const old = await keptAt(org);
  await admit(org);
  expect(await keptAt(org)).not.toBe(old);
  const again = await keptAt(org);
  await configure({ exactHoldThreshold: 4 });
  await admit(org);
  expect(await keptAt(org)).not.toBe(again);
  await configure({ exactHoldThreshold: 3 });
}, 180_000);

for (const service of [false, true]) {
  const who = service ? "the service" : "the SQL rules";
  test(`no Free credit is usable once a signup crosses the limit: ${who}`, async () => {
    if (!shared) return;
    await grantSignupRules(shared.admin, service);
    const source = network();
    const [first, second] = [await owner(source), await owner(source)];
    await freeCredit(first);
    await freeCredit(second);
    const granted = await admit(first);
    expect(granted).toBeGreaterThan(0);
    expect(await admit(second)).toBe(granted);
    expect((await keptAt(first)) !== null).toBe(service);
    // The third crosses it. Nobody evaluates the others: their next model call must.
    const third = await owner(source);
    expect(await admit(first)).toBe(0);
    expect(await admit(second)).toBe(0);
    expect(await admit(third)).toBe(0);
    for (const org of [first, second, third])
      expect(await decision(org)).toBe("held ip-velocity-exact-v1");
  }, 180_000);

  test(`nor once a sign-in crosses it: ${who}`, async () => {
    if (!shared) return;
    await grantSignupRules(shared.admin, service);
    const address = `203.0.${service ? 113 : 114}.7`;
    const orgs = [await owner(network()), await owner(network()), await owner(network())];
    for (const org of orgs) await freeCredit(org);
    await signIn(orgs[0]!, address);
    await signIn(orgs[1]!, address);
    for (const org of orgs) expect(await admit(org)).toBeGreaterThan(0);
    await signIn(orgs[2]!, address);
    // Its own next call sees the sign-in, and records it for the others.
    expect(await admit(orgs[2]!)).toBe(0);
    expect(await admit(orgs[0]!)).toBe(0);
    expect(await admit(orgs[1]!)).toBe(0);
    expect(await decision(orgs[0]!)).toBe("held ip-velocity-sign-in-v1");
  }, 180_000);

  test(`nor once an organization on its network is denied: ${who}`, async () => {
    if (!shared) return;
    await grantSignupRules(shared.admin, service);
    const source = network();
    const earlier = await owner(source);
    const later = await owner(source);
    await freeCredit(later);
    expect(await admit(later)).toBeGreaterThan(0);
    await decide(earlier, "denied");
    expect(await admit(later)).toBe(0);
    expect(await decision(later)).toBe("held denied-network-exact-v1");
  }, 180_000);

  test(`an open automatic card request counts like a hold, an operator's doesn't: ${who}`, async () => {
    if (!shared) return;
    await grantSignupRules(shared.admin, service);
    for (const actor of ["service:promotion-detector", "operator:test"]) {
      const source = network();
      const earlier = await owner(source);
      const later = await owner(source);
      await freeCredit(later);
      expect(await admit(later)).toBeGreaterThan(0);
      await shared.admin`select opengeni_private.set_promotion_decision(${earlier.accountId}::uuid,
        'verification_required', 'email-cluster-v1', 'email-slow-domain-v1', '{}'::jsonb, ${actor}, 0)`;
      const automatic = actor === "service:promotion-detector";
      expect((await admit(later)) === 0).toBe(automatic);
      expect(await decision(later)).toBe(automatic ? "held denied-network-exact-v1" : null);
    }
  }, 180_000);

  test(`a slow domain hold ends when a colleague works: ${who}`, async () => {
    if (!shared) return;
    await grantSignupRules(shared.admin, service);
    const domain = `firm-${crypto.randomUUID().slice(0, 8)}.io`;
    const orgs = [await owner(null, domain), await owner(null, domain), await owner(null, domain)];
    await evaluate(...orgs);
    for (const org of orgs) expect(await decision(org)).toBe("held email-slow-domain-v1");
    await freeCredit(orgs[0]!).catch(() => undefined); // held: no Free credit yet
    await admit(orgs[0]!);
    expect(await decision(orgs[0]!)).toBe("eligible email-slow-domain-released-v1");
    await evaluate(orgs[1]!);
    expect(await decision(orgs[1]!)).toBe("eligible email-slow-domain-released-v1");
  }, 180_000);
}

test("a signup elsewhere in the same network prefix ends what the others kept", async () => {
  if (!shared) return;
  await configure({ prefixHoldThreshold: 3 });
  try {
    const { prefixHash } = network();
    const near = () => owner({ ...network(), prefixHash });
    const first = await near();
    await near();
    await evaluate(first);
    expect(await keptAt(first)).not.toBeNull();
    await near();
    await evaluate(first);
    expect(await decision(first)).toBe("held ip-velocity-prefix-v1");
  } finally {
    await configure({ prefixHoldThreshold: null });
  }
}, 180_000);

test("a signup through the same relay, with a domain of its own, does too", async () => {
  if (!shared) return;
  await configure({ burstMode: "enforce", burstHoldThreshold: 3, burstWindowSeconds: 300 });
  const relayed = () => owner(null, `p${crypto.randomUUID().slice(0, 8)}.addy.io`);
  const first = await relayed();
  await relayed();
  await evaluate(first);
  expect(await decision(first)).toBeNull();
  expect(await keptAt(first)).not.toBeNull();
  await relayed();
  await evaluate(first);
  expect(await decision(first)).toBe("held signup-burst-v1");
}, 180_000);

// In the next two an operator has released the organization that changes, so
// nothing but the change itself can end what the others kept.
test("a sign-in recorded for a released organization ends what the others kept", async () => {
  if (!shared) return;
  const address = "203.0.115.7";
  const orgs = [await owner(network()), await owner(network()), await owner(network())];
  const [first, second, released] = orgs as [Owner, Owner, Owner];
  await signIn(first, address);
  await signIn(second, address);
  // An owner's own sign-in in the last minute would end it as well.
  await shared.admin`update auth_sessions set created_at = created_at - interval '5 minutes'
    where user_id in (${first.userId}, ${second.userId})`;
  await decide(released, "eligible");
  await admit(released);
  await evaluate(second, released, first);
  expect(await decision(first)).toBeNull();
  const kept = await keptAt(first);
  await evaluate(first);
  expect(await keptAt(first)).toBe(kept);
  await signIn(released, address);
  await evaluate(released);
  expect(await decision(released)).toBe("eligible manual-review");
  await evaluate(first);
  expect(await decision(first)).toBe("held ip-velocity-sign-in-v1");
}, 180_000);

test("the first model call of a released colleague ends a slow domain hold", async () => {
  if (!shared) return;
  const domain = `firm-${crypto.randomUUID().slice(0, 8)}.io`;
  const orgs = [await owner(null, domain), await owner(null, domain), await owner(null, domain)];
  const [first, , released] = orgs as [Owner, Owner, Owner];
  await evaluate(...orgs);
  await decide(released, "eligible");
  await evaluate(...orgs);
  expect(await decision(first)).toBe("held email-slow-domain-v1");
  expect(await keptAt(released)).not.toBeNull();
  await admit(released);
  await evaluate(first);
  expect(await decision(first)).toBe("eligible email-slow-domain-released-v1");
}, 180_000);

test("a slow domain hold that ends hands over to another rule in the same call", async () => {
  if (!shared) return;
  await configure({ mode: "off", deniedNetworkMode: "off" });
  const domain = `firm-${crypto.randomUUID().slice(0, 8)}.io`;
  const source = network();
  const orgs = [
    await owner(source, domain),
    await owner(source, domain),
    await owner(source, domain),
  ];
  await evaluate(...orgs);
  for (const org of orgs) expect(await decision(org)).toBe("held email-slow-domain-v1");
  await configure({ mode: "enforce" });
  await admit(orgs[0]!);
  expect(await decision(orgs[0]!)).toBe("held ip-velocity-exact-v1");
}, 180_000);

test("a slow domain hold stays while another mail rule holds the organization", async () => {
  if (!shared) return;
  const domain = `firm-${crypto.randomUUID().slice(0, 8)}.io`;
  const orgs = [await owner(null, domain), await owner(null, domain), await owner(null, domain)];
  await evaluate(...orgs);
  await configure({ emailDomainMode: "enforce", emailDomainHoldThreshold: 3 });
  try {
    await admit(orgs[0]!);
    expect(await decision(orgs[0]!)).toBe("held email-slow-domain-v1");
  } finally {
    await configure({ emailDomainMode: "observe" });
  }
}, 180_000);

test("a signup that commits around an evaluation is never missed, in either order", async () => {
  if (!shared) return;
  for (const signupCommitsFirst of [true, false]) {
    const source = network();
    const [first] = [await owner(source), await owner(source)];
    const person = await user("example.test");
    let recorded!: () => void;
    let evaluated!: () => void;
    const signedUp = new Promise<void>((resolve) => (recorded = resolve));
    const mayCommit = new Promise<void>((resolve) => (evaluated = resolve));
    // The third signup is written but not committed while the first is evaluated.
    const signup = client!.db.transaction(async (tx) => {
      await setupIn(tx, person, { network: source });
      recorded();
      await mayCommit;
    });
    await signedUp;
    await withAccountRls(client!.db, first!.accountId, async (tx) => {
      await evaluateSignupRules(tx, first!.accountId);
      if (signupCommitsFirst) {
        evaluated();
        await signup;
      }
    });
    evaluated();
    await signup;
    // It could not count the third one, and that ends what it kept.
    expect(await decision(first!)).toBeNull();
    expect(await keptAt(first!)).not.toBeNull();
    await evaluate(first!);
    expect(await decision(first!)).toBe("held ip-velocity-exact-v1");
  }
}, 180_000);

test("many concurrent model calls of one farm all end in a hold, without a deadlock", async () => {
  if (!shared) return;
  const source = network();
  const orgs: Owner[] = [];
  for (let index = 0; index < 6; index += 1) orgs.push(await owner(source));
  await Promise.all([...orgs, ...orgs, ...orgs].map((org) => evaluate(org)));
  for (const org of orgs) expect(await decision(org)).toMatch(/^held /);
}, 180_000);

test("an operator's release stands", async () => {
  if (!shared) return;
  const source = network();
  const orgs = [await owner(source), await owner(source), await owner(source)];
  await evaluate(...orgs);
  await decide(orgs[0]!, "eligible");
  await configure({ windowHours: 23 });
  await evaluate(orgs[0]!);
  expect(await decision(orgs[0]!)).toBe("eligible manual-review");
  await configure({ windowHours: 24 });
}, 180_000);

test("when the service cannot store its matches, the SQL rules decide in the same call", async () => {
  if (!shared) return;
  const source = network();
  const orgs = [await owner(source), await owner(source), await owner(source)];
  await shared.admin.unsafe(`create function pg_temp_break() returns trigger language plpgsql as
    $$ begin raise exception 'broken'; end $$`);
  await shared.admin.unsafe(`create trigger break_it before insert on
    opengeni_private.signup_rule_evaluations for each row execute function pg_temp_break()`);
  try {
    await evaluate(orgs[0]!);
  } finally {
    await shared.admin.unsafe(`drop trigger break_it on opengeni_private.signup_rule_evaluations`);
    await shared.admin.unsafe(`drop function pg_temp_break()`);
  }
  expect(await keptAt(orgs[0]!)).toBeNull();
  expect(await decision(orgs[0]!)).toBe("held ip-velocity-exact-v1");
}, 180_000);

test("revoking only the storing routine hands back to the SQL rules without a restart", async () => {
  if (!shared) return;
  const source = network();
  const orgs = [await owner(source), await owner(source), await owner(source)];
  await evaluate(await owner(network())); // this process has used both routines
  const routine = "opengeni_private.record_signup_rule_matches_v1(uuid,text,bigint,jsonb,jsonb)";
  await shared.admin.unsafe(`revoke execute on function ${routine} from opengeni_app`);
  try {
    await evaluate(orgs[0]!);
  } finally {
    await shared.admin.unsafe(`grant execute on function ${routine} to opengeni_app`);
  }
  expect(await keptAt(orgs[0]!)).toBeNull();
  expect(await decision(orgs[0]!)).toBe("held ip-velocity-exact-v1");
}, 180_000);

test("the runtime role decides only for the organization in scope and reads no table", async () => {
  if (!shared) return;
  const [one, other] = [await owner(network()), await owner(network())];
  const asOne = (statement: ReturnType<typeof sql>) =>
    withAccountRls(client!.db, one.accountId, async (tx) => await tx.execute(statement));
  const [facts] = (await asOne(
    sql`select opengeni_private.signup_rule_facts_v1(${other.accountId}::uuid, false) as facts`,
  )) as unknown as { facts: unknown }[];
  expect(facts!.facts).toBeNull();
  await expect(
    asOne(sql`select opengeni_private.record_signup_rule_matches_v1(${other.accountId}::uuid,
      pg_current_snapshot()::text, 1, '[]'::jsonb, null)`),
  ).rejects.toThrow();
  // Only the three signup rules, never another decision.
  await expect(
    asOne(sql`select opengeni_private.record_signup_rule_matches_v1(${one.accountId}::uuid,
      pg_current_snapshot()::text, 1,
      '[{"policyVersion":"operator-v1","ruleId":"x","hold":true,"evidence":{}}]'::jsonb, null)`),
  ).rejects.toThrow();
  for (const table of ["signup_rule_evaluations", "signup_rule_changes"])
    await expect(asOne(sql.raw(`select * from opengeni_private.${table}`))).rejects.toThrow();
}, 180_000);

test("the class of a mail domain comes from the service, for the stored address only", async () => {
  if (!shared) return;
  const stored = async (org: Owner) => {
    const [row] = await shared!.admin`select domain_kind, domain_hash is not null as grouped
      from opengeni_private.signup_owner_email_domains where account_id = ${org.accountId}`;
    return { ...row };
  };
  expect(await stored(await owner(null, "gmail.com"))).toEqual({
    domain_kind: "public",
    grouped: false,
  });
  expect(await stored(await owner(null, "duck.com"))).toEqual({
    domain_kind: "relay",
    grouped: true,
  });
  // The service's class wins over the database's own list, which calls it a company.
  const mailDomain = {
    domainSha256: hex("new-relay.io"),
    kind: "relay",
    provider: "new-relay.io",
  };
  const setup = async (domain: string) => {
    const person = await user(domain);
    return await client!.db.transaction((tx) => setupIn(tx, person, { mailDomain }));
  };
  expect(await stored(await setup("new-relay.io"))).toMatchObject({ domain_kind: "relay" });
  expect(await stored(await setup("other-company.io"))).toMatchObject({ domain_kind: "company" });
}, 180_000);

test("an evaluation on a network with many signups is kept, not repeated", async () => {
  if (!shared) return;
  const source = network();
  const org = await owner(source);
  await shared.admin`insert into opengeni_private.signup_network_sources
      (data_schema, account_id, owner_auth_user_id, address_hash, prefix_hash, set_up_at)
    select ${shared.schema}, gen_random_uuid(), 'crowd', ${source.addressHash}, ${source.prefixHash},
      now() - n * interval '1 second' from generate_series(1, 5000) n`;
  await evaluate(org);
  expect(await decision(org)).toBe("held ip-velocity-exact-v1");
  const kept = await keptAt(org);
  await evaluate(org);
  await evaluate(org);
  expect(await keptAt(org)).toBe(kept);
}, 180_000);
