import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  createDb,
  type DbClient,
  installTeamsBot,
  getTeamsActor,
  linkTeamsActor,
  enqueueTeamsMessage,
  claimTeamsRoute,
  renewTeamsRoute,
  enqueueTeamsOutput,
  claimTeamsOutput,
  settleTeamsOutput,
  disconnectTeamsBot,
  getTeamsInstallation,
  teamsScoped,
  invalidateTeamsGroup,
  removeTeamsLink,
  claimTeamsWelcome,
  releaseTeamsWelcome,
  pruneTeamsWelcomes,
  reserveTeamsOnboardingReply,
  claimTeamsReply,
  releaseTeamsReply,
  pruneTeamsReplyClaims,
  releaseTeamsOnboardingReply,
  pruneTeamsOnboardingLimits,
  type TeamsOnboardingWindow,
} from "../src";
import { createHash } from "node:crypto";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("teams-conversations");
  if (!shared) throw new Error("Real PostgreSQL required for Teams authority tests");
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});
async function fixture() {
  const account = crypto.randomUUID(),
    workspace = crypto.randomUUID(),
    tenant = crypto.randomUUID(),
    actor = crypto.randomUUID(),
    subject = `user:${crypto.randomUUID()}`;
  await shared!.admin`insert into managed_accounts(id,name) values(${account},'Teams fixture')`;
  await shared!
    .admin`insert into workspaces(id,account_id,name) values(${workspace},${account},'Teams fixture')`;
  const i = await installTeamsBot(client!.db, {
    accountId: account,
    workspaceId: workspace,
    tenantId: tenant,
    actorId: actor,
    subjectId: subject,
    nonce: crypto.randomUUID(),
  });
  return { i, actor, subject };
}
test("binding proof is single use; another workspace cannot claim an existing tenant", async () => {
  const { i, actor, subject } = await fixture();
  const nonce = crypto.randomUUID();
  await linkTeamsActor(client!.db, i, { actorId: actor, subjectId: subject, nonce });
  await expect(
    linkTeamsActor(client!.db, i, { actorId: actor, subjectId: subject, nonce }),
  ).rejects.toThrow();
  await expect(
    linkTeamsActor(client!.db, i, {
      actorId: actor,
      subjectId: "user:attacker",
      nonce: crypto.randomUUID(),
    }),
  ).rejects.toThrow();
  expect(await getTeamsActor(client!.db, i, actor)).toBe(subject);
  const other = await fixture();
  await expect(
    installTeamsBot(client!.db, {
      accountId: other.i.account_id,
      workspaceId: other.i.workspace_id,
      tenantId: i.tenant_id,
      actorId: actor,
      subjectId: other.subject,
      nonce: crypto.randomUUID(),
    }),
  ).rejects.toThrow();
});
test("durable duplicate events, exclusive leases, numeric chunks, and no unknown-outcome resend", async () => {
  const { i, actor, subject } = await fixture();
  const routeId = `route:${crypto.randomUUID()}`;
  const input = {
    routeId,
    actorId: actor,
    subjectId: subject,
    personal: true,
    conversationId: "19:test",
    threadId: null,
    serviceUrl: "https://smba.trafficmanager.net/emea/",
    botId: "28:test",
    eventId: `event:${crypto.randomUUID()}`,
    payload: { text: "hello" },
  };
  await enqueueTeamsMessage(client!.db, i, input);
  await enqueueTeamsMessage(client!.db, i, input);
  const rows = await shared!
    .admin`select count(*)::int as count from teams_bot_inbox where route_id=${routeId}`;
  expect(rows[0]!.count).toBe(1);
  const route = await claimTeamsRoute(client!.db, i);
  expect(route).not.toBeNull();
  expect(await claimTeamsRoute(client!.db, i)).toBeNull();
  expect(await renewTeamsRoute(client!.db, i, route!)).toBe(true);
  await enqueueTeamsOutput(
    client!.db,
    i,
    route!,
    2,
    Array.from({ length: 12 }, (_, n) => `part ${n}`),
  );
  for (let n = 0; n < 12; n++) {
    const out = await claimTeamsOutput(client!.db, i, route!);
    expect(out?.payload.text).toBe(`part ${n}`);
    await settleTeamsOutput(client!.db, i, out!.operation_id, {
      state: "delivered",
      providerMessageId: `provider-${n}`,
    });
  }
  await enqueueTeamsOutput(client!.db, i, route!, 10, ["uncertain"]);
  const unknown = await claimTeamsOutput(client!.db, i, route!);
  expect(unknown?.payload.text).toBe("uncertain");
  expect(await claimTeamsOutput(client!.db, i, route!)).toBeNull();
  const [stored] = await shared!
    .admin`select state from teams_bot_outbox where operation_id=${unknown!.operation_id}`;
  expect(stored!.state).toBe("unknown");
  await disconnectTeamsBot(client!.db, i);
  expect((await getTeamsInstallation(client!.db, i.tenant_id))?.active).toBe(false);
  await expect(
    enqueueTeamsMessage(client!.db, i, { ...input, eventId: "after-revoke" }),
  ).rejects.toThrow();
});
test("RLS hides another workspace's content and composite FK rejects mismatched route", async () => {
  const first = await fixture(),
    second = await fixture();
  const routeId = `route:${crypto.randomUUID()}`;
  await enqueueTeamsMessage(client!.db, first.i, {
    routeId,
    actorId: first.actor,
    subjectId: first.subject,
    personal: true,
    conversationId: "19:test",
    threadId: null,
    serviceUrl: "https://smba.trafficmanager.net/emea/",
    botId: "28:test",
    eventId: "cross-scope-test",
    payload: { text: "private" },
  });
  await teamsScoped(client!.db, second.i, async (tx) => {
    const rows = await tx.execute(sql`select * from teams_bot_inbox where route_id=${routeId}`);
    expect(Array.from(rows as unknown as unknown[]).length).toBe(0);
  });
  await expect(
    teamsScoped(client!.db, second.i, async (tx) =>
      tx.execute(
        sql`insert into teams_bot_inbox(account_id,workspace_id,event_id,route_id,actor_id,payload) values(${second.i.account_id}::uuid,${second.i.workspace_id}::uuid,'wrong-scope',${routeId},${second.actor}::uuid,'{}'::jsonb)`,
      ),
    ),
  ).rejects.toThrow();
});

