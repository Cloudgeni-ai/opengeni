import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  completeSelfServiceOrganizationSetupWithSignupNetwork,
  createDb,
  evaluateSignupNetworkAccounts,
  FARM_SIGNALS_POLICY_VERSION,
  getSpendableCreditBalance,
  listSignupNetworkHolds,
  nestedPostgresSqlState,
  readSignupNetworkVelocitySettings,
  releaseSignupNetworkHolds,
  setSignupNetworkVelocitySettings,
  type DbClient,
  type SignupNetworkVelocityChanges,
} from "../src";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { rawRows } from "../src/database";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";

// Migration 1740: farm signals (rule farm-signals-v1). Synthetic accounts,
// synthetic mail domains and synthetic endpoints only.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let ownerClient: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("farm-signals", "farm_signals");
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

const unique = () => crypto.randomUUID().slice(0, 8);
type Org = { accountId: string; userId: string };

async function owner(domain: string): Promise<Org> {
  const userId = crypto.randomUUID();
  await shared!.admin`insert into auth_users(id,name,email,email_verified)
    values (${userId},'Farm owner',${`${userId.slice(0, 12)}@${domain}`},true)`;
  await shared!
    .admin`insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(client!.db, userId);
  await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  const { setup } = await completeSelfServiceOrganizationSetupWithSignupNetwork(client!.db, {
    authUserId: userId,
    actorSubjectId: `user:${userId}`,
    organizationName: "Farm organization",
    operationId: crypto.randomUUID(),
    requestFingerprint: "a".repeat(64),
    trialCreditsEnabled: true,
    trialCreditModelIds: ["model-a"],
    signupNetwork: null,
    signupMailSignal: null,
  });
  return { accountId: setup.organizationId, userId };
}

async function workspaceOf(org: Org): Promise<string> {
  const [row] = await shared!.admin<{ id: string }[]>`select id::text as id from workspaces
    where account_id = ${org.accountId} order by created_at, id limit 1`;
  return row!.id;
}

async function schedule(
  org: Org,
  spec: Record<string, unknown>,
  status: "active" | "paused" = "active",
): Promise<string> {
  const [row] = await shared!.admin<{ id: string }[]>`insert into scheduled_tasks
      (account_id, workspace_id, name, schedule, temporal_schedule_id, agent_config,
       execution_digest, status)
    values (${org.accountId}, ${await workspaceOf(org)}, 'Keepalive',
      ${shared!.admin.json(spec as never)}, ${`t-${crypto.randomUUID()}`},
      ${shared!.admin.json({})}, ${"d".repeat(64)}, ${status})
    returning id::text as id`;
  return row!.id;
}

async function connection(org: Org, endpoint: string, label: string | null): Promise<string> {
  const [row] = await shared!.admin<{ id: string }[]>`
    insert into organization_model_provider_connections
      (account_id, provider_kind, credential_encrypted, operation_id, request_hash,
       updated_by_subject_id, endpoint, compatible_api, label)
    values (${org.accountId}, 'openai_compatible', 'x', ${crypto.randomUUID()}, ${"a".repeat(64)},
      ${`user:${org.userId}`}, ${endpoint}, 'chat', ${label})
    returning id::text as id`;
  return row!.id;
}

async function configure(changes: SignupNetworkVelocityChanges) {
  const current = await readSignupNetworkVelocitySettings(ownerClient!.db);
  return await setSignupNetworkVelocitySettings(ownerClient!.db, {
    changes,
    operator: "operator:test",
    reason: "farm signals test",
    expectedRevision: current.revision,
  });
}

async function evaluate(org: Org) {
  const failures: unknown[] = [];
  await evaluateSignupNetworkAccounts(client!.db, [org.accountId], (_id, error) =>
    failures.push(error),
  );
  expect(failures).toEqual([]);
}

async function observation(org: Org): Promise<Record<string, any> | null> {
  const [row] = await shared!.admin<{ evidence: Record<string, any> }[]>`select evidence
    from opengeni_private.promotion_detector_observations
    where account_id = ${org.accountId} and policy_version = 'farm-signals-v1'`;
  return row?.evidence ?? null;
}

async function stamp(org: Org) {
  const [row] = await shared!
    .admin`select evaluated_at from opengeni_private.farm_signal_evaluations
    where account_id = ${org.accountId}`;
  return row ?? null;
}

async function decision(org: Org) {
  const [row] = await shared!.admin`select decision, revision::int as revision, actor
    from promotion_decisions where account_id = ${org.accountId}`;
  return row ?? null;
}

async function decide(org: Org, value: "denied" | "held" | "eligible") {
  const current = await decision(org);
  await shared!
    .admin`select opengeni_private.set_promotion_decision(${org.accountId}::uuid, ${value},
    'operator-v1', 'manual-review', '{"reason":"test review"}'::jsonb, 'operator:test',
    ${current?.revision ?? 0}::bigint)`;
}

async function lastHistory(org: Org) {
  const [row] = await shared!.admin`select policy_version, rule_id, actor, decision
    from opengeni_private.promotion_decision_history
    where account_id = ${org.accountId} order by revision desc limit 1`;
  return row ?? null;
}

async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return nestedPostgresSqlState(error) ?? "unknown";
  }
}

const tunnel = () => `https://${unique()}-quiet-lake.trycloudflare.com/v1`;

test("the matchers flag tunnels, pool/bridge/proxy names and sub-hourly agent-turn intervals only", async () => {
  if (!shared) return;
  const rows = await shared.admin<
    { endpoint: string; matches: string[]; host: string }[]
  >`select endpoint, opengeni_private.farm_signal_connection_matches(endpoint, label) as matches,
      opengeni_private.farm_signal_masked_host(endpoint) as host
    from (values
      ('https://abc-def.trycloudflare.com/v1', 'Opengeni SDK Pool'),
      ('https://x1.ngrok-free.app/v1', null),
      ('https://10-0-0-1.sslip.io/v1', 'gateway'),
      ('https://openrouter.ai/api/v1', 'OpenRouter'),
      ('https://api.gateway.example/v1', 'Bridge'),
      ('https://llm-proxy.corp.example/v1', 'gateway'),
      ('https://cambridge.example/v1', 'Liverpool pooling'),
      ('http://192.0.2.7:8080/v1', 'Self-hosted')
    ) as sample(endpoint, label)`;
  expect(rows.map((row) => [row.matches, row.host])).toEqual([
    [["pool_proxy_bridge_name", "tunnel_endpoint"], "*.trycloudflare.com"],
    [["tunnel_endpoint"], "*.ngrok-free.app"],
    [["tunnel_endpoint"], "*.sslip.io"],
    [[], "openrouter.ai"],
    [["pool_proxy_bridge_name"], "*.gateway.example"],
    [["pool_proxy_bridge_name"], "*.corp.example"],
    // Whole words only: no hit inside other words.
    [[], "cambridge.example"],
    [[], "ip-address"],
  ]);
  const [seconds] = await shared.admin`select
      opengeni_private.farm_signal_schedule_seconds('{"type":"interval","everySeconds":600}', '{"kind":"agent_turn"}') as keepalive,
      opengeni_private.farm_signal_schedule_seconds('{"type":"interval","everySeconds":3600}', '{"kind":"agent_turn"}') as hourly,
      opengeni_private.farm_signal_schedule_seconds('{"type":"interval","everySeconds":600}', '{"kind":"knowledge_source_sync"}') as sync,
      opengeni_private.farm_signal_schedule_seconds('{"type":"interval","everySeconds":"600"}', '{"kind":"agent_turn"}') as malformed,
      opengeni_private.farm_signal_schedule_seconds('{"type":"calendar","hour":1,"minute":0}', '{"kind":"agent_turn"}') as calendar`;
  expect(seconds).toEqual({
    keepalive: "600",
    hourly: null,
    sync: null,
    malformed: null,
    calendar: null,
  });
}, 180_000);

const orgs: Record<string, Org> = {};

test("off by default: nothing is evaluated or recorded", async () => {
  if (!shared) return;
  expect((await readSignupNetworkVelocitySettings(ownerClient!.db)).farmSignalsMode).toBe("off");
  const farm = await owner(`off-${unique()}.test`);
  await connection(farm, tunnel(), "Bridge Pool");
  await schedule(farm, { type: "interval", everySeconds: 600 });
  await evaluate(farm);
  await getSpendableCreditBalance(client!.db, farm.accountId);
  expect(await observation(farm)).toBeNull();
  expect(await stamp(farm)).toBeNull();
  expect(await decision(farm)).toBeNull();
  orgs.offFarm = farm;
}, 180_000);

test("observe records each signal with masked evidence and excludes paid, Enterprise, embedded and exempt organizations", async () => {
  if (!shared) return;
  const run = unique();
  orgs.keepalive = await owner(`keepalive-${run}.test`);
  orgs.tunnel = await owner(`tunnel-${run}.test`);
  orgs.foreign = await owner(`foreign-${run}.test`);
  orgs.victim = await owner(`victim-${run}.test`);
  orgs.paid = await owner(`paid-${run}.test`);
  orgs.enterprise = await owner(`enterprise-${run}.test`);
  orgs.topup = await owner(`topup-${run}.test`);
  orgs.embedded = await owner(`embedded-${run}.test`);
  orgs.exempt = await owner(`exempt-${run}.test`);

  const keepaliveTask = await schedule(orgs.keepalive, { type: "interval", everySeconds: 600 });
  await schedule(orgs.keepalive, { type: "calendar", hour: 3, minute: 0, timeZone: "UTC" });
  const tunnelConnection = await connection(orgs.tunnel, tunnel(), "Opengeni SDK Pool");
  const victimWorkspace = await workspaceOf(orgs.victim);
  const foreignConnection = await connection(
    orgs.foreign,
    `https://api.opengeni.example/v1/workspaces/${victimWorkspace}`,
    "Upstream",
  );
  // Ordinary use: hourly and calendar schedules, a paused keepalive, an
  // ordinary provider and the organization's own workspace.
  await schedule(orgs.victim, { type: "interval", everySeconds: 3600 });
  await schedule(orgs.victim, { type: "calendar", hour: 9, minute: 30, timeZone: "UTC" });
  await schedule(orgs.victim, { type: "interval", everySeconds: 600 }, "paused");
  await connection(orgs.victim, "https://openrouter.ai/api/v1", "OpenRouter");
  await connection(
    orgs.victim,
    `https://api.opengeni.example/v1/workspaces/${victimWorkspace}`,
    "Own API",
  );
  for (const name of ["paid", "enterprise", "topup", "embedded", "exempt"]) {
    await connection(orgs[name]!, tunnel(), "Bridge Pool");
    await schedule(orgs[name]!, { type: "interval", everySeconds: 300 });
  }
  await shared.admin`insert into organization_plans (account_id, plan_key, status)
    values (${orgs.paid!.accountId}, 'pro', 'active')
    on conflict (account_id) do update set plan_key = excluded.plan_key, status = excluded.status`;
  await shared.admin`insert into organization_plans (account_id, plan_key, status)
    values (${orgs.enterprise!.accountId}, 'enterprise', 'active')
    on conflict (account_id) do update set plan_key = excluded.plan_key, status = excluded.status`;
  await shared.admin`insert into credit_ledger_entries (account_id, type, amount_micros, idempotency_key)
    values (${orgs.topup!.accountId}::uuid, 'credit_topup', 5000000, ${crypto.randomUUID()})`;
  await shared.admin`update managed_accounts set external_source = 'host:test', external_id = ${crypto.randomUUID()}
    where id = ${orgs.embedded!.accountId}`;

  const result = await configure({
    farmSignalsMode: "observe",
    farmSignalsExemptEmailPatterns: [`%@exempt-${run}.test`],
  });
  expect(result.current).toMatchObject({
    farmSignalsMode: "observe",
    farmSignalsHoldMinSignals: 2,
    farmSignalsExemptEmailPatterns: [`%@exempt-${run}.test`],
  });
  // The off-by-default test's farm is a candidate too.
  expect(result.farmSignalsSweep).toEqual({
    candidates: 9,
    evaluated: 9,
    matched: 4,
    held: 0,
    excluded: 4,
    clear: 1,
    failed: 0,
    truncated: false,
  });

  expect(await observation(orgs.keepalive!)).toMatchObject({
    ruleId: "farm-signals-v1",
    active: true,
    signals: ["frequent_schedule"],
    signalCount: 1,
    frequentSchedules: 1,
    schedules: [{ task: keepaliveTask.slice(0, 8), everySeconds: 600 }],
    connections: [],
    mode: "observe",
  });
  expect(await observation(orgs.tunnel!)).toMatchObject({
    signals: ["pool_proxy_bridge_name", "tunnel_endpoint"],
    connections: [
      {
        connection: tunnelConnection.slice(0, 8),
        providerKind: "openai_compatible",
        host: "*.trycloudflare.com",
        label: "Opengeni SDK Pool",
        matched: ["pool_proxy_bridge_name", "tunnel_endpoint"],
        keyOwnerAccount: null,
      },
    ],
  });
  const foreign = await observation(orgs.foreign!);
  expect(foreign).toMatchObject({
    signals: ["foreign_opengeni_workspace"],
    connections: [
      {
        connection: foreignConnection.slice(0, 8),
        host: "*.opengeni.example",
        matched: ["foreign_opengeni_workspace"],
        keyOwnerAccount: orgs.victim!.accountId.slice(0, 8),
      },
    ],
  });
  // Masked: no full ids, workspace paths or mail addresses.
  const recorded = JSON.stringify([foreign, await observation(orgs.tunnel!)]);
  expect(recorded).not.toContain(orgs.victim!.accountId);
  expect(recorded).not.toContain(victimWorkspace);
  expect(recorded).not.toContain("quiet-lake");
  expect(recorded).not.toContain("@");
  for (const name of ["victim", "paid", "enterprise", "topup", "embedded", "exempt"])
    expect(await observation(orgs[name]!)).toBeNull();
  // Observe never decides.
  for (const org of Object.values(orgs)) expect(await decision(org)).toBeNull();
  expect(await observation(orgs.offFarm!)).toMatchObject({
    signals: ["frequent_schedule", "pool_proxy_bridge_name", "tunnel_endpoint"],
  });
}, 180_000);

test("admission evaluates at most every 6 hours, and at once after a change", async () => {
  if (!shared) return;
  const late = await owner(`late-${unique()}.test`);
  const lateConnection = await connection(late, tunnel(), null);
  await getSpendableCreditBalance(client!.db, late.accountId);
  expect(await observation(late)).toMatchObject({ active: true, signals: ["tunnel_endpoint"] });
  expect(await stamp(late)).not.toBeNull();

  // Revoking the connection clears the stamp; the next admission clears the match.
  await shared.admin`update organization_model_provider_connections set status = 'revoked'
    where id = ${lateConnection}`;
  expect(await stamp(late)).toBeNull();
  await getSpendableCreditBalance(client!.db, late.accountId);
  expect(await observation(late)).toMatchObject({
    active: false,
    clearedBecause: "no_signals",
    signals: ["tunnel_endpoint"],
  });

  // A change the trigger does not see waits for the 6-hour re-evaluation.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update organization_model_provider_connections set status = 'active'
      where id = ${lateConnection}`;
  });
  await evaluate(late);
  expect(await observation(late)).toMatchObject({ active: false });
  await shared.admin`update opengeni_private.farm_signal_evaluations
    set evaluated_at = evaluated_at - interval '7 hours' where account_id = ${late.accountId}`;
  await evaluate(late);
  expect(await observation(late)).toMatchObject({ active: true, signals: ["tunnel_endpoint"] });

  // A new keepalive schedule is evaluated at the next admission.
  const task = await schedule(late, { type: "interval", everySeconds: 600 });
  expect(await stamp(late)).toBeNull();
  await evaluate(late);
  expect(await observation(late)).toMatchObject({
    signals: ["frequent_schedule", "tunnel_endpoint"],
    schedules: [{ task: task.slice(0, 8), everySeconds: 600 }],
  });

  // The runtime clears only its own organization's stamp (account-scoped RLS).
  const other = orgs.keepalive!;
  expect(await stamp(other)).not.toBeNull();
  const deleted = await client!.db.transaction(async (tx) => {
    await rawRows(
      tx as never,
      sql`select set_config('opengeni.account_id', ${late.accountId}, true)`,
    );
    const own = await rawRows(
      tx as never,
      sql`delete from opengeni_private.farm_signal_evaluations where account_id = ${late.accountId}::uuid returning 1`,
    );
    const foreign = await rawRows(
      tx as never,
      sql`delete from opengeni_private.farm_signal_evaluations where account_id = ${other.accountId}::uuid returning 1`,
    );
    return { own: own.length, foreign: foreign.length };
  });
  expect(deleted).toEqual({ own: 1, foreign: 0 });
  expect(await stamp(other)).not.toBeNull();
  orgs.late = late;
}, 180_000);

test("enforce holds through the decision setter and keeps denials, manual decisions and releases", async () => {
  if (!shared) return;
  await decide(orgs.keepalive!, "denied");
  await decide(orgs.foreign!, "eligible");
  // Two signal kinds needed: only the tunnel pool and the two farms with a
  // keepalive and a tunnel qualify.
  const strict = await configure({ farmSignalsMode: "enforce", farmSignalsHoldMinSignals: 2 });
  expect(strict.farmSignalsSweep).toMatchObject({ held: 3, failed: 0 });
  expect(await decision(orgs.offFarm!)).toMatchObject({ decision: "held" });
  expect(await decision(orgs.tunnel!)).toMatchObject({
    decision: "held",
    actor: "service:promotion-detector",
  });
  expect(await lastHistory(orgs.tunnel!)).toMatchObject({
    policy_version: FARM_SIGNALS_POLICY_VERSION,
    rule_id: FARM_SIGNALS_POLICY_VERSION,
    actor: "service:promotion-detector",
    decision: "held",
  });
  expect(await decision(orgs.late!)).toMatchObject({ decision: "held" });
  expect(await decision(orgs.keepalive!)).toMatchObject({
    decision: "denied",
    actor: "operator:test",
  });
  expect(await decision(orgs.foreign!)).toMatchObject({
    decision: "eligible",
    actor: "operator:test",
  });

  // One signal is enough: a new single-signal farm is held at its admission.
  await configure({ farmSignalsHoldMinSignals: 1 });
  const single = await owner(`single-${unique()}.test`);
  await schedule(single, { type: "interval", everySeconds: 300 });
  await getSpendableCreditBalance(client!.db, single.accountId);
  expect(await decision(single)).toMatchObject({ decision: "held" });
  // Denials and operator decisions stay; excluded organizations are untouched.
  expect(await decision(orgs.keepalive!)).toMatchObject({ decision: "denied" });
  expect(await decision(orgs.foreign!)).toMatchObject({
    decision: "eligible",
    actor: "operator:test",
  });
  for (const name of ["victim", "paid", "enterprise", "topup", "embedded", "exempt"])
    expect(await decision(orgs[name]!)).toBeNull();

  // The network review lists the holds with their evidence.
  const holds = await listSignupNetworkHolds(ownerClient!.db);
  const tunnelHold = holds.accounts.find((hold) => hold.accountId === orgs.tunnel!.accountId);
  expect(tunnelHold).toMatchObject({
    policyVersion: FARM_SIGNALS_POLICY_VERSION,
    farmSignals: { signals: ["pool_proxy_bridge_name", "tunnel_endpoint"] },
  });
  expect(tunnelHold!.reason).toContain("farm signals");

  // Rollback: an operator release is never held again.
  const released = await releaseSignupNetworkHolds(ownerClient!.db, {
    operator: "operator:test",
    reason: "farm signals rollback test",
    policyVersions: [FARM_SIGNALS_POLICY_VERSION],
  });
  expect(released.released.map((row) => row.accountId).sort()).toEqual(
    [
      orgs.offFarm!.accountId,
      orgs.tunnel!.accountId,
      orgs.late!.accountId,
      single.accountId,
    ].sort(),
  );
  const again = await configure({ farmSignalsMode: "enforce" });
  expect(again.farmSignalsSweep).toMatchObject({ held: 0, failed: 0 });
  for (const org of [orgs.offFarm!, orgs.tunnel!, orgs.late!, single])
    expect(await decision(org)).toMatchObject({ decision: "eligible", actor: "operator:test" });
}, 180_000);

test("evaluation fails open", async () => {
  if (!shared) return;
  const [original] = await shared.admin<{ definition: string }[]>`select pg_get_functiondef(
    'opengeni_private.farm_signal_connection_matches(text,text)'::regprocedure) as definition`;
  const farm = await owner(`failing-${unique()}.test`);
  await connection(farm, tunnel(), "Pool");
  await shared.admin
    .unsafe(`CREATE OR REPLACE FUNCTION opengeni_private.farm_signal_connection_matches(p_endpoint text, p_label text)
    RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RAISE EXCEPTION 'broken matcher'; END $$`);
  try {
    await evaluate(farm);
    await getSpendableCreditBalance(client!.db, farm.accountId);
    // A failed admission evaluation still keeps the 6-hour cadence.
    expect(await stamp(farm)).not.toBeNull();
    const result = await configure({ farmSignalsMode: "observe" });
    expect(result.current.farmSignalsMode).toBe("observe");
    expect(result.farmSignalsSweep).toBeDefined();
    expect(await decision(farm)).toBeNull();
  } finally {
    await shared.admin.unsafe(original!.definition);
  }
}, 180_000);

test("the setter validates farm signals settings", async () => {
  if (!shared) return;
  for (const changes of [
    { farmSignalsMode: "hold" },
    { farmSignalsMode: 1 },
    { farmSignalsHoldMinSignals: 0 },
    { farmSignalsHoldMinSignals: 5 },
    { farmSignalsHoldMinSignals: 1.5 },
    { farmSignalsExemptEmailPatterns: "%@example.com" },
    { farmSignalsExemptEmailPatterns: ["%"] },
    { farmSignalsExemptEmailPatterns: ["%@%"] },
    { farmSignalsExemptEmailPatterns: ["%@Example.com"] },
    { farmSignalsExemptEmailPatterns: Array.from({ length: 51 }, (_, i) => `%@d${i}.example`) },
  ])
    expect(await sqlState(() => configure(changes as SignupNetworkVelocityChanges))).toBe("22023");
  const off = await configure({ farmSignalsMode: "off", farmSignalsExemptEmailPatterns: [] });
  expect(off.farmSignalsSweep).toBeUndefined();
  expect(off.current).toMatchObject({ farmSignalsMode: "off", farmSignalsExemptEmailPatterns: [] });
}, 180_000);

test("the runtime posture accepts the farm signals objects", async () => {
  if (!shared || !client) return;
  const options = {
    expectedRole: "opengeni_app",
    targetSchema: shared.schema,
    rlsStrategy: "force" as const,
  };
  const posture = await inspectRuntimeDatabasePosture(client.db, options);
  expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
}, 180_000);
