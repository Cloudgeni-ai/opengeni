/**
 * Migrations 2111 and 2225: when a pool of subscription accounts is on course to use up
 * its weekly allowance, the people who can add an account are told once, in
 * their inbox and on their phone, with the forecast the Models page shows.
 * The notice follows the forecast, says when the pool has run out, and closes
 * by itself. Pools that share accounts are one shortage, told once per person.
 *
 * Runs under the documented migration posture: a NOSUPERUSER, NOBYPASSRLS
 * owner migrates the database, so FORCE row security binds the owner-run
 * routines, and the application role runs the check as the worker does.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  listInboxEntries,
  listInboxItems,
  maintainActivityHours,
  readSubscriptionUsagePool,
  subscriptionPoolNoticesAvailable,
  sweepSubscriptionPoolNotices,
  updateInboxItemAttention,
  withSessionRlsActorContext,
  type DbClient,
} from "../src";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { encryptEnvironmentValue } from "../src/environment-crypto";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { connectSubscriptionCoreConnection } from "../src/subscription-core/connections";
import { subscriptionCoreProvider } from "../src/subscription-core-providers";

setDefaultTimeout(180_000);

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: OwnerMigratedTestDatabase;
let client: DbClient;
const key = Buffer.alloc(32, 61);

beforeAll(async () => {
  if (!realDb) return;
  const acquired = await acquireOwnerMigratedTestDatabase("subscription-pool-notices");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  await migrate(shared.ownerUrl);
  await provisionRoles(shared.adminUrl, { appPassword: shared.appPassword });
  const url = new URL(shared.ownerUrl);
  url.username = "opengeni_app";
  url.password = shared.appPassword;
  client = createDb(url.toString(), { max: 4 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type Person = { userId: string; subjectId: string; authSessionId: string };

/** A signed-in person with a phone that takes needs-you pushes. */
async function person(label: string): Promise<Person> {
  const userId = crypto.randomUUID();
  await shared.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${`Pool ${label}`}, ${`pool-${userId}@example.test`}, true)`;
  await shared.admin`
    insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(client.db, userId);
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(client.db, {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await shared.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, user_agent,
      identity_id, identity_revision, auth_revision, login_binding_id, login_binding_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '7 days',
      'OpenGeni app (iOS)', ${projection.activeIdentity.id},
      ${projection.activeIdentity.identityRevision}, ${projection.activeIdentity.authRevision},
      ${binding.id}, ${binding.revision}
    )`;
  const subjectId = `user:${userId}`;
  await shared.admin`
    insert into opengeni_private.native_push_devices
      (auth_session_id, subject_id, platform, app_id, environment, token, rules)
    values (${authSessionId}, ${subjectId}, 'ios', 'ai.opengeni.app', 'development',
      ${crypto.randomUUID().replace(/-/g, "")}, array['needs_input'])`;
  return { userId, subjectId, authSessionId };
}

type Org = { accountId: string; owner: Person; sharedWorkspaceId: string };

async function workspace(org: Pick<Org, "accountId">, name: string, reader?: Person) {
  const [made] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${org.accountId}::uuid, ${name})
    returning id::text as id`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${made!.id}::uuid, ${org.accountId}::uuid)`;
  if (reader) {
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role)
      values (${org.accountId}::uuid, ${made!.id}::uuid, ${reader.subjectId}, 'member')`;
  }
  return made!.id;
}

