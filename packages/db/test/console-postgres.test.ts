/**
 * Opengeni Console review reads against real PostgreSQL with FORCE RLS:
 * which sessions organization owners and admins can list and open.
 *
 * - shared sessions and end users' private sessions (`external_user:`) in
 *   managed workspaces are reviewable;
 * - an Opengeni account's private ("Only me") chat never is, even in a
 *   managed workspace and even when the caller's own session actor is set;
 * - the metadata level strips content; sub-agent sessions are not listed.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { makePrivateSlackChat } from "@opengeni/testing/private-slack-chat";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  consoleSessionCounts,
  consoleSpendBreakdown,
  consoleSpendByApiKey,
  consoleSpendByWorkspace,
  createDb,
  createSession,
  createWorkspace,
  decodeConsoleSessionCursor,
  getConsoleReviewSettings,
  getConsoleSession,
  listConsoleAuditEvents,
  listConsoleSessions,
  listManagedWorkspaceMarkers,
  markWorkspaceManagedByApiKey,
  recordConsoleAuditEvent,
  recordConsoleAuditEventOnce,
  readConsoleEndUsers,
  rememberEndUserLabel,
  resetRememberedEndUserLabels,
  setConsoleReviewLevel,
  setConsoleWorkspaceKind,
} from "../src/index";
import { isManagedWorkspace } from "./managed-workspace";
import { sql } from "drizzle-orm";
import { consoleSessionSpendSql } from "../src/console";
import {
  rawRows,
  withAccountRls,
  withoutSessionRlsActor,
  withSessionRlsActorContext,
} from "../src/database";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const db = await acquireSharedTestDatabase("opengeni-console");
  if (!db) throw new Error("test postgres unavailable");
  shared = db;
  client = createDb(db.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function organization() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "console",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Product tenant",
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  const managedId = grant.workspaceId!;
  const teamId = crypto.randomUUID();
  await shared.admin`insert into workspaces (id, account_id, name)
    values (${teamId}, ${accountId}, 'Team')`;
  return { accountId, managedId, teamId, adminSubjectId: grant.subjectId };
}

async function session(
  accountId: string,
  workspaceId: string,
  options: {
    title: string;
    ownerSubjectId?: string;
    parentSessionId?: string;
    siteVisitor?: boolean;
  } = { title: "" },
) {
  const created = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set title = ${options.title} where id = ${created.id}`;
    if (options.ownerSubjectId) {
      const personal = crypto.randomUUID();
      await tx`insert into workspaces (id, account_id, name) values (${personal}, ${accountId}, 'Personal')`;
      await tx`insert into organization_memberships
          (account_id, subject_id, role, status, personal_workspace_id)
        values (${accountId}, ${options.ownerSubjectId}, 'member', 'active', ${personal})
        on conflict do nothing`;
      await tx`update sessions set visibility = 'user_private',
          owner_subject_id = ${options.ownerSubjectId}, created_by_subject_id = ${options.ownerSubjectId},
          owner_organization_membership_id = (select id from organization_memberships
            where account_id = ${accountId} and subject_id = ${options.ownerSubjectId})
        where id = ${created.id}`;
    }
    if (options.siteVisitor) {
      // A Site visitor's conversation is stored workspace-shared but is theirs alone.
      await tx`update sessions set site_access_root_id = ${crypto.randomUUID()} where id = ${created.id}`;
    }
    if (options.parentSessionId) {
      await tx`update sessions set parent_session_id = ${options.parentSessionId},
          root_session_id = ${options.parentSessionId}
        where id = ${created.id}`;
    }
  });
  return created.id;
}

test("owners and admins review shared and end-user sessions, never Only me chats of Opengeni accounts", async () => {
  const { accountId, managedId, teamId } = await organization();
  await markWorkspaceManagedByApiKey(client.db, {
    accountId,
    workspaceId: managedId,
    apiKeyId: crypto.randomUUID(),
  });
  expect(await isManagedWorkspace(client.db, accountId, managedId)).toBe(true);
  expect(await isManagedWorkspace(client.db, accountId, teamId)).toBe(false);

  const endUser = `external_user:${crypto.randomUUID()}`;
  const sharedId = await session(accountId, managedId, { title: "Shared question" });
  const endUserId = await session(accountId, managedId, {
    title: "End user question",
    ownerSubjectId: endUser,
  });
  const onlyMeId = await session(accountId, managedId, {
    title: "Only me chat",
    ownerSubjectId: `user:${crypto.randomUUID()}`,
  });
  await session(accountId, managedId, { title: "Sub-agent", parentSessionId: sharedId });
  await session(accountId, managedId, { title: "Site visitor", siteVisitor: true });
  await shared.admin`insert into feedback_submissions
      (account_id, workspace_id, subject_id, principal_kind, idempotency_key, session_id, sentiment)
    values (${accountId}, ${managedId}, ${endUser}, 'external_user', ${crypto.randomUUID()},
      ${endUserId}, 'negative')`;
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: endUser,
    source: "product",
    externalId: "customer-42",
  });

  const workspaces = [{ id: managedId, name: "Product tenant" }];
  // The reader's own session actor (an admin's subject) must not narrow or
  // widen what Console sees.
  const list = await withSessionRlsActorContext({ subjectId: "user:admin-reader" }, () =>
    listConsoleSessions(client.db, {
      accountId,
      workspaces,
      limit: 50,
      cursor: null,
      q: null,
      includeContent: true,
    }),
  );
  const ids = list.sessions.map((entry) => entry.id).sort();
  expect(ids).toEqual([sharedId, endUserId].sort());
  const endUserEntry = list.sessions.find((entry) => entry.id === endUserId)!;
  expect(endUserEntry).toMatchObject({
    title: "End user question",
    visibility: "private",
    endUser: { subjectId: endUser, externalId: "customer-42", source: "product" },
    feedback: { positive: 0, negative: 1 },
  });

  expect(
    await getConsoleSession(client.db, {
      accountId,
      workspace: workspaces[0]!,
      sessionId: onlyMeId,
      includeContent: true,
    }),
  ).toBeNull();
  const detail = await getConsoleSession(client.db, {
    accountId,
    workspace: workspaces[0]!,
    sessionId: endUserId,
    includeContent: false,
  });
  expect(detail?.summary.title).toBeNull();
  expect(detail?.summary.firstMessage).toBeNull();

  const searched = await listConsoleSessions(client.db, {
    accountId,
    workspaces,
    limit: 50,
    cursor: null,
    q: "only me",
    includeContent: true,
  });
  expect(searched.sessions).toEqual([]);

  // One row per page walks every reviewable session exactly once.
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof listConsoleSessions>> = await listConsoleSessions(
      client.db,
      {
        accountId,
        workspaces,
        limit: 1,
        cursor: cursor ? decodeConsoleSessionCursor(cursor) : null,
        q: null,
        includeContent: false,
      },
    );
    seen.push(...page.sessions.map((entry) => entry.id));
    cursor = page.nextCursor;
  } while (cursor);
  expect(seen.sort()).toEqual([sharedId, endUserId].sort());

  const counts = await consoleSessionCounts(
    client.db,
    accountId,
    [managedId, teamId],
    { since: new Date(Date.now() - 86_400_000).toISOString(), until: new Date().toISOString() },
    { endUsersFor: new Set([managedId]) },
  );
  // Only me and Site visitor chats are not counted either.
  expect(counts.sessions.get(managedId)).toBe(2);
  expect(counts.sessions.get(teamId)).toBe(0);
  expect(counts.endUsers).toBe(1);

  // Last activity is the event cursor's: an event advances it without
  // touching the sessions row (2113).
  await Bun.sleep(20);
  await appendSessionEvents(client.db, managedId, sharedId, [
    { type: "session.title_set", payload: { title: "Shared, now active", source: "agent" } },
  ]);
  const [activity] = await shared.admin<Array<{ activity: string; sessionAt: string }>>`
    select to_char(c.activity_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as activity,
      to_char(s.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "sessionAt"
    from session_event_cursors c join sessions s on s.id = c.session_id
    where c.session_id = ${sharedId}::uuid`;
  expect(activity?.activity).not.toBe(activity?.sessionAt);
  const recounted = await consoleSessionCounts(client.db, accountId, [managedId], {
    since: new Date(Date.now() - 86_400_000).toISOString(),
    until: new Date().toISOString(),
  });
  expect(recounted.lastActivity.get(managedId)).toBe(activity?.activity);
});

test("somebody's private Slack chat is theirs alone, unless they are an end user of the product", async () => {
  const { accountId, managedId, adminSubjectId } = await organization();
  await markWorkspaceManagedByApiKey(client.db, {
    accountId,
    workspaceId: managedId,
    apiKeyId: crypto.randomUUID(),
  });
  const slackChat = async (title: string, ownerSubjectId: string) => {
    const sessionId = await session(accountId, managedId, { title });
    await makePrivateSlackChat(shared.admin, {
      accountId,
      workspaceId: managedId,
      sessionId,
      ownerSubjectId,
    });
    return sessionId;
  };
  const colleagues = await slackChat("A colleague's", `user:${crypto.randomUUID()}`);
  const readers = await slackChat("The reader's own", adminSubjectId);
  const endUsers = await slackChat("An end user's", `external_user:${crypto.randomUUID()}`);
  const open = (sessionId: string) =>
    getConsoleSession(client.db, {
      accountId,
      workspace: { id: managedId, name: "Product tenant" },
      sessionId,
      includeContent: true,
    });
  await withSessionRlsActorContext({ subjectId: adminSubjectId }, async () => {
    const list = await listConsoleSessions(client.db, {
      accountId,
      workspaces: [{ id: managedId, name: "Product tenant" }],
      limit: 50,
      cursor: null,
      q: null,
      includeContent: true,
    });
    expect(list.sessions.map((entry) => entry.id)).toEqual([endUsers]);
    expect(await open(colleagues)).toBeNull();
    expect(await open(readers)).toBeNull();
    expect((await open(endUsers))?.summary.title).toBe("An end user's");
  });
  const counts = await consoleSessionCounts(
    client.db,
    accountId,
    [managedId],
    { since: new Date(Date.now() - 86_400_000).toISOString(), until: new Date().toISOString() },
    { endUsersFor: new Set([managedId]) },
  );
  expect(counts.sessions.get(managedId)).toBe(1);
});

test("end-user display details: the latest wins, omitted fields keep, and Console searches them", async () => {
  const { accountId, managedId } = await organization();
  const teamId = (await createWorkspace(client.db, { accountId, name: "Northwind" })).id;
  await markWorkspaceManagedByApiKey(client.db, {
    accountId,
    workspaceId: managedId,
    apiKeyId: crypto.randomUUID(),
  });
  await markWorkspaceManagedByApiKey(client.db, {
    accountId,
    workspaceId: teamId,
    apiKeyId: crypto.randomUUID(),
  });
  const ada = `external_user:${crypto.randomUUID()}`;
  const grace = `external_user:${crypto.randomUUID()}`;
  const plain = `external_user:${crypto.randomUUID()}`;
  const adaSession = await session(accountId, managedId, { title: "Invoice", ownerSubjectId: ada });
  const graceSession = await session(accountId, managedId, {
    title: "Payroll",
    ownerSubjectId: grace,
  });
  const plainSession = await session(accountId, managedId, {
    title: "Budget",
    ownerSubjectId: plain,
  });
  const teamSession = await session(accountId, teamId, { title: "Team chat" });
  const read = async (subject: string) =>
    (
      await withAccountRls(client.db, accountId, (tx) =>
        readConsoleEndUsers(tx, accountId, [subject]),
      )
    ).get(subject);

  // Without display details nothing is stored beside the label (today's behaviour).
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: plain,
    source: "default",
    externalId: "auth0|plain",
  });
  expect(await read(plain)).toEqual({
    subjectId: plain,
    externalId: "auth0|plain",
    source: "default",
    displayName: null,
    email: null,
  });
  const plainProfiles = await shared.admin`
    select 1 from organization_end_user_profiles where subject_id = ${plain}`;
  expect(plainProfiles).toHaveLength(0);

  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: ada,
    source: "default",
    externalId: "auth0|ada",
    displayName: "Ada Lovelace",
    email: "ada@example.com",
  });
  expect(await read(ada)).toMatchObject({ displayName: "Ada Lovelace", email: "ada@example.com" });
  // A new name wins; the omitted email keeps its stored value.
  resetRememberedEndUserLabels();
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: ada,
    source: "default",
    externalId: "auth0|ada",
    displayName: "Ada King",
  });
  expect(await read(ada)).toMatchObject({
    externalId: "auth0|ada",
    displayName: "Ada King",
    email: "ada@example.com",
  });
  // Even within this process's memory, a changed value is written.
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: ada,
    source: "default",
    externalId: "auth0|ada",
    email: "ada@analytical.engine",
  });
  expect(await read(ada)).toMatchObject({
    displayName: "Ada King",
    email: "ada@analytical.engine",
  });
  // Omitting both keeps both.
  resetRememberedEndUserLabels();
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: ada,
    source: "default",
    externalId: "auth0|ada",
  });
  expect(await read(ada)).toMatchObject({
    displayName: "Ada King",
    email: "ada@analytical.engine",
  });
  // Another API replica stores a different name; sending the same name again
  // from this process wins again (nothing here remembers what it last wrote).
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: ada,
    source: "default",
    externalId: "auth0|ada",
    displayName: "Ada King",
  });
  await shared.admin`update organization_end_user_profiles set display_name = 'Other replica'
    where account_id = ${accountId} and subject_id = ${ada}`;
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: ada,
    source: "default",
    externalId: "auth0|ada",
    displayName: "Ada King",
  });
  expect(await read(ada)).toMatchObject({ displayName: "Ada King" });
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: grace,
    source: "default",
    externalId: "auth0|grace",
    email: "grace@navy.example",
  });
  // An out-of-bounds value never fails the caller (the bounds check refuses it, best effort).
  resetRememberedEndUserLabels();
  await rememberEndUserLabel(client.db, {
    accountId,
    subjectId: grace,
    source: "default",
    externalId: "auth0|grace",
    email: "x".repeat(400),
  });
  expect(await read(grace)).toMatchObject({ displayName: null, email: "grace@navy.example" });

  const workspaces = [
    { id: managedId, name: "Kontali dev: Acme Holdings AS (46 users)" },
    { id: teamId, name: "Northwind" },
  ];
  const search = async (q: string, includeContent: boolean) =>
    (
      await listConsoleSessions(client.db, {
        accountId,
        workspaces,
        limit: 50,
        cursor: null,
        q,
        includeContent,
      })
    ).sessions
      .map((entry) => entry.id)
      .sort();

  const list = await listConsoleSessions(client.db, {
    accountId,
    workspaces,
    limit: 50,
    cursor: null,
    q: null,
    includeContent: false,
  });
  expect(list.sessions.find((entry) => entry.id === adaSession)?.endUser).toEqual({
    subjectId: ada,
    externalId: "auth0|ada",
    source: "default",
    displayName: "Ada King",
    email: "ada@analytical.engine",
  });
  expect(list.sessions.find((entry) => entry.id === adaSession)?.workspaceName).toBe(
    "Kontali dev: Acme Holdings AS (46 users)",
  );
  // Names, emails and product ids at every review level.
  expect(await search("ada king", false)).toEqual([adaSession]);
  expect(await search("NAVY.example", false)).toEqual([graceSession]);
  expect(await search("auth0|plain", false)).toEqual([plainSession]);
  // Workspace names, in full.
  expect(await search("acme holdings", false)).toEqual(
    [adaSession, graceSession, plainSession].sort(),
  );
  expect(await search("northwind", false)).toEqual([teamSession]);
  // Titles only with content.
  expect(await search("payroll", false)).toEqual([]);
  expect(await search("payroll", true)).toEqual([graceSession]);
  expect(await search("nobody", true)).toEqual([]);
  // LIKE wildcards are literal.
  expect(await search("%", true)).toEqual([]);
});

test("end-user display details: an unchanged profile neither writes nor waits on the row lock", async () => {
  const { accountId } = await organization();
  const subjectId = `external_user:${crypto.randomUUID()}`;
  const remember = (profile: { displayName?: string; email?: string }) =>
    rememberEndUserLabel(client.db, {
      accountId,
      subjectId,
      source: "default",
      externalId: "auth0|lin",
      ...profile,
    });
  const stored = async () =>
    (
      await shared.admin<{ display_name: string | null; email: string | null; version: string }[]>`
        select display_name, email, (xmin::text || ':' || updated_at::text) as version
        from organization_end_user_profiles
        where account_id = ${accountId}::uuid and subject_id = ${subjectId}`
    )[0];
  // Hold both rows locked from another connection, as a concurrent request's
  // write would, and give the call a deadline it can only miss by waiting.
  const whileRowsLocked = async (call: () => Promise<void>) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = shared.admin.begin(async (tx) => {
      await tx`select 1 from organization_end_user_profiles
        where account_id = ${accountId}::uuid and subject_id = ${subjectId} for update`;
      await tx`select 1 from organization_end_user_labels
        where account_id = ${accountId}::uuid and subject_id = ${subjectId} for update`;
      locked();
      await released;
    });
    await isLocked;
    try {
      return await Promise.race([
        call().then(() => "finished" as const),
        Bun.sleep(3_000).then(() => "waited on the row lock" as const),
      ]);
    } finally {
      release();
      await holder;
    }
  };

  await remember({ displayName: "Lin Chen", email: "lin@example.com" });
  const first = await stored();
  expect(first).toMatchObject({ display_name: "Lin Chen", email: "lin@example.com" });

  // Every request repeats the profile; new processes do not know the label yet.
  resetRememberedEndUserLabels();
  expect(
    await whileRowsLocked(() => remember({ displayName: "Lin Chen", email: "lin@example.com" })),
  ).toBe("finished");
  // A field left out keeps its stored value, also without a write.
  expect(await whileRowsLocked(() => remember({ email: "lin@example.com" }))).toBe("finished");
  // Nothing was written: the stored row is the same version.
  expect((await stored())!.version).toBe(first!.version);

  // A changed value still wins, and keeps the field left out.
  await remember({ displayName: "Lin Chen-Park" });
  expect(await stored()).toMatchObject({ display_name: "Lin Chen-Park", email: "lin@example.com" });
  expect((await stored())!.version).not.toBe(first!.version);
});

test("end-user display details: concurrent first calls store one row and the values sent", async () => {
  const { accountId } = await organization();
  const subjectId = `external_user:${crypto.randomUUID()}`;
  resetRememberedEndUserLabels();
  await Promise.all(
    Array.from({ length: 24 }, (_, index) =>
      rememberEndUserLabel(client.db, {
        accountId,
        subjectId,
        source: "default",
        externalId: "auth0|kai",
        // Half send only a name, half only an email, all for a user not yet stored.
        ...(index % 2 === 0 ? { displayName: "Kai Moana" } : { email: "kai@example.com" }),
      }),
    ),
  );
  const rows = await shared.admin<{ display_name: string | null; email: string | null }[]>`
    select display_name, email from organization_end_user_profiles
    where account_id = ${accountId}::uuid and subject_id = ${subjectId}`;
  expect([...rows]).toEqual([{ display_name: "Kai Moana", email: "kai@example.com" }]);
  const labels = await shared.admin`
    select 1 from organization_end_user_labels
    where account_id = ${accountId}::uuid and subject_id = ${subjectId}`;
  expect(labels).toHaveLength(1);
});

test("end-user display details: a burst of the same change waits on the row once, not once per request", async () => {
  const { accountId } = await organization();
  const subjectId = `external_user:${crypto.randomUUID()}`;
  const remember = (displayName: string) =>
    rememberEndUserLabel(client.db, {
      accountId,
      subjectId,
      source: "default",
      externalId: "auth0|noor",
      displayName,
    });
  await remember("Noor");
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  // Another request is changing the row and holds its lock.
  const holder = shared.admin.begin(async (tx) => {
    await tx`select 1 from organization_end_user_profiles
      where account_id = ${accountId}::uuid and subject_id = ${subjectId} for update`;
    locked();
    await released;
  });
  await isLocked;
  const burst = Array.from({ length: 8 }, () => remember("Noor Haddad"));
  const lockWaiters = async () =>
    (
      await shared.admin<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database()
          and wait_event_type = 'Lock' and query like '%organization_end_user_profiles%'`
    )[0]!.waiting;
  for (let attempt = 0; attempt < 40 && (await lockWaiters()) === 0; attempt++) await Bun.sleep(50);
  // Give any further requests of the burst time to queue up too.
  await Bun.sleep(300);
  const total = await lockWaiters();
  release();
  await holder;
  await Promise.all(burst);
  expect(total).toBe(1);
  const [row] = await shared.admin<{ display_name: string }[]>`
    select display_name from organization_end_user_profiles
    where account_id = ${accountId}::uuid and subject_id = ${subjectId}`;
  expect(row!.display_name).toBe("Noor Haddad");
});

test("end-user display details: a value sent back while a change is in flight still lands last", async () => {
  const { accountId } = await organization();
  const subjectId = `external_user:${crypto.randomUUID()}`;
  const remember = (displayName: string) =>
    rememberEndUserLabel(client.db, {
      accountId,
      subjectId,
      source: "default",
      externalId: "auth0|rin",
      displayName,
    });
  const storedName = async () =>
    (
      await shared.admin<{ display_name: string }[]>`
        select display_name from organization_end_user_profiles
        where account_id = ${accountId}::uuid and subject_id = ${subjectId}`
    )[0]!.display_name;
  await remember("Rin Original");
  const holdRow = () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = shared.admin.begin(async (tx) => {
      await tx`select 1 from organization_end_user_profiles
        where account_id = ${accountId}::uuid and subject_id = ${subjectId} for update`;
      locked();
      await released;
    });
    return { isLocked, release: async () => (release(), await holder) };
  };

  // This process: a change waits on the row, then the original is sent again.
  const row = holdRow();
  await row.isLocked;
  const change = remember("Rin Changed");
  await Bun.sleep(200);
  const back = remember("Rin Original");
  await Bun.sleep(200);
  await row.release();
  await Promise.all([change, back]);
  expect(await storedName()).toBe("Rin Original");

  // Another replica is writing a change and has not committed yet (it holds
  // the end user's turn, as rememberEndUserLabel does there); this replica
  // sends the stored value again, so it must wait and land after it.
  let commit!: () => void;
  const committed = new Promise<void>((resolve) => (commit = resolve));
  let writing!: () => void;
  const isWriting = new Promise<void>((resolve) => (writing = resolve));
  const replica = shared.admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`end-user-profile:${accountId}:${subjectId}`}, 0))`;
    await tx`update organization_end_user_profiles set display_name = 'Rin Elsewhere'
      where account_id = ${accountId}::uuid and subject_id = ${subjectId}`;
    writing();
    await committed;
  });
  await isWriting;
  const again = remember("Rin Original");
  await Bun.sleep(300);
  commit();
  await replica;
  await again;
  expect(await storedName()).toBe("Rin Original");
});

test("review level, workspace kind and the audit log", async () => {
  const { accountId, managedId, adminSubjectId } = await organization();
  expect((await getConsoleReviewSettings(client.db, accountId)).reviewLevel).toBe("full");
  await setConsoleReviewLevel(client.db, {
    accountId,
    reviewLevel: "metadata",
    actorSubjectId: adminSubjectId,
    actorLabel: "Admin",
  });
  expect((await getConsoleReviewSettings(client.db, accountId)).reviewLevel).toBe("metadata");

  await setConsoleWorkspaceKind(client.db, {
    accountId,
    workspaceId: managedId,
    kind: "managed",
    actorSubjectId: adminSubjectId,
    actorLabel: "Admin",
  });
  expect((await listManagedWorkspaceMarkers(client.db, accountId)).get(managedId)?.source).toBe(
    "console",
  );
  await setConsoleWorkspaceKind(client.db, {
    accountId,
    workspaceId: managedId,
    kind: "team",
    actorSubjectId: adminSubjectId,
    actorLabel: "Admin",
  });
  expect(await isManagedWorkspace(client.db, accountId, managedId)).toBe(false);

  const sessionId = crypto.randomUUID();
  const viewedId = await recordConsoleAuditEvent(client.db, {
    accountId,
    actorSubjectId: adminSubjectId,
    actorLabel: "Admin",
    action: "session.transcript_viewed",
    workspaceId: managedId,
    sessionId,
    detail: {},
  });
  // Paging the transcript right after opening it reuses the open's entry.
  expect(
    await recordConsoleAuditEventOnce(client.db, {
      accountId,
      actorSubjectId: adminSubjectId,
      actorLabel: "Admin",
      action: "session.transcript_viewed",
      workspaceId: managedId,
      sessionId,
      detail: {},
    }),
  ).toBe(viewedId);
  const first = await listConsoleAuditEvents(client.db, { accountId, limit: 2 });
  expect(first.events.map((event) => event.action)).toEqual([
    "session.transcript_viewed",
    "workspace.kind_changed",
  ]);
  const rest = await listConsoleAuditEvents(client.db, {
    accountId,
    limit: 10,
    cursor: first.nextCursor!,
  });
  expect(rest.events.map((event) => event.action)).toEqual([
    "workspace.kind_changed",
    "settings.review_level_changed",
  ]);
  const bySession = await listConsoleAuditEvents(client.db, { accountId, limit: 10, sessionId });
  expect(bySession.events).toHaveLength(1);

  // The runtime role can only append to the audit log.
  await expect(
    (async () =>
      await client.db.execute(
        sql`update organization_console_audit_events set action = 'session.metadata_viewed'`,
      ))(),
  ).rejects.toThrow();

  expect(
    (
      await consoleSpendByWorkspace(client.db, accountId, {
        since: new Date(Date.now() - 86_400_000).toISOString(),
        until: new Date().toISOString(),
      })
    ).size,
  ).toBe(0);
});

test("top models count billed calls and their tokens once per call", async () => {
  const { accountId, managedId } = await organization();
  const call = (
    sourceId: string,
    amount: number,
    tokens: { inputTokens: number; outputTokens: number; cachedTokens: number } | null,
    key: string,
    type = "model_usage_debit",
  ) => shared.admin`insert into credit_ledger_entries
      (account_id, workspace_id, type, amount_micros, source_type, source_id, idempotency_key, metadata)
    values (${accountId}, ${managedId}, ${type}, ${amount}, 'model_response', ${sourceId}, ${key},
      ${shared.admin.json({ model: "gpt-6-luna", ...(tokens ?? {}) })})`;
  const tokens = { inputTokens: 1200, outputTokens: 300, cachedTokens: 800 };
  // One call debited from promotional and paid credit: one call, its tokens once.
  await call("resp_1", -1_500, tokens, `${accountId}:1a`);
  await call("resp_1", -971, tokens, `${accountId}:1b`);
  await call(
    "resp_2",
    -2_000,
    { inputTokens: 100, outputTokens: 50, cachedTokens: 0 },
    `${accountId}:2`,
  );
  const breakdown = await consoleSpendBreakdown(client.db, accountId, {
    since: new Date(Date.now() - 86_400_000).toISOString(),
    until: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(breakdown.byModel).toEqual([
    {
      model: "gpt-6-luna",
      spendMicros: 4_471,
      calls: 2,
      inputTokens: 1_300,
      outputTokens: 350,
      cachedTokens: 800,
    },
  ]);
});

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};
function planNodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(planNodes)];
}

test("session cost sums each tree's debits through the ledger's idempotency index", async () => {
  const { accountId, managedId, teamId } = await organization();
  const apiKeyId = crypto.randomUUID();
  await markWorkspaceManagedByApiKey(client.db, { accountId, workspaceId: managedId, apiKeyId });
  await markWorkspaceManagedByApiKey(client.db, { accountId, workspaceId: teamId, apiKeyId });
  const rootId = await session(accountId, managedId, { title: "Root" });
  const childId = await session(accountId, managedId, {
    title: "Sub-agent",
    parentSessionId: rootId,
  });
  const otherId = await session(accountId, managedId, {
    title: "End user",
    ownerSubjectId: `external_user:${crypto.randomUUID()}`,
  });
  const idleId = await session(accountId, managedId, { title: "No calls" });

  const call = async (
    sessionId: string,
    debits: { type: "model_usage_debit" | "byok_platform_fee"; amount: number }[],
  ) => {
    const turnId = crypto.randomUUID();
    const sourceKey = `resp_${crypto.randomUUID()}`;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key,
          provider, provider_api, model, billing_path, occurred_at)
        values (${accountId}, ${managedId}, ${sessionId}, ${turnId}, ${sourceKey},
          'openai', 'responses', 'gpt-6-luna', 'opengeni_credits', now())`;
      for (const debit of debits) {
        await tx`insert into credit_ledger_entries
            (account_id, workspace_id, type, amount_micros, source_type, source_id, idempotency_key)
          values (${accountId}, ${managedId}, ${debit.type}, ${debit.amount}, 'model_response',
            ${sourceKey}, ${`credit:${debit.type}:${turnId}:${sourceKey}`})`;
      }
    });
  };
  // A root's cost includes its sub-agents and BYOK platform fees.
  await call(rootId, [
    { type: "model_usage_debit", amount: -1_000 },
    { type: "byok_platform_fee", amount: -200 },
  ]);
  await call(childId, [{ type: "model_usage_debit", amount: -300 }]);
  await call(otherId, [{ type: "model_usage_debit", amount: -700 }]);
  // A call without a debit (included or failed) costs nothing.
  await call(otherId, []);
  // Spend in another managed workspace of the same key, and a large ledger
  // of unrelated rows the per-session lookups must not scan.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into credit_ledger_entries
        (account_id, workspace_id, type, amount_micros, idempotency_key)
      values (${accountId}, ${teamId}, 'model_usage_debit', -400, ${`team:${crypto.randomUUID()}`})`;
    await tx`insert into credit_ledger_entries
        (account_id, workspace_id, type, amount_micros, source_type, source_id, idempotency_key)
      select gen_random_uuid(), gen_random_uuid(), 'model_usage_debit', -1, 'model_response',
        'filler', 'credit:model_usage_debit:' || gen_random_uuid() || ':filler-' || n
      from generate_series(1, 10000) n`;
    await tx`analyze credit_ledger_entries`;
  });

  const page = await listConsoleSessions(client.db, {
    accountId,
    workspaces: [{ id: managedId, name: "Product tenant" }],
    limit: 50,
    cursor: null,
    q: null,
    includeContent: false,
  });
  const costs = new Map(page.sessions.map((entry) => [entry.id, entry.costMicros]));
  expect(costs).toEqual(
    new Map([
      [rootId, 1_500],
      [otherId, 700],
      [idleId, 0],
    ]),
  );
  const detail = await getConsoleSession(client.db, {
    accountId,
    workspace: { id: managedId, name: "Product tenant" },
    sessionId: rootId,
    includeContent: false,
  });
  expect(detail?.summary.costMicros).toBe(1_500);

  const window = {
    since: new Date(Date.now() - 86_400_000).toISOString(),
    until: new Date(Date.now() + 60_000).toISOString(),
  };
  expect(await consoleSpendByApiKey(client.db, accountId, window)).toEqual([
    { apiKeyId, workspaces: 2, spendMicros: 2_600 },
  ]);

  // Under the Console's row-level security scope, the ledger is probed by its
  // unique idempotency key, never scanned.
  const [explained] = await withoutSessionRlsActor(() =>
    withAccountRls(client.db, accountId, async (tx) => {
      await tx.execute(sql`select set_config('opengeni.console_review', 'on', true),
        set_config('opengeni.workspace_id', ${managedId}, true)`);
      return await rawRows<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
        tx,
        sql`explain (format json) ${consoleSessionSpendSql(accountId, managedId, [rootId, otherId, idleId])}`,
      );
    }),
  );
  const ledgerReads = planNodes(explained!["QUERY PLAN"][0].Plan).filter(
    (node) => node["Relation Name"] === "credit_ledger_entries",
  );
  expect(ledgerReads.length).toBeGreaterThan(0);
  for (const read of ledgerReads) {
    expect(read["Node Type"]).toMatch(/^Index (Only )?Scan$/);
    expect(read["Index Name"]).toBe("credit_ledger_entries_idempotency_idx");
  }
});

test("Console counts activity that advanced on the event cursor alone", async () => {
  const { accountId, managedId } = await organization();
  const ownerSubjectId = `external_user:${crypto.randomUUID()}`;
  const active = await session(accountId, managedId, {
    title: "Active end user",
    ownerSubjectId,
  });
  const atCutoff = await session(accountId, managedId, {
    title: "Same end user at the start of the window",
    ownerSubjectId,
  });
  const idle = await session(accountId, managedId, {
    title: "Idle end user",
    ownerSubjectId: `external_user:${crypto.randomUUID()}`,
  });
  const privateId = await session(accountId, managedId, {
    title: "Only me",
    ownerSubjectId: `user:${crypto.randomUUID()}`,
  });
  // Model a rolling upgrade after event appends stop mirroring activity to
  // sessions. A later private chat must not supply the workspace timestamp.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set updated_at = '2026-01-01T00:00:00Z'
      where workspace_id = ${managedId}`;
    await tx`update session_event_cursors set activity_at = case session_id
      when ${active}::uuid then '2026-01-03T00:00:00Z'::timestamptz
      when ${atCutoff}::uuid then '2026-01-02T00:00:00Z'::timestamptz
      when ${idle}::uuid then '2026-01-01T23:59:59.999Z'::timestamptz
      when ${privateId}::uuid then '2026-01-04T00:00:00Z'::timestamptz
      else activity_at end
      where workspace_id = ${managedId}`;
  });
  const counts = await consoleSessionCounts(
    client.db,
    accountId,
    [managedId],
    { since: "2026-01-02T00:00:00Z", until: "2026-01-05T00:00:00Z" },
    { endUsersFor: new Set([managedId]) },
  );
  const page = await listConsoleSessions(client.db, {
    accountId,
    workspaces: [{ id: managedId, name: "Product tenant" }],
    limit: 10,
    cursor: null,
    q: null,
    includeContent: false,
  });
  expect(page.sessions.map((row) => row.id)).toEqual([active, atCutoff, idle]);
  expect(counts.sessions.get(managedId)).toBe(2);
  expect(counts.endUsers).toBe(1);
  expect(counts.lastActivity.get(managedId)).toBe("2026-01-03T00:00:00.000Z");
  expect(counts.lastActivity.get(managedId)).toBe(page.sessions[0]!.updatedAt);
});