test("throttled first chunk blocks later chunks until its retry is due", async () => {
  const { i, actor, subject } = await fixture();
  const routeId = `route:${crypto.randomUUID()}`;
  await enqueueTeamsMessage(client!.db, i, {
    routeId,
    actorId: actor,
    subjectId: subject,
    personal: false,
    conversationId: "19:test",
    threadId: "root",
    serviceUrl: "https://smba.trafficmanager.net/emea/",
    botId: "28:bot",
    eventId: crypto.randomUUID(),
    payload: { text: "hello" },
  });
  const route = (await claimTeamsRoute(client!.db, i))!;
  await enqueueTeamsOutput(client!.db, i, route, 2, ["first", "second"]);
  const first = (await claimTeamsOutput(client!.db, i, route))!;
  await settleTeamsOutput(client!.db, i, first.operation_id, { state: "pending", retryMs: 60_000 });
  expect(await claimTeamsOutput(client!.db, i, route)).toBeNull();
  await shared!
    .admin`update teams_bot_outbox set retry_at=now() where operation_id=${first.operation_id}`;
  expect((await claimTeamsOutput(client!.db, i, route))?.payload.text).toBe("first");
});

test("group audience changes retire queued work and never revive former sessions", async () => {
  const { i, actor, subject } = await fixture();
  const group = "19:group";
  const input = {
    routeId: "ignored-group-key",
    actorId: actor,
    subjectId: subject,
    personal: false,
    conversationId: group,
    threadId: null,
    serviceUrl: "https://smba.trafficmanager.net/emea/",
    botId: "28:own",
    eventId: crypto.randomUUID(),
    payload: { text: "hello" },
    groupAudience: [{ actorId: actor, subjectId: subject }],
    groupRevision: i.group_revision,
  };
  await enqueueTeamsMessage(client!.db, i, input);
  const [first] = await shared!
    .admin`select * from teams_bot_routes where tenant_id=${i.tenant_id} and group_active`;
  expect(first!.route_id).toStartWith("teams-group:");
  await enqueueTeamsMessage(client!.db, i, {
    ...input,
    groupRevision: (await getTeamsInstallation(client!.db, i.tenant_id))!.group_revision,
    eventId: crypto.randomUUID(),
  });
  expect(
    (
      await shared!
        .admin`select count(*)::int n from teams_bot_routes where tenant_id=${i.tenant_id}`
    )[0]!.n,
  ).toBe(1);
  await invalidateTeamsGroup(client!.db, i, group);
  await expect(
    enqueueTeamsMessage(client!.db, i, { ...input, eventId: crypto.randomUUID() }),
  ).rejects.toThrow("teams_installation_changed");
  const current = (await getTeamsInstallation(client!.db, i.tenant_id))!;
  await enqueueTeamsMessage(client!.db, current, {
    ...input,
    groupRevision: current.group_revision,
    eventId: crypto.randomUUID(),
  });
  const [next] = await shared!
    .admin`select * from teams_bot_routes where tenant_id=${i.tenant_id} and group_active`;
  expect(next!.session_id).not.toBe(first!.session_id);
  expect(
    (
      await shared!
        .admin`select count(*)::int n from teams_bot_inbox where route_id=${first!.route_id} and state='pending'`
    )[0]!.n,
  ).toBe(0);
  await removeTeamsLink(client!.db, current, subject);
  await linkTeamsActor(client!.db, current, {
    actorId: actor,
    subjectId: subject,
    nonce: crypto.randomUUID(),
  });
  expect(
    (
      await shared!
        .admin`select count(*)::int n from teams_bot_routes where tenant_id=${i.tenant_id} and group_active`
    )[0]!.n,
  ).toBe(0);
});
test("a welcome is claimed once per window across connections, and only its own claim token releases it", async () => {
  const chat = { tenantId: crypto.randomUUID(), conversationId: `a:${crypto.randomUUID()}` };
  const other = createDb(shared!.appUrl);
  try {
    // Two replicas racing for the same chat: exactly one claim.
    const raced = await Promise.all([
      claimTeamsWelcome(client!.db, chat),
      claimTeamsWelcome(other.db, chat),
      claimTeamsWelcome(client!.db, {
        ...chat,
        conversationId: `${chat.conversationId};messageid=1`,
      }),
    ]);
    expect(raced.filter(Boolean)).toHaveLength(1);
    const first = raced.find(Boolean)!;
    expect(first.scopeHash).toMatch(/^[0-9a-f]{64}$/);
    // Inside the window nobody else claims it.
    expect(await claimTeamsWelcome(other.db, chat)).toBeNull();
    // Each install event is claimed on its own: a redelivery of one is
    // refused, a reinstall (a new event in the same chat) is welcomed.
    const install = { ...chat, activityId: "f:install-1" };
    expect(await claimTeamsWelcome(client!.db, install)).not.toBeNull();
    expect(await claimTeamsWelcome(other.db, install)).toBeNull();
    expect(
      await claimTeamsWelcome(other.db, { ...chat, activityId: "f:install-2" }),
    ).not.toBeNull();
    // After the window it can be claimed again; the old token then releases nothing.
    await shared!
      .admin`update teams_bot_welcomes set claimed_at=now()-interval '11 minutes' where scope_hash=${first.scopeHash}`;
    const second = await claimTeamsWelcome(other.db, chat);
    expect(second).not.toBeNull();
    await releaseTeamsWelcome(client!.db, first);
    expect(await claimTeamsWelcome(client!.db, chat)).toBeNull();
    // Its own token gives it back.
    await releaseTeamsWelcome(client!.db, second!);
    expect(await claimTeamsWelcome(client!.db, chat)).not.toBeNull();
    // Claims older than a day are removed; recent ones stay.
    await shared!
      .admin`update teams_bot_welcomes set claimed_at=now()-interval '25 hours' where scope_hash=${first.scopeHash}`;
    expect(await pruneTeamsWelcomes(client!.db)).toBeGreaterThanOrEqual(1);
    expect(
      (
        await shared!
          .admin`select count(*)::int n from teams_bot_welcomes where scope_hash=${first.scopeHash}`
      )[0]!.n,
    ).toBe(0);
  } finally {
    await other.close();
  }
});
test("onboarding reply limits are shared across connections, all or nothing, and released only by their owner", async () => {
  const id = crypto.randomUUID();
  const person: TeamsOnboardingWindow = {
    key: `${id}:person`,
    spanMs: 24 * 60 * 60_000,
    max: 2,
    cooldownMs: 60_000,
  };
  const tenant: TeamsOnboardingWindow = { key: `${id}:tenant`, spanMs: 24 * 60 * 60_000, max: 3 };
  const other = createDb(shared!.appUrl);
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");
  const count = async (window: TeamsOnboardingWindow) =>
    (
      await shared!
        .admin`select count from teams_bot_onboarding_limits where scope_hash=${hash(window.key)}`
    )[0]?.count;
  try {
    // Replicas racing for one person's reply: exactly one reservation.
    const raced = await Promise.all([
      reserveTeamsOnboardingReply(client!.db, [person, tenant]),
      reserveTeamsOnboardingReply(other.db, [tenant, person]),
      reserveTeamsOnboardingReply(client!.db, [person, tenant]),
    ]);
    const granted = raced.filter((grant) => grant !== null);
    expect(granted).toHaveLength(1);
    expect(await count(person)).toBe(1);
    expect(await count(tenant)).toBe(1);
    // A refused reservation counts nowhere.
    expect(await reserveTeamsOnboardingReply(other.db, [person, tenant])).toBeNull();
    expect(await count(tenant)).toBe(1);
    // Released by the person, the reservation is usable again at once.
    await releaseTeamsOnboardingReply(other.db, granted[0]!, person, [tenant]);
    expect(await count(person)).toBe(0);
    expect(await count(tenant)).toBe(0);
    const regranted = await reserveTeamsOnboardingReply(client!.db, [person, tenant]);
    expect(regranted).not.toBeNull();
    // Someone who holds no reservation gives nothing back.
    const stranger = { ...person, key: `${id}:stranger` };
    await releaseTeamsOnboardingReply(client!.db, regranted!, stranger, [tenant]);
    expect(await count(tenant)).toBe(1);
    // After the cooldown the person may have a second reply, and then reaches the cap.
    await shared!
      .admin`update teams_bot_onboarding_limits set last_at=now()-interval '2 minutes' where scope_hash=${hash(person.key)}`;
    expect(await reserveTeamsOnboardingReply(client!.db, [person, tenant])).not.toBeNull();
    await shared!
      .admin`update teams_bot_onboarding_limits set last_at=now()-interval '2 minutes' where scope_hash=${hash(person.key)}`;
    expect(await reserveTeamsOnboardingReply(client!.db, [person, tenant])).toBeNull();
    // A new window starts the count again.
    await shared!
      .admin`update teams_bot_onboarding_limits set window_start=now()-interval '25 hours',last_at=now()-interval '25 hours' where scope_hash in (${hash(person.key)},${hash(tenant.key)})`;
    expect(await reserveTeamsOnboardingReply(other.db, [person, tenant])).not.toBeNull();
    expect(await count(person)).toBe(1);
    // Rows whose windows ended days ago are removed; current ones stay.
    await shared!
      .admin`update teams_bot_onboarding_limits set window_start=now()-interval '3 days',last_at=now()-interval '3 days' where scope_hash=${hash(stranger.key)}`;
    await reserveTeamsOnboardingReply(client!.db, [stranger]);
    await shared!
      .admin`update teams_bot_onboarding_limits set window_start=now()-interval '3 days',last_at=now()-interval '3 days' where scope_hash=${hash(stranger.key)}`;
    expect(await pruneTeamsOnboardingLimits(client!.db)).toBeGreaterThanOrEqual(1);
    expect(await count(stranger)).toBeUndefined();
    expect(await count(person)).toBe(1);
  } finally {
    await other.close();
  }
});
test("onboarding reservations for different people sharing tenant and overall rows don't refuse each other", async () => {
  const id = crypto.randomUUID();
  const day = 24 * 60 * 60_000;
  const others = [createDb(shared!.appUrl), createDb(shared!.appUrl), createDb(shared!.appUrl)];
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");
  try {
    const dbs = [client!.db, ...others.map((other) => other.db)];
    const people = Array.from({ length: 40 }, (_, n) => n);
    const granted = await Promise.all(
      people.map((n) =>
        reserveTeamsOnboardingReply(dbs[n % dbs.length]!, [
          { key: `${id}:person:${n}`, spanMs: day, max: 1, cooldownMs: 60_000 },
          { key: `${id}:tenant`, spanMs: day, max: 1_000 },
          { key: `${id}:overall`, spanMs: 60 * 60_000, max: 1_000 },
        ]),
      ),
    );
    expect(granted.filter((grant) => grant !== null)).toHaveLength(40);
    const [tenant] = await shared!
      .admin`select count from teams_bot_onboarding_limits where scope_hash=${hash(`${id}:tenant`)}`;
    expect(tenant!.count).toBe(40);
    // A tenant cap is never exceeded under the same race.
    const capped = await Promise.all(
      people.map((n) =>
        reserveTeamsOnboardingReply(dbs[n % dbs.length]!, [
          { key: `${id}:capped-person:${n}`, spanMs: day, max: 1 },
          { key: `${id}:capped-tenant`, spanMs: day, max: 7 },
        ]),
      ),
    );
    expect(capped.filter((grant) => grant !== null)).toHaveLength(7);
  } finally {
    await Promise.all(others.map((other) => other.close()));
  }
});