async function organization(): Promise<Org> {
  const owner = await person("owner");
  const access = await ensureManagedAccessForUser(client.db, {
    userId: owner.userId,
    email: `pool-${owner.userId}@example.test`,
    name: "Pool owner",
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  const sharedWorkspaceId = await workspace({ accountId }, "Team", owner);
  await shared.admin`
    update workspace_memberships set role = 'owner'
    where workspace_id = ${sharedWorkspaceId}::uuid`;
  return { accountId, owner, sharedWorkspaceId };
}

/** Another active member of the organization, with their own Personal workspace. */
async function member(org: Org, role: "admin" | "member"): Promise<Person> {
  const joined = await person(role);
  const [personal] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${org.accountId}::uuid, 'Personal')
    returning id::text as id`;
  await shared.admin`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${org.accountId}::uuid, ${joined.subjectId}, ${role}, 'active', ${personal!.id}::uuid)`;
  return joined;
}

async function personalWorkspace(org: Org, subjectId: string): Promise<string> {
  const [row] = await shared.admin<{ id: string }[]>`
    select personal_workspace_id::text as id from organization_memberships
    where account_id = ${org.accountId}::uuid and subject_id = ${subjectId}`;
  return row!.id;
}

const connectClaude = (org: Org, workspaceId: string | null, email: string) =>
  connect(org, workspaceId, email, "claude");

function connect(
  org: Org,
  workspaceId: string | null,
  email: string,
  provider: "claude" | "codex",
) {
  return withSessionRlsActorContext({ subjectId: org.owner.subjectId }, async () => {
    const connected = await connectSubscriptionCoreConnection(
      client.db,
      subscriptionCoreProvider(provider),
      {
        accountId: org.accountId,
        workspaceId,
        subjectId: org.owner.subjectId,
        connectedBySubjectId: org.owner.subjectId,
        credentialEncrypted: encryptEnvironmentValue(
          key,
          JSON.stringify({ access_token: `a-${crypto.randomUUID()}`, refresh_token: "r" }),
        ),
        providerAccountId: `upstream-${provider}-${email}`,
        providerSubjectId: `upstream-${provider}-${email}`,
        planType: "max",
        expiresAt: new Date(Date.now() + 3_600_000),
        lastRefreshAt: new Date(),
        accountEmail: email,
        label: null,
        providerState: {},
      },
    );
    if (connected.kind !== "connected") throw new Error(`connect failed: ${connected.kind}`);
    return connected.id;
  });
}

const HOUR = 3_600_000;
const ROUTINES = [
  "opengeni_private.claim_subscription_pool_notice_sweep_v1(integer)",
  "opengeni_private.sync_subscription_pool_notice_v1(uuid,text,text,uuid,uuid[],text,timestamptz,timestamptz,text,text,text,jsonb)",
] as const;

/** Weekly readings: `points` in each of the last hours after four calm days. */
async function weekly(org: Org, id: string, used: number, points: number[], resetsAt: Date) {
  const now = Date.now() - 1_000;
  const total = points.reduce((sum, value) => sum + value, 0);
  const calm = 96 - points.length;
  const readings = Array.from({ length: calm + 1 }, (_, hour) => ({
    at: now - (96 - hour) * HOUR,
    used: ((used - total) * hour) / calm,
  }));
  for (const [index, value] of points.entries()) {
    readings.push({
      at: now - (points.length - 1 - index) * HOUR,
      used: readings.at(-1)!.used + value,
    });
  }
  await shared.admin`
    delete from opengeni_private.subscription_usage_readings where connection_id = ${id}::uuid`;
  for (const reading of readings) await observe(org, id, reading.used, resetsAt, reading.at);
}

/** Let the account work in exactly these workspaces, as an administrator's choice leaves it. */
async function assign(org: Org, id: string, workspaceIds: readonly string[]) {
  await shared.admin.begin(async (tx) => {
    // The guard on scope changes asks who is signed in; that isn't what is tested here.
    await tx`set local session_replication_role = 'replica'`;
    await tx`
      update subscription_connections
      set scope_kind = 'workspaces', allow_personal_workspaces = false where id = ${id}::uuid`;
    await tx`delete from subscription_connection_workspaces where connection_id = ${id}::uuid`;
    await tx`
      insert into subscription_connection_workspaces (account_id, connection_id, workspace_id)
      select ${org.accountId}::uuid, ${id}::uuid, unnest(${[...workspaceIds]}::uuid[])`;
  });
}

async function observe(org: Org, id: string, used: number, resetsAt: Date, at = Date.now()) {
  await shared.admin`
    insert into opengeni_private.subscription_usage_readings
      (account_id, connection_id, window_id, observed_at, used_percent, resets_at)
    select account_id, id, case provider when 'claude' then 'seven_day' else 'secondary' end,
      ${new Date(at)}, ${used}, ${resetsAt}
    from subscription_connections where id = ${id}::uuid and account_id = ${org.accountId}::uuid`;
}

/** The workspace used its Claude accounts within the hour. */
async function markUsed(org: Org, workspaceId: string, provider: "claude" | "codex" = "claude") {
  await shared.admin`
    insert into opengeni_private.activity_scopes (workspace_id, account_id)
    values (${workspaceId}::uuid, ${org.accountId}::uuid) on conflict do nothing`;
  await shared.admin`
    insert into opengeni_private.activity_model_hours (
      workspace_id, account_id, hour, session_id, provider, model, billing_path,
      token_known_calls, cache_known_calls, priced_cost_micros,
      estimated_provider_cost_known_calls, equivalent_credit_cost_known_calls, calls,
      covered_calls, recorded_at, last_at, last_id, daily
    ) values (
      ${workspaceId}::uuid, ${org.accountId}::uuid, date_trunc('hour', now()),
      gen_random_uuid(), ${`${provider}-subscription`}, 'model', 'subscription',
      1, 1, 0, 0, 0, 1, 1, now(), now(), gen_random_uuid(), false)`;
}

/** The next check starts a new round, whenever the last one was. */
async function due(batchSize: number) {
  await shared.admin`
    update opengeni_private.subscription_pool_notice_sweep
    set claimed_at = '-infinity', after_account_id = null, batch_size = ${batchSize}`;
}

/** One check, as the worker runs it. It takes one organization first, then two, four, ... */
async function sweep() {
  await due(1);
  return await sweepSubscriptionPoolNotices(client.db, {
    periodSeconds: 600,
    providers: ["codex", "claude"],
    onError: (error) => {
      throw error;
    },
  });
}

async function notices(org: Org, subjectId: string) {
  return (await listInboxEntries(client.db, { accountId: org.accountId, subjectId })).filter(
    (row) => row.sessionId === null,
  );
}

async function items(org: Org) {
  const rows = await shared.admin<
    { recipient: string; status: string; title: string; content_version: number }[]
  >`select recipient_subject_id as recipient, status, title, content_version
    from opengeni_private.inbox_items
    where account_id = ${org.accountId}::uuid and source_key like 'subscription-pool:%'
    order by created_at, recipient_subject_id`;
  return [...rows];
}

async function pushes(authSessionId: string) {
  return await shared.admin<{ rule: string; payload: Record<string, unknown> }[]>`
    select rule, payload from opengeni_private.native_push_deliveries
    where auth_session_id = ${authSessionId} order by created_at`;
}

const sameTime = (at: string | null | undefined) => new Date(at!).toISOString().slice(11, 14);

describe.skipIf(!realDb)("a subscription pool that is running out", () => {
  test("the runtime may check, needs both routines, and row security binds every role", async () => {
    const roles = await shared.admin<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      select rolsuper, rolbypassrls from pg_roles
      where rolname in (${shared.ownerRole}, 'opengeni_app')`;
    expect([...roles]).toEqual([
      { rolsuper: false, rolbypassrls: false },
      { rolsuper: false, rolbypassrls: false },
    ]);
    expect(await subscriptionPoolNoticesAvailable(client.db)).toBe(true);
    // An earlier release's provisioning may withhold them again.
    for (const routine of ROUTINES) {
      await shared.admin.unsafe(`revoke execute on function ${routine} from opengeni_app`);
      expect(await subscriptionPoolNoticesAvailable(client.db)).toBe(false);
      await shared.admin.unsafe(`grant execute on function ${routine} to opengeni_app`);
    }
    expect(await subscriptionPoolNoticesAvailable(client.db)).toBe(true);
  });

  test("a ChatGPT pool is found from the calls it served, and its first check tells only how it is now", async () => {
    const org = await organization();
    const id = await connect(org, null, `calls-${crypto.randomUUID()}@example.test`, "codex");
    const chat = await createSession(client.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      initialMessage: "Work",
      resources: [],
      metadata: {},
      tools: [],
      model: "model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: org.owner.subjectId },
    });
    await shared.admin`
      insert into model_call_facts (
        account_id, workspace_id, session_id, turn_id, source_key, provider, provider_api, model,
        billing_path, input_tokens, output_tokens, cached_tokens, total_tokens,
        priced_cost_micros, estimated_provider_cost_micros, pricing_source, occurred_at
      ) values (
        ${org.accountId}, ${org.sharedWorkspaceId}, ${chat.id}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
        'codex-subscription', 'responses', 'model', 'external', 90, 10, 0, 100,
        0, 0, 'configured_list_price', ${new Date(Date.now() - 2 * HOUR)}
      )`;
    await maintainActivityHours(client.db, 30_000);

    // It ran out in the week before: that is over, and nobody hears of it.
    await weekly(org, id, 100, [9, 9, 9], new Date(Date.now() - HOUR));
    expect(await sweep()).toMatchObject({ opened: 0 });
    // It is empty now: one notice, once.
    await weekly(org, id, 100, [9, 9, 9], new Date(Date.now() + 70 * HOUR));
    expect(await sweep()).toMatchObject({ opened: 1 });
    expect(await sweep()).toMatchObject({ opened: 0 });
    expect(await items(org)).toMatchObject([
      { recipient: org.owner.subjectId, status: "open", title: "ChatGPT has run out" },
    ]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
  });

  test("is told once, follows the forecast, says when it is dry, and closes at the refill", async () => {
    const org = await organization();
    const ids = [
      await connectClaude(org, null, `one-${crypto.randomUUID()}@example.test`),
      await connectClaude(org, null, `two-${crypto.randomUUID()}@example.test`),
    ];
    const refill = new Date(Date.now() + 70 * HOUR);
    for (const id of ids) await weekly(org, id, 70, [7, 7, 7, 7, 7], refill);

    // Nobody used it lately: nobody is told.
    await sweep();
    expect(await items(org)).toEqual([]);

    // Two workspaces with the same accounts are one pool.
    await markUsed(org, org.sharedWorkspaceId);
    await markUsed(org, await workspace(org, "Second"));
    expect(await sweep()).toMatchObject({ opened: 1 });

    const page = await readSubscriptionUsagePool(client.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      subjectId: org.owner.subjectId,
      provider: "claude",
    });
    const forecast = page.windows.find((window) => window.id === "weekly")!.forecast;
    expect(forecast.kind).toBe("runs_out");
    const [notice, ...others] = await notices(org, org.owner.subjectId);
    expect(others).toEqual([]);
    expect(notice).toMatchObject({
      kind: "notification",
      title: "Claude is on course to run out",
      link: { label: "Open Models" },
      status: "open",
      unread: true,
    });
    expect(notice!.subtitle).toStartWith("2 accounts: ");
    expect(notice!.body).toContain("add an account, move work to another model, or run less");
    const [stored] = await shared.admin<{ runs_out_at: Date; returns_at: Date }[]>`
      select runs_out_at, returns_at from opengeni_private.subscription_pool_notices
      where account_id = ${org.accountId}::uuid`;
    expect(Math.abs(stored!.runs_out_at.getTime() - Date.parse(forecast.runsOutAt!))).toBeLessThan(
      5 * 60_000,
    );
    expect(stored!.returns_at.toISOString()).toBe(forecast.nextResetAt!);
    expect(notice!.facts.map((fact) => fact.label)).toEqual([
      "Runs out about",
      "Capacity returns",
      "Workspaces",
    ]);
    // The owner isn't in Second, so its name stays out.
    expect(notice!.facts[2]!.value).toBe("Team and 1 more");
    expect(notice!.facts[1]!.value).toContain(sameTime(forecast.nextResetAt));
    const personal = await personalWorkspace(org, org.owner.subjectId);
    expect(notice!.link!.url).toStartWith(`/workspaces/${personal}/organization?section=models`);
    // An agent's notification tools never meet it.
    expect(
      await listInboxItems(client.db, { accountId: org.accountId, subjectId: org.owner.subjectId }),
    ).toEqual([]);
    expect(await pushes(org.owner.authSessionId)).toMatchObject([
      {
        rule: "needs_input",
        payload: {
          eventType: "subscription.pool.running_out",
          title: "Claude is on course to run out",
          link: notice!.link!.url,
        },
      },
    ]);

    // Nothing moved: nothing is written.
    expect(await sweep()).toMatchObject({ opened: 0 });
    expect((await items(org)).map((row) => row.content_version)).toEqual([1]);

    // Much faster: the same notice says an earlier time, quietly.
    for (const id of ids) await weekly(org, id, 90, [15, 15, 15, 15, 15], refill);
    await sweep();
    const [moved, ...more] = await notices(org, org.owner.subjectId);
    expect(more).toEqual([]);
    expect(moved!.id).toBe(notice!.id);
    expect(moved!.facts[0]!.value).not.toBe(notice!.facts[0]!.value);
    expect((await items(org)).map((row) => row.content_version)).toEqual([1]);

    // Dry: the same notice, unread again, with no second push.
    for (const id of ids) await observe(org, id, 100, refill);
    await sweep();
    const [dry] = await notices(org, org.owner.subjectId);
    expect(dry).toMatchObject({ id: notice!.id, title: "Claude has run out", unread: true });
    expect(dry!.body).toContain("Capacity next returns");
    expect((await items(org)).map((row) => row.content_version)).toEqual([2]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
    // Still dry, as told: the forecast isn't even read.
    expect(await sweep()).toMatchObject({ forecasts: 0, opened: 0 });

    // It stood still for most of a day, then one account's week starts again: closed.
    for (const id of ids) {
      await shared.admin`
        update opengeni_private.subscription_usage_readings
        set observed_at = observed_at - interval '20 hours' where connection_id = ${id}::uuid`;
    }
    await observe(org, ids[0]!, 0, new Date(Date.now() + 160 * HOUR));
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toEqual([]);
    expect((await items(org)).map((row) => row.status)).toEqual(["resolved"]);
  });

  test("a burst that starts again before the refill reopens the same notice; after it, a new one", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `again-${crypto.randomUUID()}@example.test`);
    const refill = new Date(Date.now() + 70 * HOUR);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], refill);
    await sweep();
    await weekly(org, id, 70, [0], refill);
    await sweep();
    expect((await items(org)).map((row) => row.status)).toEqual(["resolved"]);
    await weekly(org, id, 75, [7, 7, 7, 7, 7], refill);
    await sweep();
    expect((await items(org)).map((row) => row.status)).toEqual(["open"]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);

    await weekly(org, id, 10, [0], new Date(refill.getTime() + 160 * HOUR));
    await sweep();
    await shared.admin`
      update opengeni_private.subscription_pool_notices set period_ends_at = now()
      where account_id = ${org.accountId}::uuid`;
    await weekly(org, id, 80, [9, 9, 9, 9, 9], new Date(Date.now() + 90 * HOUR));
    await sweep();
    expect((await items(org)).map((row) => row.status)).toEqual(["resolved", "open"]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
  });

  test("a pool still running out after the refill it was told about gets a new notice", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `next-${crypto.randomUUID()}@example.test`);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], new Date(Date.now() + 70 * HOUR));
    await sweep();
    await shared.admin`
      update opengeni_private.subscription_pool_notices
      set returns_at = now() - interval '1 minute', period_ends_at = now() - interval '1 minute'
      where account_id = ${org.accountId}::uuid`;
    expect(await sweep()).toMatchObject({ opened: 1 });
    expect((await items(org)).map((row) => row.status)).toEqual(["resolved", "open"]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
  });

  test("a dismissed notice stays dismissed until a workspace runs out", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `dismiss-${crypto.randomUUID()}@example.test`);
    const refill = new Date(Date.now() + 70 * HOUR);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], refill);
    await sweep();
    const [notice] = await notices(org, org.owner.subjectId);
    expect(
      await updateInboxItemAttention(client.db, {
        itemId: notice!.id,
        accountId: org.accountId,
        subjectId: org.owner.subjectId,
        dismissed: true,
      }),
    ).toBe(true);
    // An earlier time is no reason to bring it back.
    await weekly(org, id, 90, [15, 15, 15, 15, 15], refill);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toEqual([]);
    await observe(org, id, 100, refill);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toMatchObject([
      { id: notice!.id, title: "Claude has run out", unread: true },
    ]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
  });

  test("each workspace that runs out later brings the notice back once, without a push", async () => {
    const org = await organization();
    const refill = new Date(Date.now() + 100 * HOUR);
    const accounts: Record<string, string> = {};
    for (const label of ["common", "sales", "hidden"]) {
      accounts[label] = await connectClaude(
        org,
        null,
        `${label}-${crypto.randomUUID()}@example.test`,
      );
    }
    const design = await workspace(org, "Design", org.owner);
    const sales = await workspace(org, "Sales", org.owner);
    const hidden = await workspace(org, "Hidden");
    await assign(org, accounts.common!, [design, sales, hidden]);
    await assign(org, accounts.sales!, [sales]);
    await assign(org, accounts.hidden!, [hidden]);
    for (const id of [design, sales, hidden]) await markUsed(org, id);
    await weekly(org, accounts.common!, 100, [7, 7, 7, 7], refill);
    await weekly(org, accounts.sales!, 20, [0], refill);
    await weekly(org, accounts.hidden!, 20, [0], refill);
    const entry = async () => {
      const [item] = await shared.admin<
        { id: string; status: string; version: number; snoozed: boolean }[]
      >`
        select id, status, content_version as version, snoozed_until is not null as snoozed
        from opengeni_private.inbox_items
        where account_id = ${org.accountId}::uuid and source_key like 'subscription-pool:%'`;
      return item!;
    };
    const dismiss = async () => {
      const { id } = await entry();
      const attention = { itemId: id, accountId: org.accountId, subjectId: org.owner.subjectId };
      expect(await updateInboxItemAttention(client.db, { ...attention, seen: true })).toBe(true);
      expect(await updateInboxItemAttention(client.db, { ...attention, dismissed: true })).toBe(
        true,
      );
      await shared.admin`
        update opengeni_private.inbox_items set snoozed_until = now() + interval '1 day'
        where id = ${id}::uuid`;
    };
    await sweep();
    expect((await notices(org, org.owner.subjectId))[0]!.facts.at(-1)!.value).toBe("Design");
    await dismiss();

    // A workspace the reader isn't in: the notice stays away.
    await observe(org, accounts.hidden!, 100, refill);
    await sweep();
    expect(await entry()).toMatchObject({ status: "dismissed", version: 1 });

    // One they are in: visible and unread again.
    await observe(org, accounts.sales!, 100, refill);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toMatchObject([
      { title: "Claude has run out in 3 workspaces", unread: true },
    ]);
    expect(await entry()).toMatchObject({ status: "open", version: 2, snoozed: false });

    // Up and down around empty: told already.
    await dismiss();
    await weekly(org, accounts.sales!, 20, [0], refill);
    await sweep();
    await observe(org, accounts.sales!, 100, refill);
    await sweep();
    expect(await entry()).toMatchObject({ status: "dismissed", version: 2 });
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
  });

  test("shortages that become one remember which workspaces were told", async () => {
    const org = await organization();
    const refill = new Date(Date.now() + 100 * HOUR);
    const one = await workspace(org, "One", org.owner);
    const two = await workspace(org, "Two", org.owner);
    const three = await workspace(org, "Three");
    const accounts: string[] = [];
    for (const used of [one, two]) {
      const id = await connectClaude(org, null, `join-${crypto.randomUUID()}@example.test`);
      accounts.push(id);
      await assign(org, id, [used]);
      await markUsed(org, used);
      await weekly(org, id, 100, [7, 7, 7, 7], refill);
    }
    expect(await sweep()).toMatchObject({ opened: 2 });
    const dismiss = async () => {
      for (const { id } of await notices(org, org.owner.subjectId)) {
        const attention = { itemId: id, accountId: org.accountId, subjectId: org.owner.subjectId };
        expect(await updateInboxItemAttention(client.db, { ...attention, dismissed: true })).toBe(
          true,
        );
      }
    };
    await dismiss();

    // The later one also told Refilled, which has capacity again. A shortage that isn't
    // part of this one told Four.
    const refilled = await workspace(org, "Refilled", org.owner);
    const four = await workspace(org, "Four", org.owner);
    await shared.admin`
      update opengeni_private.subscription_pool_notices set emptied = emptied || ${refilled}::uuid
      where account_id = ${org.accountId}::uuid and period_started_at = (
        select max(period_started_at) from opengeni_private.subscription_pool_notices
        where account_id = ${org.accountId}::uuid)`;
    await shared.admin`
      insert into opengeni_private.subscription_pool_notices (account_id, provider, pool_key,
        workspace_id, state, runs_out_at, period_started_at, period_ends_at, emptied)
      select account_id, provider, 'another', workspace_id, 'clear', runs_out_at, period_started_at,
        period_ends_at, array[${four}::uuid]
      from opengeni_private.subscription_pool_notices
      where account_id = ${org.accountId}::uuid limit 1`;

    // A workspace the reader isn't in has both accounts: one shortage now, and no news.
    await assign(org, accounts[0]!, [one, three]);
    await assign(org, accounts[1]!, [two, three]);
    await markUsed(org, three);
    const open = async () => {
      const rows = await shared.admin<{ emptied: string[] }[]>`
        select emptied from opengeni_private.subscription_pool_notices
        where account_id = ${org.accountId}::uuid and state <> 'clear'`;
      return rows.map(({ emptied }) => emptied.sort());
    };
    await sweep();
    expect(await open()).toEqual([[one, two, three, refilled].sort()]);
    await sweep();
    expect((await items(org)).map((row) => [row.status, row.content_version])).toEqual([
      ["dismissed", 1],
      ["dismissed", 1],
    ]);
    expect(await notices(org, org.owner.subjectId)).toEqual([]);

    // One the reader is in is news, still without a push.
    await assign(org, accounts[0]!, [one, three, four]);
    await markUsed(org, four);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toMatchObject([
      { title: "Claude has run out in 4 workspaces", unread: true },
    ]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
  });

  test("a shortage that links the accounts of a closed one remembers what that told", async () => {
    const org = await organization();
    const refill = new Date(Date.now() + 100 * HOUR);
    const one = await workspace(org, "One", org.owner);
    const two = await workspace(org, "Two", org.owner);
    const three = await workspace(org, "Three");
    const accounts: string[] = [];
    for (const used of [one, two]) {
      const id = await connectClaude(org, null, `closed-${crypto.randomUUID()}@example.test`);
      accounts.push(id);
      await assign(org, id, [used]);
      await markUsed(org, used);
      await weekly(org, id, 100, [7, 7, 7, 7], refill);
    }
    expect(await sweep()).toMatchObject({ opened: 2 });
    for (const { id } of await notices(org, org.owner.subjectId)) {
      await updateInboxItemAttention(client.db, {
        itemId: id,
        accountId: org.accountId,
        subjectId: org.owner.subjectId,
        dismissed: true,
      });
    }

    // Two has capacity again, so its shortage closes before its end.
    await weekly(org, accounts[1]!, 20, [0], refill);
    await sweep();
    const states = async () => {
      const rows = await shared.admin<{ state: string }[]>`
        select state from opengeni_private.subscription_pool_notices
        where account_id = ${org.accountId}::uuid order by state`;
      return rows.map(({ state }) => state);
    };
    expect(await states()).toEqual(["clear", "dry"]);

    // A workspace the reader isn't in links both accounts, and Two runs out again.
    await assign(org, accounts[0]!, [one, three]);
    await assign(org, accounts[1]!, [two, three]);
    await markUsed(org, three);
    await observe(org, accounts[1]!, 100, refill);
    await sweep();
    expect(await states()).toEqual(["clear", "dry"]);
    expect((await items(org)).map((row) => [row.status, row.content_version])).toEqual([
      ["dismissed", 1],
      ["dismissed", 1],
    ]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
  });

  test("a workspace that loses its last account with something left brings the notice back", async () => {
    const org = await organization();
    const refill = new Date(Date.now() + 100 * HOUR);
    const one = await workspace(org, "One", org.owner);
    const two = await workspace(org, "Two", org.owner);
    const empty = await connectClaude(org, null, `empty-${crypto.randomUUID()}@example.test`);
    const spare = await connectClaude(org, null, `spare-${crypto.randomUUID()}@example.test`);
    await assign(org, empty, [one, two]);
    await assign(org, spare, [two]);
    for (const id of [one, two]) await markUsed(org, id);
    await weekly(org, empty, 100, [7, 7, 7, 7], refill);
    await weekly(org, spare, 20, [0], refill);
    expect(await sweep()).toMatchObject({ opened: 1 });
    const [notice] = await notices(org, org.owner.subjectId);
    const attention = {
      itemId: notice!.id,
      accountId: org.accountId,
      subjectId: org.owner.subjectId,
    };
    expect(await updateInboxItemAttention(client.db, { ...attention, dismissed: true })).toBe(true);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
    await assign(org, spare, []);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toMatchObject([
      { id: notice!.id, title: "Claude has run out", unread: true },
    ]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
    expect(await updateInboxItemAttention(client.db, { ...attention, dismissed: true })).toBe(true);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toEqual([]);
  });

  test("an organization that takes too long keeps no other from being told", async () => {
    const slow = await organization();
    const org = await organization();
    for (const each of [slow, org]) {
      const id = await connectClaude(each, null, `slow-${crypto.randomUUID()}@example.test`);
      await markUsed(each, each.sharedWorkspaceId);
      await weekly(each, id, 70, [7, 7, 7, 7, 7], new Date(Date.now() + 70 * HOUR));
    }
    const tooSlow: string[] = [];
    await shared.admin.unsafe(`
      create policy test_slow on subscription_connections as restrictive for select
      using (account_id <> '${slow.accountId}' or (select true from pg_sleep(6)))`);
    try {
      await due(100);
      await sweepSubscriptionPoolNotices(client.db, {
        periodSeconds: 600,
        providers: ["claude"],
        claimTimeoutMs: 3_000,
        onError: (_, accountId) => tooSlow.push(accountId),
      });
    } finally {
      await shared.admin.unsafe("drop policy test_slow on subscription_connections");
    }
    expect(tooSlow).toEqual([slow.accountId]);
    expect(await notices(org, org.owner.subjectId)).toHaveLength(1);
    expect(await notices(slow, slow.owner.subjectId)).toEqual([]);
    expect(await sweep()).toMatchObject({ opened: 1 });
    expect(await notices(slow, slow.owner.subjectId)).toHaveLength(1);
  });

  test("a check reads each organization's own accounts, people and workspaces", async () => {
    const other = await organization();
    const org = await organization();
    const colleague = await member(org, "member");
    // An administrator there, but not here.
    const personalThere = await workspace(other, "Personal");
    await shared.admin`
      insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id)
      values (${other.accountId}::uuid, ${colleague.subjectId}, 'admin', 'active',
        ${personalThere}::uuid)`;
    await markUsed(other, other.sharedWorkspaceId);
    const own = await personalWorkspace(org, org.owner.subjectId);
    const theirs = await personalWorkspace(org, colleague.subjectId);
    const managed = await workspace(org, "Managed", colleague);
    const elsewhere = await workspace(org, "Elsewhere", colleague);
    const everyone = await connectClaude(org, null, `all-${crypto.randomUUID()}@example.test`);
    const ownAccount = await connectClaude(org, own, `private-${crypto.randomUUID()}@example.test`);
    const administers = (workspaceId: string, role: "admin" | "member") => shared.admin`
      update workspace_memberships set role = ${role}
      where workspace_id = ${workspaceId}::uuid and subject_id = ${colleague.subjectId}`;
    await assign(org, everyone, [own, theirs, managed]);
    // One of the other provider, for every workspace: in none of these pools.
    await connect(org, null, `codex-${crypto.randomUUID()}@example.test`, "codex");
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = 'replica'`;
      await tx`
        update subscription_connections set connected_by_subject_id = ${colleague.subjectId},
          managed_by_workspace_id = ${managed}::uuid
        where id = ${everyone}::uuid`;
    });
    for (const id of [own, theirs, managed]) await markUsed(org, id);

    const claimed = async () => {
      await due(100);
      const [row] = await shared.admin<
        {
          swept: {
            accountId: string;
            workspaces: { id: string }[];
            connections: { id: string }[];
            recipients: { workspaceId: string; sees: string[] }[];
          }[];
        }[]
      >`select opengeni_private.claim_subscription_pool_notice_sweep_v1(600) as swept`;
      return row!.swept
        .filter(({ accountId }) => accountId === org.accountId)
        .map(({ workspaces, connections, recipients }) => ({
          workspaces: workspaces.map(({ id }) => id).sort(),
          accounts: connections.map(({ id }) => id).sort(),
          told: recipients.map(({ workspaceId, sees }) => ({ workspaceId, sees: sees.sort() })),
        }))
        .sort((left, right) => left.accounts.length - right.accounts.length);
    };
    const mine = {
      workspaces: [own],
      accounts: [everyone, ownAccount].sort(),
      told: [{ workspaceId: own, sees: [own] }],
    };
    const common = { workspaces: [theirs, managed].sort(), accounts: [everyone] };

    // The person who connected it administers the workspace that manages it.
    await administers(managed, "admin");
    expect(await claimed()).toEqual([
      { ...common, told: [{ workspaceId: theirs, sees: [theirs, managed].sort() }] },
      mine,
    ]);
    // Administering another workspace isn't enough: this organization's owner is told.
    await administers(managed, "member");
    await administers(elsewhere, "admin");
    expect(await claimed()).toEqual([{ ...common, told: [{ workspaceId: own, sees: [] }] }, mine]);
  });

  test("a check that was cut off goes on where it stopped", async () => {
    await due(1);
    const claim = async () => {
      const [row] = await shared.admin<{ swept: { accountId: string }[] | null }[]>`
        select opengeni_private.claim_subscription_pool_notice_sweep_v1(600) as swept`;
      return row!.swept && [...new Set(row!.swept.map(({ accountId }) => accountId))];
    };
    const told: string[] = [];
    let batches = 0;
    for (let next = await claim(); next !== null; next = await claim()) {
      told.push(...next);
      batches++;
    }
    expect(batches).toBeGreaterThan(1);
    // Each organization once, in order, also when someone else asks for the next ones.
    expect(told).toEqual([...new Set(told)].sort());
    expect(told.length).toBeGreaterThan(5);
    expect(await claim()).toBeNull();
  });

  test("when the person who connected it can no longer manage it, owners and admins are told", async () => {
    const org = await organization();
    const admin = await member(org, "admin");
    const bystander = await member(org, "member");
    const id = await connectClaude(org, null, `left-${crypto.randomUUID()}@example.test`);
    await shared.admin`
      update subscription_connections set connected_by_subject_id = ${bystander.subjectId}
      where id = ${id}::uuid`;
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], new Date(Date.now() + 70 * HOUR));
    expect(await sweep()).toMatchObject({ opened: 2 });
    expect((await items(org)).map((row) => row.recipient).sort()).toEqual(
      [org.owner.subjectId, admin.subjectId].sort(),
    );
    // Someone who isn't in the workspace gets the page without it.
    const [forAdmin] = await notices(org, admin.subjectId);
    expect(forAdmin!.link!.url).toBe(
      `/workspaces/${await personalWorkspace(org, admin.subjectId)}/organization?section=models`,
    );
  });

  test("a person's own accounts are told to that person only", async () => {
    const org = await organization();
    await member(org, "admin");
    const personal = await personalWorkspace(org, org.owner.subjectId);
    const id = await connectClaude(org, personal, `own-${crypto.randomUUID()}@example.test`);
    const [row] = await shared.admin<{ ownership: string }[]>`
      select ownership from subscription_connections where id = ${id}::uuid`;
    expect(row!.ownership).toBe("personal");
    await markUsed(org, personal);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], new Date(Date.now() + 70 * HOUR));
    expect(await sweep()).toMatchObject({ opened: 1 });
    expect((await items(org)).map((item) => item.recipient)).toEqual([org.owner.subjectId]);
    expect((await notices(org, org.owner.subjectId))[0]!.link!.url).toBe(
      `/workspaces/${personal}/organization?section=models&workspace=${personal}`,
    );
  });

  test("another set of accounts is another pool, and the old notice closes", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `alone-${crypto.randomUUID()}@example.test`);
    const refill = new Date(Date.now() + 70 * HOUR);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], refill);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toHaveLength(1);
    const added = await connectClaude(org, null, `added-${crypto.randomUUID()}@example.test`);
    await weekly(org, added, 0, [0, 0], new Date(Date.now() + 160 * HOUR));
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toEqual([]);
  });

  test("pools that share accounts are one shortage: one notice and one push", async () => {
    const org = await organization();
    // What one person had at the same moment: five Claude pools that overlap and were low, one
    // that wasn't, and an empty ChatGPT account.
    const accounts = await Promise.all(
      Array.from({ length: 13 }, (_, index) =>
        connectClaude(org, null, `pool-${index}-${crypto.randomUUID()}@example.test`),
      ),
    );
    const spans: Array<[string, number, number]> = [
      ["Design", 10, 13],
      ["Everything", 0, 13],
      ["Finance", 0, 12],
      ["Hiring", 4, 13],
      ["Support", 0, 8],
    ];
    const ids: Record<string, string> = {};
    for (const [name] of spans) {
      // Support belongs to colleagues: its name must not reach the owner.
      ids[name] = await workspace(org, name, name === "Support" ? undefined : org.owner);
      await markUsed(org, ids[name]!);
    }
    const soon = new Date(Date.now() + 17 * HOUR);
    const later = new Date(Date.now() + 29 * HOUR);
    for (const [index, id] of accounts.entries()) {
      await assign(
        org,
        id,
        spans.filter(([, from, to]) => index >= from && index < to).map(([name]) => ids[name]!),
      );
      // The three accounts Design uses are nearly empty; the others have a few hours left.
      await weekly(org, id, index >= 10 ? 97 : 88, [3, 3, 3, 3, 3], index < 4 ? soon : later);
    }
    const calm = await workspace(org, "Calm", org.owner);
    await markUsed(org, calm);
    for (const label of ["calm-1", "calm-2"]) {
      const id = await connectClaude(org, null, `${label}-${crypto.randomUUID()}@example.test`);
      await assign(org, id, [calm]);
      await weekly(org, id, 34, [0.2, 0.2], later);
    }
    const chat = await workspace(org, "Chat", org.owner);
    await markUsed(org, chat, "codex");
    const codex = await connect(org, null, `codex-${crypto.randomUUID()}@example.test`, "codex");
    await assign(org, codex, [chat]);
    await weekly(org, codex, 100, [4, 0], new Date(Date.now() + 60 * HOUR));

    expect(await sweep()).toMatchObject({ opened: 2 });
    const byTitle = async () =>
      new Map((await notices(org, org.owner.subjectId)).map((notice) => [notice.title, notice]));
    const told = await byTitle();
    expect([...told.keys()].sort()).toEqual([
      "ChatGPT has run out",
      "Claude is on course to run out in 5 workspaces",
    ]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
    const claude = told.get("Claude is on course to run out in 5 workspaces")!;
    expect(claude.subtitle).toStartWith("13 accounts: pool-0");
    expect(claude.facts.map((fact) => fact.label)).toEqual([
      "First runs out about",
      "Capacity returns",
      "Workspaces",
    ]);
    expect(claude.facts[2]!.value).toBe("Design, Everything, Finance and 2 more");
    expect(JSON.stringify(claude)).not.toContain("Support");
    // The time is the first pool's, and the link opens that workspace.
    const page = await readSubscriptionUsagePool(client.db, {
      accountId: org.accountId,
      workspaceId: ids.Design!,
      subjectId: org.owner.subjectId,
      provider: "claude",
    });
    const first = page.windows.find((window) => window.id === "weekly")!.forecast.runsOutAt!;
    const [stored] = await shared.admin<{ runs_out_at: Date; period_ends_at: Date }[]>`
      select runs_out_at, period_ends_at from opengeni_private.subscription_pool_notices
      where account_id = ${org.accountId}::uuid and provider = 'claude'`;
    expect(Math.abs(stored!.runs_out_at.getTime() - Date.parse(first))).toBeLessThan(5 * 60_000);
    expect(stored!.period_ends_at.toISOString()).toBe(later.toISOString());
    expect(claude.link!.url).toEndWith(`&workspace=${ids.Design}`);
    expect(await sweep()).toMatchObject({ opened: 0 });

    // The calm pool takes in one of the accounts and joins: the same notice, no new push.
    await shared.admin`
      insert into subscription_connection_workspaces (account_id, connection_id, workspace_id)
      select ${org.accountId}::uuid, id, ${calm}::uuid
      from unnest(${accounts.slice(8)}::uuid[]) as added(id)`;
    await shared.admin`
      update subscription_connections set allocator_enabled = false
      where account_id = ${org.accountId}::uuid and account_email like 'calm-%'`;
    expect(await sweep()).toMatchObject({ opened: 0 });
    const joined = (await byTitle()).get("Claude is on course to run out in 6 workspaces")!;
    expect(joined).toMatchObject({ id: claude.id });
    expect(joined.facts[2]!.value).toBe("Calm, Design, Everything and 3 more");

    // Design's accounts are used up: said once, as news, still without a push.
    for (const id of accounts.slice(10)) await observe(org, id, 100, later);
    await sweep();
    const dry = (await byTitle()).get("Claude has run out in 1 of 6 workspaces")!;
    expect(dry).toMatchObject({ id: claude.id });
    expect(dry.facts[0]!.label).toBe("Next runs out about");
    expect(await sweep()).toMatchObject({ opened: 0 });
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
    expect((await items(org)).map((row) => row.content_version).sort()).toEqual([1, 2]);

    // One more workspace shares the empty accounts: news once, without a push, and the
    // shortage still ends when it was going to.
    await shared.admin`
      update opengeni_private.subscription_pool_notices set period_ends_at = ${soon}
      where account_id = ${org.accountId}::uuid and provider = 'claude'`;
    const late = await workspace(org, "Late", org.owner);
    for (const id of accounts.slice(10)) {
      await assign(org, id, [ids.Design!, ids.Everything!, ids.Hiring!, calm, late]);
    }
    await markUsed(org, late);
    await sweep();
    expect([...(await byTitle()).keys()]).toContain("Claude has run out in 2 of 7 workspaces");
    await sweep();
    expect((await items(org)).map((row) => row.content_version).sort()).toEqual([1, 3]);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(2);
    const [ends] = await shared.admin<{ at: Date }[]>`
      select period_ends_at as at from opengeni_private.subscription_pool_notices
      where account_id = ${org.accountId}::uuid and provider = 'claude'`;
    expect(ends!.at.toISOString()).toBe(soon.toISOString());

    // The week starts again for all of them: closed.
    for (const id of accounts) await weekly(org, id, 1, [0], new Date(Date.now() + 160 * HOUR));
    await sweep();
    expect([...(await byTitle()).keys()]).toEqual(["ChatGPT has run out"]);
  });

  test("an open notice outlives a new account, a quiet day and a failed read", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `first-${crypto.randomUUID()}@example.test`);
    const refill = new Date(Date.now() + 70 * HOUR);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], refill);
    expect(await sweep()).toMatchObject({ opened: 1 });
    const [told] = await notices(org, org.owner.subjectId);

    // Some hours more: too late to open a notice, too soon to close one.
    const added = await connectClaude(org, null, `extra-${crypto.randomUUID()}@example.test`);
    await weekly(org, added, 65, [0, 0, 0, 0, 0], refill);
    await sweep();
    const stored = async () => {
      const [row] = await shared.admin<{ runs_out_at: Date; state: string }[]>`
        select runs_out_at, state from opengeni_private.subscription_pool_notices
        where account_id = ${org.accountId}::uuid`;
      return row!;
    };
    const hours = ((await stored()).runs_out_at.getTime() - Date.now()) / HOUR;
    expect(hours).toBeGreaterThan(6.5);
    expect(hours).toBeLessThan(11.5);
    const [followed] = await notices(org, org.owner.subjectId);
    expect(followed).toMatchObject({ id: told!.id, unread: true });
    expect(followed!.subtitle).toStartWith("2 accounts: ");

    await shared.admin`
      delete from opengeni_private.activity_model_hours where account_id = ${org.accountId}::uuid`;
    await sweep();
    expect((await stored()).state).toBe("running_out");

    const read = "opengeni_private.read_subscription_usage_history(uuid, uuid, text, text, uuid[])";
    const errors: string[] = [];
    await shared.admin.unsafe(`revoke execute on function ${read} from opengeni_app`);
    try {
      await shared.admin`
        update opengeni_private.subscription_pool_notice_sweep set claimed_at = '-infinity'`;
      await sweepSubscriptionPoolNotices(client.db, {
        periodSeconds: 600,
        providers: ["claude"],
        onError: (_, accountId) => errors.push(accountId),
      });
    } finally {
      await shared.admin.unsafe(`grant execute on function ${read} to opengeni_app`);
    }
    expect(errors).toContain(org.accountId);
    expect((await stored()).state).toBe("running_out");

    // The refill it named has passed: the pool is judged like any other again.
    await shared.admin`
      update opengeni_private.subscription_pool_notices
      set pools = (select jsonb_object_agg(key, value || '{"returnsAt": 1}') from jsonb_each(pools))
      where account_id = ${org.accountId}::uuid`;
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toEqual([]);
  });

  test("a workspace the reader is no longer in is counted, not named", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `secret-${crypto.randomUUID()}@example.test`);
    const secret = await workspace(org, "Secret project", org.owner);
    await assign(org, id, [secret]);
    await markUsed(org, secret);
    await weekly(org, id, 70, [7, 7, 7, 7, 7], new Date(Date.now() + 70 * HOUR));
    await sweep();
    const [before] = await notices(org, org.owner.subjectId);
    expect(before!.facts[2]!.value).toBe("Secret project");
    expect(before!.link!.url).toEndWith(`&workspace=${secret}`);

    await shared.admin`
      delete from workspace_memberships
      where workspace_id = ${secret}::uuid and subject_id = ${org.owner.subjectId}`;
    await sweep();
    const [after] = await notices(org, org.owner.subjectId);
    expect(after!.id).toBe(before!.id);
    expect(after!.facts[2]!.value).toBe("1");
    expect(after!.link!.url).toBe(
      `/workspaces/${await personalWorkspace(org, org.owner.subjectId)}/organization?section=models`,
    );
    expect(await pushes(org.owner.authSessionId)).toHaveLength(1);
  });

  test("an empty pool that loses the account returning first says the later time", async () => {
    const org = await organization();
    const first = await connectClaude(org, null, `first-${crypto.randomUUID()}@example.test`);
    const last = await connectClaude(org, null, `last-${crypto.randomUUID()}@example.test`);
    const soon = new Date(Date.now() + 10 * HOUR);
    const late = new Date(Date.now() + 100 * HOUR);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, first, 100, [7, 7, 7, 7], soon);
    await weekly(org, last, 100, [7, 7, 7, 7], late);
    const returns = async () => {
      const [row] = await shared.admin<{ at: Date }[]>`
        select returns_at as at from opengeni_private.subscription_pool_notices
        where account_id = ${org.accountId}::uuid`;
      return row!.at.toISOString();
    };
    await sweep();
    expect(await returns()).toBe(soon.toISOString());
    await shared.admin`
      update subscription_connections set allocator_enabled = false where id = ${first}::uuid`;
    await sweep();
    expect(await returns()).toBe(late.toISOString());

    // As many accounts as before, but another one of them.
    const between = await connectClaude(org, null, `between-${crypto.randomUUID()}@example.test`);
    const sooner = new Date(Date.now() + 50 * HOUR);
    await weekly(org, between, 100, [7, 7, 7, 7], sooner);
    await sweep();
    expect(await returns()).toBe(sooner.toISOString());
    const swapped = await connectClaude(org, null, `swapped-${crypto.randomUUID()}@example.test`);
    await weekly(org, swapped, 100, [7, 7, 7, 7], new Date(Date.now() + 90 * HOUR));
    await shared.admin`
      update subscription_connections set allocator_enabled = false where id = ${between}::uuid`;
    await sweep();
    expect(await returns()).not.toBe(sooner.toISOString());
    expect(await items(org)).toHaveLength(1);
  });

  test("a closed shortage is forgotten a day after its end, and the check leaves no setting on", async () => {
    const org = await organization();
    const kept = async () =>
      (
        await shared.admin<{ key: string }[]>`
          select pool_key as key from opengeni_private.subscription_pool_notices
          where account_id = ${org.accountId}::uuid order by pool_key`
      ).map((row) => row.key);
    const personal = await personalWorkspace(org, org.owner.subjectId);
    for (const [name, hours] of [
      ["ended-long-ago", 25],
      ["ended-today", 23],
    ] as const) {
      await shared.admin`
        insert into opengeni_private.subscription_pool_notices
          (account_id, provider, pool_key, workspace_id, state, runs_out_at, returns_at,
            period_started_at, period_ends_at)
        values (${org.accountId}::uuid, 'claude', ${name}, ${personal}::uuid, 'clear', now(), now(),
          now() - interval '3 days', now() - make_interval(hours => ${hours}))`;
    }
    await sweep();
    expect(await kept()).toEqual(["ended-today"]);

    await shared.admin.begin(async (tx) => {
      await tx`update opengeni_private.subscription_pool_notice_sweep set claimed_at = '-infinity'`;
      const [claimed] = await tx<{ done: boolean }[]>`
        select opengeni_private.claim_subscription_pool_notice_sweep_v1(600) is not null as done`;
      const [settings] = await tx<{ lifecycle: string; assign: string }[]>`
        select current_setting('opengeni.organization_tenancy_lifecycle', true) as lifecycle,
          current_setting('opengeni.subscription_core_auto_assign', true) as assign`;
      expect({ ...claimed, ...settings }).toEqual({ done: true, lifecycle: "", assign: "" });
    });
  });

  test("checks that overlap open one shortage, whatever pools each of them saw", async () => {
    const org = await organization();
    const both = await connectClaude(org, null, `overlap-${crypto.randomUUID()}@example.test`);
    const other = await connectClaude(org, null, `apart-${crypto.randomUUID()}@example.test`);
    const personal = await personalWorkspace(org, org.owner.subjectId);
    const at = new Date(Date.now() + 5 * HOUR);
    type Sql = Pick<typeof shared.admin, "unsafe">;
    const sync = async (
      sql: Sql,
      shortageKey: string,
      connectionId: string,
      state: "running_out" | "clear" = "running_out",
    ) => {
      const facts = {
        facts: [],
        // The accounts changed between the checks, so every check has another pool key.
        pools: {
          [crypto.randomUUID()]: { connectionIds: [connectionId], workspaceIds: [], sees: [] },
        },
        endsAt: at.toISOString(),
        workspaceId: null,
      };
      const [row] = await sql.unsafe<{ opened: number }[]>(
        `select opengeni_private.sync_subscription_pool_notice_v1(
          $1::uuid, 'claude', $2, $3::uuid, array[$4]::uuid[], $5,
          $6::timestamptz, $6::timestamptz, 'Title', 'Subtitle', 'Body', $7::text::jsonb) as opened`,
        [
          org.accountId,
          shortageKey,
          personal,
          connectionId,
          state,
          at.toISOString(),
          JSON.stringify(facts),
        ],
      );
      return row!.opened;
    };
    /** The second check starts while the first has written but not finished. */
    const overlapping = async (firstKey: string, secondKey: string) => {
      let second: Promise<number> | undefined;
      const first = await shared.admin.begin(async (tx) => {
        const opened = await sync(tx, firstKey, both);
        second = sync(shared.admin, secondKey, both);
        // Long enough for a check that doesn't wait to finish.
        await Promise.race([second, new Promise((done) => setTimeout(done, 1_500))]);
        return opened;
      });
      return [first, await second!];
    };
    const open = async () =>
      (
        await shared.admin<{ key: string }[]>`
        select pool_key as key from opengeni_private.subscription_pool_notices
        where account_id = ${org.accountId}::uuid and state <> 'clear' order by pool_key`
      ).map((row) => row.key);

    expect(await overlapping("a", "b")).toEqual([1, 0]);
    expect(await open()).toEqual(["a"]);
    // Accounts it doesn't share are another shortage.
    expect(await sync(shared.admin, "c", other)).toBe(1);
    expect(await open()).toEqual(["a", "c"]);

    // The first closed; a check that would reopen it meets one that is open by now.
    await sync(shared.admin, "a", both, "clear");
    expect(await overlapping("d", "a")).toEqual([1, 0]);
    expect(await open()).toEqual(["c", "d"]);
    expect((await notices(org, org.owner.subjectId)).length).toBe(2);
    expect(await pushes(org.owner.authSessionId)).toHaveLength(3);
  });

  test("each person's notice holds the pools that are theirs to fix", async () => {
    const org = await organization();
    const colleague = await member(org, "admin");
    const sharedId = await connectClaude(org, null, `both-${crypto.randomUUID()}@example.test`);
    const mineId = await connectClaude(org, null, `mine-${crypto.randomUUID()}@example.test`);
    const theirsId = await connectClaude(org, null, `theirs-${crypto.randomUUID()}@example.test`);
    const one = await workspace(org, "One", org.owner);
    const two = await workspace(org, "Two", colleague);
    await assign(org, sharedId, [one, two]);
    await assign(org, mineId, [one]);
    await assign(org, theirsId, [two]);
    // One is the owner's; Two was connected by both.
    await shared.admin`
      update subscription_connections set connected_by_subject_id = ${colleague.subjectId}
      where id = ${theirsId}::uuid`;
    const refill = new Date(Date.now() + 70 * HOUR);
    for (const id of [sharedId, mineId, theirsId]) {
      await weekly(org, id, 80, [7, 7, 7, 7, 7], refill);
    }
    await markUsed(org, one);
    await markUsed(org, two);
    expect(await sweep()).toMatchObject({ opened: 2 });
    const [forOwner] = await notices(org, org.owner.subjectId);
    const [forColleague] = await notices(org, colleague.subjectId);
    expect(forOwner!.title).toBe("Claude is on course to run out in 2 workspaces");
    expect(forOwner!.facts[2]!.value).toBe("One and 1 more");
    expect(forColleague!.title).toBe("Claude is on course to run out");
    expect(forColleague!.facts[2]!.value).toBe("Two");
    expect(forColleague!.link!.url).toBe(
      `/workspaces/${await personalWorkspace(org, colleague.subjectId)}/organization?section=models&workspace=${two}`,
    );

    // Someone who left is told nothing more, and theirs closes.
    await shared.admin`
      update organization_memberships set status = 'suspended'
      where account_id = ${org.accountId}::uuid and subject_id = ${colleague.subjectId}`;
    await sweep();
    expect((await items(org)).map(({ recipient, status }) => [recipient, status]).sort()).toEqual(
      [
        [org.owner.subjectId, "open"],
        [colleague.subjectId, "resolved"],
      ].sort(),
    );
  });

  test("the sync tells only who may fix the accounts, once, and ignores the previous release", async () => {
    const org = await organization();
    const bystander = await member(org, "member");
    const admin = await member(org, "admin");
    const personal = await personalWorkspace(org, org.owner.subjectId);
    const sharedId = await connectClaude(org, null, `sync-${crypto.randomUUID()}@example.test`);
    const ownId = await connectClaude(
      org,
      personal,
      `sync-own-${crypto.randomUUID()}@example.test`,
    );
    const at = new Date(Date.now() + 5 * HOUR);
    const app = shared.admin;
    const sync = async (reader: Person, connectionId: string, facts: unknown) => {
      const [row] = await app<{ opened: number }[]>`
        select opengeni_private.sync_subscription_pool_notice_v1(
          ${org.accountId}::uuid, 'claude', ${crypto.randomUUID()},
          ${await personalWorkspace(org, reader.subjectId)}::uuid, array[${connectionId}]::uuid[],
          'running_out', ${at}, ${at}, 'Title', 'Subtitle', 'Body',
          ${JSON.stringify(facts)}::text::jsonb) as opened`;
      return row!.opened;
    };
    const told = {
      facts: [],
      pools: { pool: { connectionIds: [], workspaceIds: [], sees: [] } },
      endsAt: at.toISOString(),
      workspaceId: null,
    };
    expect(await sync(org.owner, sharedId, [])).toBe(0);
    expect(await sync(bystander, sharedId, told)).toBe(0);
    expect(await sync(admin, ownId, told)).toBe(0);
    expect(await items(org)).toEqual([]);
    await shared.admin`
      update organization_memberships set status = 'suspended'
      where account_id = ${org.accountId}::uuid and subject_id = ${admin.subjectId}`;
    expect(await sync(admin, sharedId, told)).toBe(0);
    expect(await items(org)).toEqual([]);
    await shared.admin`
      update organization_memberships set status = 'active'
      where account_id = ${org.accountId}::uuid and subject_id = ${admin.subjectId}`;
    expect(await sync(admin, sharedId, told)).toBe(1);
    expect(await sync(org.owner, ownId, told)).toBe(1);
    // A second check that overlaps comes with a key of its own.
    expect(await sync(org.owner, ownId, told)).toBe(0);
    expect(await items(org)).toHaveLength(2);
  });

  test("a calm pool is ruled out without reading its history, once per period", async () => {
    const org = await organization();
    const id = await connectClaude(org, null, `calm-${crypto.randomUUID()}@example.test`);
    await markUsed(org, org.sharedWorkspaceId);
    await weekly(org, id, 30, [0.2, 0.2], new Date(Date.now() + 70 * HOUR));
    // Close what the other tests left open, then count only this pool.
    await shared.admin`delete from opengeni_private.activity_scopes
      where account_id <> ${org.accountId}::uuid`;
    await shared.admin`update opengeni_private.subscription_pool_notices set state = 'clear'`;
    expect(await sweep()).toEqual({ pools: 1, forecasts: 0, opened: 0 });
    // Another process asks within the period: nothing to do.
    expect(
      await sweepSubscriptionPoolNotices(client.db, {
        periodSeconds: 600,
        providers: ["codex", "claude"],
      }),
    ).toEqual({ pools: 0, forecasts: 0, opened: 0 });
  });
});
