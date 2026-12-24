import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  evaluateSignupNetworkAccounts,
  readSignupNetworkVelocitySettings,
  replayStoredSignups,
  setSignupNetworkVelocitySettings,
  type DbClient,
  type SignupNetworkVelocityChanges,
} from "../src";
import { grantSignupRules } from "./fixtures/signup-rule-grant";
import * as domains from "../src/signup-mail-domains";
import { countedDecision, signupPeersAt } from "../src/signup-peers";
import { readSignupReplaySnapshot } from "../src/signup-replay";
import { signupRuleMatches } from "../src/signup-rules";

// The signup rules in TypeScript against the database routines: the same signups
// must give the same evidence and the same holds, compared once rule by rule
// and once through the service path that stores them (migration 2163).
// Synthetic organizations, networks and domains only.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let ownerClient: DbClient | null = null;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("signup-rules", "signup_rules");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
  ownerClient = createDb(shared.ownerUrl, { max: 2, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await ownerClient?.close();
  await shared?.release();
}, 180_000);

const hex = (label: string) => new Bun.CryptoHasher("sha256").update(label).digest("hex");
/** Repeatable random numbers (mulberry32), so a failure can be run again. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    next,
    chance: (probability: number) => next() < probability,
    pick: <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!,
  };
}

async function configure(changes: SignupNetworkVelocityChanges) {
  await setSignupNetworkVelocitySettings(ownerClient!.db, {
    changes,
    operator: "operator:test",
    reason: "signup rules test",
    expectedRevision: (await readSignupNetworkVelocitySettings(ownerClient!.db)).revision,
  });
}
async function decide(accountId: string, decision: string, policy = "operator-v1") {
  const actor = policy === "operator-v1" ? "operator:test" : "service:promotion-detector";
  await shared!
    .admin`select opengeni_private.set_promotion_decision(${accountId}::uuid, ${decision},
    ${policy}, ${policy}, '{"reason":"test"}'::jsonb, ${actor},
    coalesce((select revision from promotion_decisions where account_id = ${accountId}), 0))`;
}

type Signup = {
  setUpAt: Date;
  network?: string | null;
  signIns?: { name: string; from: Date; to: Date }[];
  /** A mail domain name; its class and hashes are the database's. */
  domain?: string | null;
  ownerUserId?: string | null;
  signal?: "disposable" | "clear" | null;
  admittedAt?: Date | null;
};

/** Stores one signup as the setup triggers leave it. */
async function signup(input: Signup): Promise<string> {
  const { admin } = shared!;
  const schema = shared!.schema;
  const [account] = await admin`insert into managed_accounts(name, external_source, external_id)
    values ('Rules organization', 'opengeni:additional-organization', ${crypto.randomUUID()})
    returning id::text as id`;
  const accountId = String(account!.id);
  const time = input.setUpAt.toISOString();
  if (input.network)
    await admin`insert into opengeni_private.signup_network_sources
      (data_schema, account_id, owner_auth_user_id, address_hash, prefix_hash, set_up_at)
      values (${schema}, ${accountId}, ${input.ownerUserId ?? accountId}, ${hex(input.network)},
        ${hex(input.network.split("/")[0]!)}, ${time})`;
  await admin`insert into opengeni_private.signup_network_owner_setups (data_schema, account_id, set_up_at)
    values (${schema}, ${accountId}, ${time}) on conflict do nothing`;
  // The setup trigger wrote a mail record without an owner; this is the real one.
  await admin`delete from opengeni_private.signup_owner_email_domains where account_id = ${accountId}`;
  if (input.domain) {
    await admin`insert into opengeni_private.signup_owner_email_domains (data_schema, account_id,
        owner_auth_user_id, domain_kind, domain_hash, provider_hash, set_up_at, mail_signal, first_admitted_at)
      select ${schema}, ${accountId}, ${input.ownerUserId ?? null}, kind,
        case when kind in ('relay','personal_relay','academic','company') then ${hex(`d:${input.domain}`)} end,
        case when kind in ('relay','personal_relay') then
          encode(sha256(convert_to(opengeni_private.signup_email_domain_provider(${input.domain}), 'UTF8')), 'hex') end,
        ${time}, ${input.signal ?? null}, ${input.admittedAt?.toISOString() ?? null}
      from (select opengeni_private.signup_email_domain_kind(${input.domain}) as kind) as class`;
  }
  for (const seen of input.signIns ?? [])
    await admin`insert into opengeni_private.signup_network_owner_addresses
      (data_schema, account_id, address_hash, first_seen_at, last_seen_at)
      values (${schema}, ${accountId}, ${hex(`s:${seen.name}`)}, ${seen.from.toISOString()}, ${seen.to.toISOString()})
      on conflict do nothing`;
  return accountId;
}