test("a reply to one Teams activity is claimed once across connections, given back only by its own claim, and pruned after a day", async () => {
  const other = createDb(shared!.appUrl);
  const activity = {
    tenantId: crypto.randomUUID().toUpperCase(),
    conversationId: `a:${crypto.randomUUID()};messageid=1`,
    activityId: `activity-${crypto.randomUUID()}`,
  };
  try {
    // Replicas racing for one activity: exactly one claim. The tenant's case
    // and the conversation's message suffix don't make it another activity.
    const raced = await Promise.all([
      claimTeamsReply(client!.db, activity),
      claimTeamsReply(other.db, { ...activity, tenantId: activity.tenantId.toLowerCase() }),
      claimTeamsReply(client!.db, {
        ...activity,
        conversationId: activity.conversationId.split(";")[0]!,
      }),
    ]);
    const claimed = raced.filter((claim) => claim !== null);
    expect(claimed).toHaveLength(1);
    // Another activity in the same chat is its own reply.
    expect(await claimTeamsReply(other.db, { ...activity, activityId: "another" })).not.toBeNull();
    // Only the claim's own token gives it back.
    await releaseTeamsReply(other.db, { ...claimed[0]!, claimId: crypto.randomUUID() });
    expect(await claimTeamsReply(other.db, activity)).toBeNull();
    await releaseTeamsReply(other.db, claimed[0]!);
    const second = await claimTeamsReply(other.db, activity);
    expect(second).not.toBeNull();
    // After its window the activity can be claimed again.
    await shared!
      .admin`update teams_bot_reply_claims set claimed_at=now()-interval '11 minutes' where scope_hash=${second!.scopeHash}`;
    expect(await claimTeamsReply(client!.db, activity)).not.toBeNull();
    // Claims older than a day are removed; recent ones stay.
    await shared!
      .admin`update teams_bot_reply_claims set claimed_at=now()-interval '25 hours' where scope_hash=${second!.scopeHash}`;
    expect(await pruneTeamsReplyClaims(client!.db)).toBeGreaterThanOrEqual(1);
    expect(
      (
        await shared!
          .admin`select count(*)::int n from teams_bot_reply_claims where scope_hash=${second!.scopeHash}`
      )[0]!.n,
    ).toBe(0);
    expect(await claimTeamsReply(client!.db, { ...activity, activityId: "another" })).toBeNull();
  } finally {
    await other.close();
  }
});
