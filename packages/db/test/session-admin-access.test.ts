import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import {
  applySessionAccessDefault,
  createDb,
  getOrganizationAgentAdminAccess,
  getSessionAccessDefault,
  getSessionAdminAccessView,
  grantSessionAdminAccess,
  nestedPostgresSqlState,
  resolveSessionAdminAuthority,
  resolveSessionWorkspaceAuthority,
  revokeSessionAdminAccess,
  SessionAdminAccessNotAllowedError,
  SessionAdminAccessNotOwnSessionError,
  SessionAdminAccessNotWorkspaceMemberError,
  setOrganizationAgentAdminAccess,
  setSessionAccessDefault,
  withRlsContext,
  withWorkspaceSessionActivityRls,
  type DbClient,
} from "../src";

// Full access for agent sessions (stored as admin access): allowed per
// organization (off by default), given by any member of the session's
// workspace (or an owner or admin) to a session they started, and checked live.
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-admin-access");
  if (!shared && requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
  if (shared) client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function organization(label: string) {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${label}) returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Shared') returning id`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const people = {
    owner: `user:${crypto.randomUUID()}`,
    admin: `user:${crypto.randomUUID()}`,
    member: `user:${crypto.randomUUID()}`,
  };
  for (const [role, subjectId] of Object.entries(people)) {
    const [personal] = await shared!.admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${account!.id}, 'Personal') returning id`;
    await shared!.admin`
      insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id)
      values (${account!.id}, ${subjectId}, ${role}, 'active', ${personal!.id})`;
  }
  return { accountId: account!.id, workspaceId: workspace!.id, ...people };
}

async function session(
  org: { accountId: string; workspaceId: string },
  createdBy: { kind: "subject" | "service"; subjectId: string },
  parentSessionId: string | null = null,
): Promise<string> {
  const id = crypto.randomUUID();
  await withWorkspaceSessionActivityRls(client!.db, org.workspaceId, async (scoped) => {
    await scoped.execute(sql`
      insert into sessions (id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, root_session_id, status,
        created_by_kind, created_by_subject_id, parent_session_id, nested_agent_depth)
      values (${id}, ${org.accountId}, ${org.workspaceId}, 'admin access fixture', 'test-model',
        'medium', 'standard', 'none', ${id},
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
        ${parentSessionId ?? id}, 'idle', ${createdBy.kind}, ${createdBy.subjectId},
        ${parentSessionId}, ${parentSessionId ? 1 : 0})`);
  });
  return id;
}

async function sqlState(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return nestedPostgresSqlState(error) ?? (error as Error).name;
  }
}

describe("session admin access", () => {
  test("is off until an owner or admin allows it", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("admin-access-off");
    const own = await session(org, { kind: "subject", subjectId: org.owner });
    expect(
      (await getOrganizationAgentAdminAccess(db, org.accountId)).sessionAdminAccessAllowed,
    ).toBe(false);
    await expect(
      grantSessionAdminAccess(db, {
        organizationId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: own,
        actorSubjectId: org.owner,
        durationHours: null,
      }),
    ).rejects.toBeInstanceOf(SessionAdminAccessNotAllowedError);
    expect(
      await sqlState(
        setOrganizationAgentAdminAccess(db, {
          organizationId: org.accountId,
          actorSubjectId: org.member,
          sessionAdminAccessAllowed: true,
        }),
      ),
    ).toBe("42501");
    expect(
      await resolveSessionAdminAuthority(db, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: own,
      }),
    ).toBeNull();
  });

  test("a member of the workspace, owner or admin gives only their own session, and it acts as them", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("admin-access-grant");
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.admin,
      sessionAdminAccessAllowed: true,
    });
    const ownersSession = await session(org, { kind: "subject", subjectId: org.owner });
    const membersSession = await session(org, { kind: "subject", subjectId: org.member });
    const spawned = await session(org, { kind: "service", subjectId: org.owner });
    const target = {
      organizationId: org.accountId,
      workspaceId: org.workspaceId,
      durationHours: null,
    };

    // Someone else's session, or one an agent started, never takes an admin's access.
    await expect(
      grantSessionAdminAccess(db, {
        ...target,
        sessionId: membersSession,
        actorSubjectId: org.owner,
      }),
    ).rejects.toBeInstanceOf(SessionAdminAccessNotOwnSessionError);
    await expect(
      grantSessionAdminAccess(db, { ...target, sessionId: spawned, actorSubjectId: org.owner }),
    ).rejects.toBeInstanceOf(SessionAdminAccessNotOwnSessionError);
    // A member who can't use the workspace can't give even their own session access.
    await expect(
      grantSessionAdminAccess(db, {
        ...target,
        sessionId: membersSession,
        actorSubjectId: org.member,
      }),
    ).rejects.toBeInstanceOf(SessionAdminAccessNotWorkspaceMemberError);

    const granted = await grantSessionAdminAccess(db, {
      ...target,
      sessionId: ownersSession,
      actorSubjectId: org.owner,
    });
    expect(granted.grantedBySubjectId).toBe(org.owner);
    expect(granted.expiresAt).toBeNull();
    // Giving it again while it is on keeps when it was given.
    expect(
      await grantSessionAdminAccess(db, {
        ...target,
        sessionId: ownersSession,
        actorSubjectId: org.owner,
      }),
    ).toEqual(granted);
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: ownersSession })).toEqual({
      subjectId: org.owner,
      grantedAt: granted.grantedAt,
      expiresAt: null,
    });
    expect(
      await resolveSessionAdminAuthority(db, { ...key, sessionId: membersSession }),
    ).toBeNull();

    // Once they belong to the workspace, a member gives their own session their
    // access, and it lasts only while they still belong to it.
    await shared!.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${org.accountId}, ${org.workspaceId}, ${org.member})`;
    const membersGrant = await grantSessionAdminAccess(db, {
      ...target,
      sessionId: membersSession,
      actorSubjectId: org.member,
    });
    expect(membersGrant.grantedBySubjectId).toBe(org.member);
    expect(
      await resolveSessionAdminAuthority(db, { ...key, sessionId: membersSession }),
    ).toMatchObject({ subjectId: org.member });
    expect(
      await getSessionAdminAccessView(db, {
        ...key,
        sessionId: membersSession,
        viewerSubjectId: org.member,
      }),
    ).toMatchObject({ active: true, viewerStartedSession: true, viewerIsAdministrator: false });
    await shared!.admin`
      update organization_memberships set status = 'suspended'
      where account_id = ${org.accountId} and subject_id = ${org.member}`;
    expect(
      await resolveSessionAdminAuthority(db, { ...key, sessionId: membersSession }),
    ).toBeNull();
    await shared!.admin`
      update organization_memberships set status = 'active'
      where account_id = ${org.accountId} and subject_id = ${org.member}`;
    await shared!.admin`
      delete from workspace_memberships
      where workspace_id = ${org.workspaceId} and subject_id = ${org.member}`;
    expect(
      await resolveSessionAdminAuthority(db, { ...key, sessionId: membersSession }),
    ).toBeNull();

    const ownerView = await getSessionAdminAccessView(db, {
      ...key,
      sessionId: ownersSession,
      viewerSubjectId: org.owner,
    });
    expect(ownerView).toMatchObject({
      allowed: true,
      active: true,
      viewerStartedSession: true,
      viewerIsAdministrator: true,
    });
    const memberView = await getSessionAdminAccessView(db, {
      ...key,
      sessionId: ownersSession,
      viewerSubjectId: org.member,
    });
    expect(memberView).toMatchObject({ viewerStartedSession: false, viewerIsAdministrator: false });

    // Another organization never sees or uses this grant.
    const other = await organization("admin-access-other");
    expect(
      await resolveSessionAdminAuthority(db, {
        accountId: other.accountId,
        workspaceId: org.workspaceId,
        sessionId: ownersSession,
      }),
    ).toBeNull();

    expect(await revokeSessionAdminAccess(db, { ...key, sessionId: ownersSession })).toBe(true);
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: ownersSession })).toBeNull();
    expect(await revokeSessionAdminAccess(db, { ...key, sessionId: ownersSession })).toBe(false);
  });

  test("ends when the person loses their access to the workspace or the organization turns it off", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("admin-access-live");
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: true,
    });
    const adminsSession = await session(org, { kind: "subject", subjectId: org.admin });
    const ownersSession = await session(org, { kind: "subject", subjectId: org.owner });
    for (const [sessionId, actorSubjectId] of [
      [adminsSession, org.admin],
      [ownersSession, org.owner],
    ] as const) {
      await grantSessionAdminAccess(db, {
        organizationId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId,
        actorSubjectId,
        durationHours: 1,
      });
    }
    expect(
      await resolveSessionAdminAuthority(db, { ...key, sessionId: adminsSession }),
    ).not.toBeNull();

    // The admin had the workspace only through their role (no membership row).
    await shared!.admin`
      update organization_memberships set role = 'member'
      where account_id = ${org.accountId} and subject_id = ${org.admin}`;
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: adminsSession })).toBeNull();
    expect(
      await resolveSessionAdminAuthority(db, { ...key, sessionId: ownersSession }),
    ).not.toBeNull();

    // Turning it off removes every grant; turning it on again restores none.
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: false,
    });
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: ownersSession })).toBeNull();
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: true,
    });
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: ownersSession })).toBeNull();
  });

  test("lasts the hours chosen, can be given again, and refuses other lengths", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("admin-access-time-limit");
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: true,
    });
    const own = await session(org, { kind: "subject", subjectId: org.owner });
    const give = (durationHours: number | null) =>
      grantSessionAdminAccess(db, {
        organizationId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: own,
        actorSubjectId: org.owner,
        durationHours,
      });

    const hour = await give(1);
    const lasts = Date.parse(hour.expiresAt!) - Date.parse(hour.grantedAt);
    expect(Math.abs(lasts - 3_600_000)).toBeLessThan(5_000);
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: own })).toEqual({
      subjectId: org.owner,
      grantedAt: hour.grantedAt,
      expiresAt: hour.expiresAt,
    });

    // Choosing again while it is on sets a new limit from now, same grant.
    const day = await give(24);
    expect(day.grantedAt).toBe(hour.grantedAt);
    expect(Date.parse(day.expiresAt!)).toBeGreaterThan(Date.parse(hour.expiresAt!));
    expect((await give(null)).expiresAt).toBeNull();

    // Once the time is up, nothing uses it, and the viewer sees it as off.
    await shared!.admin`
      update session_admin_access set expires_at = now() - interval '1 second'
      where session_id = ${own}`;
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: own })).toBeNull();
    expect(
      await getSessionAdminAccessView(db, { ...key, sessionId: own, viewerSubjectId: org.owner }),
    ).toMatchObject({ active: false, grant: null, allowed: true });

    // Giving it after it ended counts as given anew.
    const again = await give(2);
    expect(Date.parse(again.grantedAt)).toBeGreaterThan(Date.parse(hour.grantedAt));
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: own })).not.toBeNull();

    for (const bad of [0, -1, 1.5, 721]) {
      await expect(give(bad)).rejects.toBeInstanceOf(RangeError);
    }
  });

  test("in the workspace only: never read as access everywhere, and one replaces the other", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("workspace-access-grant");
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    const own = await session(org, { kind: "subject", subjectId: org.owner });
    const others = await session(org, { kind: "subject", subjectId: org.member });
    const spawned = await session(org, { kind: "service", subjectId: org.owner });
    const give = (reach: "workspace" | "everywhere", durationHours: number | null, id = own) =>
      grantSessionAdminAccess(db, {
        organizationId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: id,
        actorSubjectId: org.owner,
        durationHours,
        reach,
      });
    const everywhere = () => resolveSessionAdminAuthority(db, { ...key, sessionId: own });
    const workspace = () => resolveSessionWorkspaceAuthority(db, { ...key, sessionId: own });

    // The same switch and the same rules about whose chat it is.
    await expect(give("workspace", null)).rejects.toBeInstanceOf(SessionAdminAccessNotAllowedError);
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: true,
    });
    for (const id of [others, spawned]) {
      await expect(give("workspace", null, id)).rejects.toBeInstanceOf(
        SessionAdminAccessNotOwnSessionError,
      );
    }

    const granted = await give("workspace", null);
    expect(granted).toMatchObject({ grantedBySubjectId: org.owner, expiresAt: null });
    expect(await everywhere()).toBeNull();
    expect(await workspace()).toEqual({
      subjectId: org.owner,
      grantedAt: granted.grantedAt,
      expiresAt: null,
    });
    // The previous release reads only this table.
    expect(
      await shared!.admin`select 1 from session_admin_access where session_id = ${own}`,
    ).toHaveLength(0);
    expect(
      await getSessionAdminAccessView(db, { ...key, sessionId: own, viewerSubjectId: org.owner }),
    ).toMatchObject({ grant: null, active: false, workspaceGrant: granted, workspaceActive: true });

    // Everywhere counts while it lasts; the workspace is what is left after it.
    await give("everywhere", 1);
    expect(await everywhere()).not.toBeNull();
    await shared!.admin`
      update session_admin_access set expires_at = now() - interval '1 second'
      where session_id = ${own}`;
    expect(await everywhere()).toBeNull();
    expect(await workspace()).not.toBeNull();

    // Choosing the workspace ends access everywhere; turning it off ends both.
    await give("everywhere", null);
    await give("workspace", null);
    expect(await everywhere()).toBeNull();
    await give("everywhere", null);
    expect(await revokeSessionAdminAccess(db, { ...key, sessionId: own })).toBe(true);
    expect(await everywhere()).toBeNull();
    expect(await workspace()).toBeNull();
    expect(await revokeSessionAdminAccess(db, { ...key, sessionId: own })).toBe(false);

    // Another organization never sees or uses it.
    await give("workspace", null);
    const other = await organization("workspace-access-other");
    expect(
      await resolveSessionWorkspaceAuthority(db, {
        accountId: other.accountId,
        workspaceId: org.workspaceId,
        sessionId: own,
      }),
    ).toBeNull();
  });

  test("in the workspace only: ends with its time limit, the person's access and the switch", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("workspace-access-live");
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    const allow = (sessionAdminAccessAllowed: boolean) =>
      setOrganizationAgentAdminAccess(db, {
        organizationId: org.accountId,
        actorSubjectId: org.owner,
        sessionAdminAccessAllowed,
      });
    await allow(true);
    const own = await session(org, { kind: "subject", subjectId: org.admin });
    const give = (durationHours: number | null) =>
      grantSessionAdminAccess(db, {
        organizationId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: own,
        actorSubjectId: org.admin,
        durationHours,
        reach: "workspace",
      });
    const workspace = () => resolveSessionWorkspaceAuthority(db, { ...key, sessionId: own });
    const rows = async () =>
      (await shared!.admin`select 1 from session_workspace_access where session_id = ${own}`)
        .length;

    await give(1);
    expect(await workspace()).not.toBeNull();
    await shared!.admin`
      update session_workspace_access set expires_at = now() - interval '1 second'
      where session_id = ${own}`;
    expect(await workspace()).toBeNull();
    expect(
      await getSessionAdminAccessView(db, { ...key, sessionId: own, viewerSubjectId: org.admin }),
    ).toMatchObject({ workspaceGrant: null, workspaceActive: false });

    await give(null);
    await shared!.admin`
      update organization_memberships set role = 'member'
      where account_id = ${org.accountId} and subject_id = ${org.admin}`;
    expect(await workspace()).toBeNull();
    await shared!.admin`
      update organization_memberships set role = 'admin'
      where account_id = ${org.accountId} and subject_id = ${org.admin}`;
    expect(await workspace()).not.toBeNull();

    // Another choice in the same row leaves it alone.
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      chatActionsAllowed: false,
    });
    expect(await rows()).toBe(1);
    // The previous release turns the switch off with only this write, as the
    // application role. The rows go with it, and only that organization's.
    const other = await organization("workspace-access-untouched");
    await setOrganizationAgentAdminAccess(db, {
      organizationId: other.accountId,
      actorSubjectId: other.owner,
      sessionAdminAccessAllowed: true,
    });
    const untouched = await session(other, { kind: "subject", subjectId: other.owner });
    await grantSessionAdminAccess(db, {
      organizationId: other.accountId,
      workspaceId: other.workspaceId,
      sessionId: untouched,
      actorSubjectId: other.owner,
      durationHours: null,
      reach: "workspace",
    });
    await withRlsContext(db, { accountId: org.accountId, workspaceId: null }, async (scoped) => {
      await scoped.execute(sql`
        update organization_agent_admin_access set session_admin_access_allowed = false
        where account_id = ${org.accountId}`);
    });
    expect(await rows()).toBe(0);
    await allow(true);
    expect(await workspace()).toBeNull();
    expect(
      await resolveSessionWorkspaceAuthority(db, {
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        sessionId: untouched,
      }),
    ).not.toBeNull();
  });

  test("says that access with a time limit ended, until dismissed or given again", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("access-ended");
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: true,
    });
    const own = await session(org, { kind: "subject", subjectId: org.owner });
    const give = (reach: "workspace" | "everywhere", durationHours: number | null) =>
      grantSessionAdminAccess(db, {
        organizationId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: own,
        actorSubjectId: org.owner,
        durationHours,
        reach,
      });
    const ended = async (viewerSubjectId = org.owner) =>
      (await getSessionAdminAccessView(db, { ...key, sessionId: own, viewerSubjectId })).ended;
    const dismiss = () => revokeSessionAdminAccess(db, { ...key, sessionId: own, endedOnly: true });
    const runOut = (reach: "workspace" | "everywhere", ago: string) =>
      reach === "workspace"
        ? shared!.admin`
            update session_workspace_access set expires_at = now() - ${ago}::interval
            where session_id = ${own}`
        : shared!.admin`
            update session_admin_access set expires_at = now() - ${ago}::interval
            where session_id = ${own}`;

    await give("everywhere", 24);
    expect(await ended()).toBeNull();
    // Dismissing never ends access that is on.
    expect(await dismiss()).toBe(false);
    await runOut("everywhere", "1 minute");
    expect(await ended()).toMatchObject({ reach: "everywhere" });
    // Only the person who gave it is told.
    expect(await ended(org.admin)).toBeNull();
    // What is left in the workspace is less than what ended, so it still says so.
    await shared!.admin`
      insert into session_workspace_access
        (session_id, account_id, workspace_id, granted_by_subject_id)
      values (${own}, ${org.accountId}, ${org.workspaceId}, ${org.owner})`;
    expect(await ended()).toMatchObject({ reach: "everywhere" });
    expect(await dismiss()).toBe(true);
    expect(await ended()).toBeNull();
    expect(await resolveSessionWorkspaceAuthority(db, { ...key, sessionId: own })).not.toBeNull();

    await give("workspace", 1);
    await runOut("workspace", "1 minute");
    expect(await ended()).toMatchObject({ reach: "workspace" });
    await give("workspace", null);
    expect(await ended()).toBeNull();
    // Access everywhere covers the workspace too.
    await runOut("workspace", "1 minute");
    await shared!.admin`
      insert into session_admin_access (session_id, account_id, workspace_id, granted_by_subject_id)
      values (${own}, ${org.accountId}, ${org.workspaceId}, ${org.owner})
      on conflict (session_id) do update set expires_at = null`;
    expect(await ended()).toBeNull();
    await shared!.admin`delete from session_admin_access where session_id = ${own}`;
    // After a week there is nothing new to say.
    await runOut("workspace", "8 days");
    expect(await ended()).toBeNull();
  });

  test("a person's choice for new sessions: only theirs, only top-level, only while allowed", async () => {
    if (!client) return;
    const db = client.db;
    const org = await organization("access-default");
    const key = { accountId: org.accountId, workspaceId: org.workspaceId };
    const allow = (sessionAdminAccessAllowed: boolean) =>
      setOrganizationAgentAdminAccess(db, {
        organizationId: org.accountId,
        actorSubjectId: org.owner,
        sessionAdminAccessAllowed,
      });
    const choose = (workspaceAccess: boolean, subjectId = org.owner) =>
      setSessionAccessDefault(db, { ...key, subjectId, workspaceAccess });
    const read = (subjectId = org.owner) => getSessionAccessDefault(db, { ...key, subjectId });
    const apply = (sessionId: string, subjectId = org.owner) =>
      withWorkspaceSessionActivityRls(db, org.workspaceId, (scoped) =>
        applySessionAccessDefault(scoped, { ...key, subjectId, sessionId }),
      );
    const start = (kind: "subject" | "service" = "subject", subjectId = org.owner) =>
      session(org, { kind, subjectId });
    const works = async (sessionId: string) =>
      (await resolveSessionWorkspaceAuthority(db, { ...key, sessionId })) !== null;

    expect(await read()).toEqual({ allowed: false, workspaceAccess: false });
    await expect(choose(true)).rejects.toBeInstanceOf(SessionAdminAccessNotAllowedError);
    await allow(true);
    expect(await read()).toEqual({ allowed: true, workspaceAccess: false });
    expect(await apply(await start())).toBe(false);
    await expect(choose(true, org.member)).rejects.toBeInstanceOf(
      SessionAdminAccessNotWorkspaceMemberError,
    );

    const before = await start();
    expect(await choose(true)).toEqual({ allowed: true, workspaceAccess: true });
    expect(await choose(true)).toEqual({ allowed: true, workspaceAccess: true });
    expect(await read(org.admin)).toEqual({ allowed: true, workspaceAccess: false });
    expect(await works(before)).toBe(false);

    const own = await start();
    expect(await apply(own)).toBe(true);
    expect(await works(own)).toBe(true);
    expect(await resolveSessionAdminAuthority(db, { ...key, sessionId: own })).toBeNull();
    // Someone else's, one a service started, and a worker of a session get nothing.
    const others = await start("subject", org.admin);
    expect(await apply(others)).toBe(false);
    expect(await apply(others, org.admin)).toBe(false);
    expect(await apply(await start("service"))).toBe(false);
    const child = await session(org, { kind: "subject", subjectId: org.owner }, own);
    expect(await apply(child)).toBe(false);

    // Turning it off changes no session that exists.
    expect(await choose(false)).toEqual({ allowed: true, workspaceAccess: false });
    expect(await works(own)).toBe(true);
    expect(await apply(await start())).toBe(false);

    // The organization's switch removes the choice with the sessions' access…
    await choose(true);
    await allow(false);
    expect(await read()).toEqual({ allowed: false, workspaceAccess: false });
    expect(await apply(await start())).toBe(false);
    expect(await choose(false)).toEqual({ allowed: false, workspaceAccess: false });
    // …and turning it on again clears what a session created meanwhile kept.
    const straggler = await start();
    await shared!.admin`
      insert into session_workspace_access
        (session_id, account_id, workspace_id, granted_by_subject_id)
      values (${straggler}, ${org.accountId}, ${org.workspaceId}, ${org.owner})`;
    await allow(true);
    expect(await works(straggler)).toBe(false);
    expect(await works(own)).toBe(false);
    expect(await read()).toEqual({ allowed: true, workspaceAccess: false });
  });
});