/** Lets the database evaluate every organization, then compares all evidence. */
async function expectSameAsDatabase(accountIds: string[]) {
  const failures: unknown[] = [];
  const evaluate = () =>
    evaluateSignupNetworkAccounts(client!.db, accountIds, (_id, error) => failures.push(error));
  await evaluate();
  // Holds of the first pass count in the second.
  await shared!.admin`delete from opengeni_private.promotion_detector_observations`;
  await evaluate();
  expect(failures).toEqual([]);
  const observations = await shared!.admin`
    select account_id::text as account_id, policy_version, evidence
    from opengeni_private.promotion_detector_observations where data_schema = ${shared!.schema}`;
  const stored = new Map(
    observations.map((row) => [`${row.account_id} ${row.policy_version}`, row.evidence]),
  );
  const { settings, now, subjects } = await readSignupReplaySnapshot(ownerClient!.db);
  const peers = signupPeersAt(subjects)(now);
  let matches = 0;
  let holds = 0;
  const rules = new Set<string>();
  for (const { record, history } of subjects.filter(({ exists }) => exists)) {
    const found = signupRuleMatches(settings, record, peers, now);
    for (const match of found) {
      const key = `${record.accountId} ${match.policyVersion}`;
      expect({ key, evidence: match.evidence }).toEqual({
        key,
        evidence: stored.get(key) as Record<string, unknown>,
      });
      stored.delete(key);
      matches += 1;
      rules.add(match.ruleId);
    }
    // An operator's decision stands; otherwise the hold is the same.
    if (!history.some((entry) => entry.actor.startsWith("operator:"))) {
      const held = history.some((entry) => countedDecision(entry) === "held");
      expect({ id: record.accountId, held }).toEqual({
        id: record.accountId,
        held: found.some((match) => match.hold),
      });
      if (held) holds += 1;
    }
  }
  expect([...stored.keys()]).toEqual([]);
  await expectServiceDecidesTheSame(accountIds);
  return { matches, holds, rules };
}

const DETECTOR = "service:promotion-detector";
async function outcome(accountIds: string[]) {
  const observations = await shared!.admin`
    select account_id::text as account_id, policy_version, evidence
    from opengeni_private.promotion_detector_observations
    where account_id = any(${accountIds}::uuid[]) order by 1, 2`;
  const decisions = await shared!.admin`
    select d.account_id::text as account_id, d.decision, d.actor, h.policy_version, h.rule_id
    from promotion_decisions d join opengeni_private.promotion_decision_history h
      on h.account_id = d.account_id and h.revision = d.revision
    where d.account_id = any(${accountIds}::uuid[]) order by 1`;
  return { observations: [...observations], decisions: [...decisions] };
}

/** Undoes the automatic decisions and lets the service make them again. */
async function expectServiceDecidesTheSame(accountIds: string[]) {
  const { admin, schema } = shared!;
  const before = await outcome(accountIds);
  await admin`delete from promotion_decisions where actor = ${DETECTOR}
    and account_id = any(${accountIds}::uuid[]) and account_id in (select account_id from opengeni_private.promotion_decision_history
      group by account_id having bool_and(actor = ${DETECTOR}))`;
  await admin`delete from opengeni_private.promotion_decision_history h
    where h.account_id = any(${accountIds}::uuid[])
      and not exists (select 1 from promotion_decisions d where d.account_id = h.account_id)`;
  await admin`truncate opengeni_private.promotion_detector_observations,
    opengeni_private.signup_rule_evaluations, opengeni_private.signup_rule_changes`;
  await grantSignupRules(admin, true);
  try {
    // A hold ends the evaluations it matters to, so a later pass repeats exactly
    // those, until a pass finds nothing left to evaluate.
    const passes: number[] = [];
    const failures: unknown[] = [];
    for (let pass = 0; pass < 6 && passes.at(-1) !== 0; pass += 1) {
      const [mark] = await admin`select clock_timestamp()::text as at`;
      await evaluateSignupNetworkAccounts(client!.db, accountIds, (_id, error) =>
        failures.push(error),
      );
      const [kept] = await admin`select count(*)::int as count
        from opengeni_private.signup_rule_evaluations
        where data_schema = ${schema} and evaluated_at >= ${mark!.at}::timestamptz`;
      passes.push(Number(kept!.count));
    }
    expect(failures).toEqual([]);
    expect(await outcome(accountIds)).toEqual(before);
    expect(passes[0]).toBeGreaterThan(0);
    expect(passes.at(-1)).toBe(0);
  } finally {
    await grantSignupRules(admin, false);
  }
}

