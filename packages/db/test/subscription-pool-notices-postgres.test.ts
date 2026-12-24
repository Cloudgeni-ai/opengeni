/**
 * Migration 2111: when a pool of subscription accounts is on course to use up
 * its weekly allowance, the people who can add an account are told once, in
 * their inbox and on their phone, with the forecast the Models page shows.
 * The notice follows the forecast, says when the pool has run out, and closes
 * by itself.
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

async function organization(): Promise<Org> {
  const owner = await person("owner");
  const access = await ensureManagedAccessForUser(client.db, {
    userId: owner.userId,
    email: `pool-${owner.userId}@example.test`,
    name: "Pool owner",
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}::uuid, 'Team')
    returning id::text as id`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}::uuid, ${accountId}::uuid)`;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role)
    values (${accountId}::uuid, ${workspace!.id}::uuid, ${owner.subjectId}, 'owner')`;
  return { accountId, owner, sharedWorkspaceId: workspace!.id };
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

function connectClaude(org: Org, workspaceId: string | null, email: string) {
  return connect(org, workspaceId, email, "claude");
}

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
        planType: provider === "claude" ? "max" : "pro",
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
const WEEK_WINDOW = { claude: "seven_day", codex: "secondary" } as const;

/** Weekly readings: `points` in each of the last hours after four calm days. */
async function weekly(
  org: Org,
  id: string,
  used: number,
  points: number[],
  resetsAt: Date,
  provider: "claude" | "codex" = "claude",
) {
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
  for (const reading of readings)
    await observe(org, id, reading.used, resetsAt, reading.at, provider);
}

async function observe(
  org: Org,
  id: string,
  used: number,
  resetsAt: Date,
  at = Date.now(),
  provider: "claude" | "codex" = "claude",
) {
  await shared.admin`
    insert into opengeni_private.subscription_usage_readings
      (account_id, connection_id, window_id, observed_at, used_percent, resets_at)
    values (${org.accountId}::uuid, ${id}::uuid, ${WEEK_WINDOW[provider]}, ${new Date(at)}, ${used}, ${resetsAt})`;
}

/** The workspace used its Claude accounts within the hour. */
async function markUsed(org: Org, workspaceId: string) {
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
      gen_random_uuid(), 'claude-subscription', 'model', 'subscription',
      1, 1, 0, 0, 0, 1, 1, now(), now(), gen_random_uuid(), false)`;
}

/** One check, as the worker runs it, whenever the last one was. */
async function sweep() {
  await shared.admin`
    update opengeni_private.subscription_pool_notice_sweep set claimed_at = '-infinity'`;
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
    await weekly(org, id, 100, [9, 9, 9], new Date(Date.now() - HOUR), "codex");
    expect(await sweep()).toMatchObject({ opened: 0 });
    // It is empty now: one notice, once.
    await weekly(org, id, 100, [9, 9, 9], new Date(Date.now() + 70 * HOUR), "codex");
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
    const [second] = await shared.admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${org.accountId}::uuid, 'Second')
      returning id::text as id`;
    await shared.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${second!.id}::uuid, ${org.accountId}::uuid)`;
    await markUsed(org, second!.id);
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
    expect(notice!.facts.map((fact) => fact.label)).toEqual(["Runs out about", "Capacity returns"]);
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

  test("a dismissed notice stays dismissed for its period", async () => {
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
    await observe(org, id, 100, refill);
    await sweep();
    expect(await notices(org, org.owner.subjectId)).toEqual([]);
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