async function reset() {
  await shared!.admin`truncate opengeni_private.signup_network_sources,
    opengeni_private.signup_network_owner_setups, opengeni_private.signup_network_owner_addresses,
    opengeni_private.signup_owner_email_domains, opengeni_private.promotion_detector_observations`;
}

test("every listed mail domain has the class and provider the database gives it", async () => {
  if (!shared) return;
  const listed = [
    ...domains.RESERVED_MAIL_DOMAINS,
    ...domains.SHARED_RELAY_MAIL_DOMAINS,
    ...domains.PERSONAL_RELAY_MAIL_DOMAINS,
    ...domains.DYNAMIC_DNS_MAIL_DOMAINS,
    ...domains.PUBLIC_MAIL_DOMAINS,
  ];
  const names = [
    ...listed.flatMap((name) => [name, `person.${name}`, `a.b.${name}`, `not${name}`]),
    ...domains.RESERVED_MAIL_TOP_LEVEL_DOMAINS.map((name) => `company.${name}`),
    ...domains.PUBLIC_MAIL_FIRST_LABELS.flatMap((name) => [
      `${name}.com`,
      `${name}.co.uk`,
      `x.${name}.com`,
    ]),
    ...["school.edu", "edu.au", "mail.school.edu.au", "school.ac.uk", "ac.uk", "school.ac.com"],
    ...["", " ", "nodot", "Company.IO.", " company.io ", "company.io..", "a b.com", "bücher.de"],
    ...["company.io", "mail.company.io", ".company.io", "-", ".", "..", "x.", "1.2.3.4"],
  ];
  const rows =
    await shared.admin`select name, opengeni_private.signup_email_domain_kind(name) as kind,
      opengeni_private.signup_email_domain_provider(name) as provider,
      opengeni_private.signup_email_domain_key(name) as key
    from unnest(${names}::text[]) as name`;
  expect(
    names.map((name) => ({
      name,
      kind: domains.signupMailDomainKind(name),
      provider: domains.signupMailDomainProvider(name),
      key: domains.signupMailDomainKey(name),
    })),
  ).toEqual(rows.map((row) => ({ ...row })) as never);
  expect(domains.signupMailDomainKind(null)).toBe("unknown");
}, 180_000);

const SETTINGS: { name: string; seed: number; changes: SignupNetworkVelocityChanges }[] = [
  {
    name: "all rules enforced",
    seed: 1,
    changes: {
      mode: "enforce",
      signInNetworkMode: "enforce",
      deniedNetworkMode: "enforce",
      emailDomainMode: "enforce",
      prefixHoldThreshold: 6,
    },
  },
  {
    name: "all rules observed",
    seed: 2,
    changes: {
      mode: "observe",
      signInNetworkMode: "observe",
      deniedNetworkMode: "observe",
      emailDomainMode: "observe",
      burstMode: "observe",
      deniedDomainMode: "observe",
      disposableMailMode: "observe",
      slowDomainMode: "observe",
      prefixHoldThreshold: null,
    },
  },
  {
    name: "some rules off, other thresholds",
    seed: 3,
    changes: {
      mode: "off",
      signInNetworkMode: "enforce",
      deniedNetworkMode: "enforce",
      windowHours: 6,
      exactHoldThreshold: 2,
      emailDomainMode: "off",
      burstMode: "enforce",
      burstHoldThreshold: 3,
      burstWindowSeconds: 120,
      deniedDomainMode: "enforce",
      deniedDomainHoldThreshold: 1,
      deniedDomainLookbackDays: 3,
      disposableMailMode: "off",
      slowDomainMode: "enforce",
      slowDomainWindowHours: 48,
    },
  },
  {
    name: "mail rules off",
    seed: 4,
    changes: {
      mode: "enforce",
      signInNetworkMode: "off",
      deniedNetworkMode: "off",
      windowHours: 24,
      exactHoldThreshold: 3,
      prefixHoldThreshold: 4,
      burstMode: "off",
      deniedDomainMode: "off",
      slowDomainMode: "off",
    },
  },
  {
    name: "automatic holds ask for a card",
    seed: 5,
    changes: {
      mode: "enforce",
      signInNetworkMode: "enforce",
      deniedNetworkMode: "enforce",
      windowHours: 24,
      exactHoldThreshold: 3,
      prefixHoldThreshold: null,
      emailDomainMode: "enforce",
      burstMode: "enforce",
      deniedDomainMode: "enforce",
      slowDomainMode: "enforce",
      cardClearsHoldsMode: "enforce",
    },
  },
];

for (const { name, seed, changes } of SETTINGS) {
  test(`random signups give the database's evidence and holds: ${name}`, async () => {
    if (!shared) return;
    await reset();
    await configure(changes);
    const { next, chance, pick } = random(seed);
    const now = Date.now();
    const networks = Array.from({ length: 14 }, (_, index) => `net${index % 5}-${seed}/${index}`);
    const signInNames = Array.from({ length: 9 }, (_, index) => `sign-in-${seed}-${index}`);
    const mailDomains = [
      ...["gmail.com", "duck.com", "relay.firefox.com", "one.anonaddy.com", "two.anonaddy.com"],
      ...[
        "home.duckdns.org",
        "lab.duckdns.org",
        "school.edu",
        "firm-a.io",
        "firm-b.io",
        "firm-c.io",
      ],
      ...["example.com", "nodot"],
    ];
    const owners = Array.from({ length: 40 }, () => crypto.randomUUID());
    // Signups come in clusters, so that windows and thresholds are crossed.
    const moments = Array.from({ length: 18 }, () => now - next() * 9 * DAY - MINUTE);
    const accountIds: string[] = [];
    for (let index = 0; index < 130; index += 1) {
      const reach = pick([5_000, 60_000, HOUR, 20 * HOUR]);
      const setUpAt = new Date(Math.min(now - 1_000, pick(moments) + (next() - 0.5) * reach));
      const around = (hours: number) =>
        new Date(Math.min(now, setUpAt.getTime() + (next() - 0.6) * hours * HOUR));
      accountIds.push(
        await signup({
          setUpAt,
          network: chance(0.7) ? pick(networks) : null,
          domain: chance(0.9) ? pick(mailDomains) : null,
          ownerUserId: chance(0.8) ? pick(owners) : null,
          signal: pick([null, null, "clear", "clear", "disposable"] as const),
          admittedAt: chance(0.1) ? around(2) : null,
          signIns: Array.from({ length: Math.floor(next() * 4) }, () => {
            const [from, to] = [around(60), around(60)].sort((a, b) => a.getTime() - b.getTime());
            return { name: pick(signInNames), from: from!, to: to! };
          }),
        }),
      );
    }
    for (const accountId of accountIds) {
      if (chance(0.15))
        await decide(
          accountId,
          pick(["denied", "denied", "held", "eligible", "verification_required"]),
        );
    }
    const { matches, holds, rules } = await expectSameAsDatabase(accountIds);
    expect(matches).toBeGreaterThan(40);
    if (Object.values(changes).includes("enforce")) expect(holds).toBeGreaterThan(5);
    else expect(holds).toBe(0);
    expect(rules.size).toBeGreaterThan(2);
  }, 180_000);
}

test("a group larger than the read bound is counted like the database counts it", async () => {
  if (!shared) return;
  await reset();
  await configure({
    mode: "observe",
    signInNetworkMode: "observe",
    burstMode: "observe",
    cardClearsHoldsMode: "off",
  });
  const start = Date.now() - 2 * HOUR;
  const accountId = await signup({
    setUpAt: new Date(start),
    network: "crowd/1",
    domain: "crowd.io",
  });
  await shared.admin`insert into opengeni_private.signup_network_sources
      (data_schema, account_id, owner_auth_user_id, address_hash, prefix_hash, set_up_at)
    select ${shared.schema}, gen_random_uuid(), 'crowd', ${hex("crowd/1")}, ${hex("crowd")},
      ${new Date(start).toISOString()}::timestamptz + n * interval '1 second'
    from generate_series(1, 600) n`;
  await shared.admin`insert into opengeni_private.signup_owner_email_domains
      (data_schema, account_id, domain_kind, domain_hash, set_up_at)
    select ${shared.schema}, gen_random_uuid(), 'company', ${hex("d:crowd.io")},
      ${new Date(start).toISOString()}::timestamptz + n * interval '1 millisecond'
    from generate_series(1, 600) n`;
  await expectSameAsDatabase([accountId]);
}, 180_000);

test("the replay counts wrong holds, compares with what was stored and changes nothing", async () => {
  if (!shared) return;
  await reset();
  await configure({
    mode: "enforce",
    signInNetworkMode: "off",
    deniedNetworkMode: "enforce",
    windowHours: 24,
    exactHoldThreshold: 3,
    prefixHoldThreshold: null,
    emailDomainMode: "observe",
    burstMode: "enforce",
    burstHoldThreshold: 4,
    burstWindowSeconds: 10,
    slowDomainMode: "enforce",
    slowDomainHoldThreshold: 3,
    slowDomainWindowHours: 24,
    disposableMailMode: "enforce",
    deniedDomainMode: "enforce",
  });
  const start = Date.now() - 20 * HOUR;
  const at = (minutes: number) => new Date(start + minutes * MINUTE);
  // Three on one network are held: one of them pays, one was denied since.
  const office = [
    await signup({ setUpAt: at(0), network: "office/1" }),
    await signup({ setUpAt: at(5), network: "office/1" }),
    await signup({ setUpAt: at(10), network: "office/1" }),
  ];
  // A new organization on a network a held one used, a day after it.
  const later = await signup({ setUpAt: at(18 * 60), network: "cafe/1" });
  const heldOnly = await signup({ setUpAt: at(20), network: "cafe/1" });
  // Colleagues who work: three on one domain, used before the third came.
  const working = [
    await signup({ setUpAt: at(30), domain: "working.io", admittedAt: at(31) }),
    await signup({ setUpAt: at(40), domain: "working.io" }),
    await signup({ setUpAt: at(50), domain: "working.io" }),
  ];
  // The same, but nobody worked until after the third.
  const unused = [
    await signup({ setUpAt: at(60), domain: "unused.io" }),
    await signup({ setUpAt: at(70), domain: "unused.io" }),
    await signup({ setUpAt: at(80), domain: "unused.io", admittedAt: at(90) }),
  ];
  await evaluateSignupNetworkAccounts(client!.db, [...office, ...working]);
  await decide(heldOnly, "held", "additional-organization-v1");
  await evaluateSignupNetworkAccounts(client!.db, [later]);
  await shared.admin`insert into organization_plans(account_id, plan_key, status)
    values (${office[0]!}, 'pro', 'active')`;
  await decide(office[1]!, "denied");

  const state = async () =>
    await shared!.admin`select
      (select count(*)::int from opengeni_private.promotion_decision_history) as decisions,
      (select count(*)::int from opengeni_private.promotion_detector_observations) as observations,
      (select md5(string_agg(m::text, '' order by account_id))
        from opengeni_private.signup_owner_email_domains m) as mail`;
  const before = await state();
  const report = await replayStoredSignups(ownerClient!.db);
  expect(await state()).toEqual(before);

  expect(report.stored).toMatchObject({ organizations: 11, withNetwork: 5, withMailDomain: 6 });
  expect(report.held).toMatchObject({
    organizations: 7,
    paying: 1,
    operatorDenied: 1,
    realCustomers: 1,
  });
  expect(report.heldByRule["ip-velocity-exact-v1"]!.organizations).toBe(3);
  // The later one, and the two that came to the office after a held one.
  expect(report.heldByRule["denied-network-exact-v1"]!.organizations).toBe(3);
  // The working group was used in time; the unused one was full before anyone worked.
  expect(report.heldByRule["email-slow-domain-v1"]!.organizations).toBe(3);
  expect(unused.length).toBe(3);
  expect(report.comparedWithStored).toEqual({
    sameRule: 4,
    otherRule: 0,
    replayOnlyDecidedOtherwise: 0,
    replayOnly: 3, // the unused group was never evaluated here
    storedOnly: 0,
    underOtherSettings: 0,
  });
  // Once a card clears the held organization at the café, the later one is free.
  expect(report.withCardClearing).toEqual({ held: 6, noLongerHeld: 1 });
  // Counts only.
  const text = JSON.stringify(report);
  for (const secret of [...office, ...working, later, "working.io", hex("office/1").slice(0, 16)])
    expect(text).not.toContain(secret);
}, 180_000);
