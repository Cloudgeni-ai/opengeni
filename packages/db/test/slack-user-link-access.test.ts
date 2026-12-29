import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  type SlackUserLinkAccessRequest,
} from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";

import {
  approveSlackUserLinkAccessRequest,
  slackUserLinkAccessRequestTeam,
  cancelSlackUserLinkAccessRequest,
  completeSlackUserLinkAccessIfGranted,
  createConnection,
  createDb,
  getSlackBotUserLink,
  grantWorkspaceAccess,
  namedSubjectIsActiveOrganizationMember,
  slackUserLinkConfirmationVia,
  prepareSlackUserLinkAccessRequest,
  requestSlackUserLinkWorkspaceAccess,
  SlackUserLinkAccessPersistenceError,
  type Database,
  type DbClient,
} from "../src/index";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let runtime: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("slack-user-link-access");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[slack-user-link-access] OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable",
      );
    }
    available = false;
    return;
  }
  admin = shared.admin;
  runtime = postgres(shared.appUrl, { max: 1 });
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await runtime?.end();
  await shared?.release();
}, 180_000);

async function workspace(label: string) {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${`Slack access ${label}`}) returning id`;
  const [created] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, ${`Slack access ${label}`}) returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${created!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: created!.id };
}

async function slackConnection(target: { accountId: string; workspaceId: string }, label: string) {
  return await createConnection(db, {
    ...target,
    subjectId: null,
    providerDomain: "slack.com",
    kind: "app_install",
    credentialEncrypted: `fixture-${label}`,
    grantedScopes: ["app_mentions:read", "chat:write", "commands", "im:history"],
    verifiedInstallAt: new Date(),
    verifiedInstallVersion: 1,
    metadata: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId: `T_${label}`,
      slackTeamName: `Slack ${label}`,
      botId: `B_${label}`,
      botUserId: `UB_${label}`,
      botDisplayName: "Opengeni",
      verifiedAt: new Date().toISOString(),
    },
  });
}

function digest(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

async function preparedFixture(label: string, subjectId = `user:${randomUUID()}`) {
  const target = await workspace(label);
  const connection = await slackConnection(target, label);
  const token = `signed-slack-link-${label}-${randomUUID()}`;
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  const prepared = await prepareSlackUserLinkAccessRequest(db, {
    ...target,
    tokenDigest: digest(token),
    connectionId: connection.id,
    slackTeamId: `T_${label}`,
    slackUserId: `U_${label}`,
    subjectId,
    subjectLabel: `${label}@example.test`,
    expiresAt,
  });
  return { target, connection, token, expiresAt, subjectId, prepared };
}

function pendingResult(
  prepared: SlackUserLinkAccessRequest,
  workspaceId = prepared.workspaceId,
): SlackUserLinkAccessRequest {
  const now = new Date().toISOString();
  return {
    ...prepared,
    workspaceId,
    status: "pending",
    version: 2,
    requestedAt: now,
    updatedAt: now,
  };
}

async function insertOperationReceipt(input: {
  accountId: string;
  workspaceId: string;
  requestId: string;
  result: postgres.JSONValue;
}) {
  return await admin`
    insert into slack_user_link_access_request_operations (
      account_id, workspace_id, request_id, actor_subject_id, operation,
      idempotency_key, request_digest, expected_version, result_version,
      result_status, result
    ) values (
      ${input.accountId}, ${input.workspaceId}, ${input.requestId},
      ${`user:${randomUUID()}`}, 'request', ${randomUUID()}, ${"a".repeat(64)},
      1, 2, 'pending', ${admin.json(input.result)}
    )`;
}

describe("Slack user-link access migration and lifecycle", () => {
  test("files the identity link at the installation when the request is for a routed workspace", async () => {
    if (!available) return;
    // Slack workspace routing raises the access request in the workspace the
    // work would land in, but `slack_bot_user_links` is unique per connection
    // and Slack user and is read only under the INSTALLATION's tenancy. Writing
    // it in the routed workspace would file it where the pump cannot see it, so
    // every later message would ask the person to link again.
    const label = `routed-${randomUUID().slice(0, 8)}`;
    const home = await workspace(`${label}-home`);
    const connection = await slackConnection(home, label);
    const [routed] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${home.accountId}, ${`Slack access ${label} routed`}) returning id`;
    await admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${routed!.id}, ${home.accountId})`;

    const subjectId = `user:${randomUUID()}`;
    const token = `signed-${label}`;
    const prepared = await prepareSlackUserLinkAccessRequest(db, {
      accountId: home.accountId,
      workspaceId: routed!.id,
      tokenDigest: digest(token),
      connectionId: connection.id,
      slackTeamId: `T_${label}`,
      slackUserId: `U_${label}`,
      subjectId,
      subjectLabel: `${label}@example.test`,
      expiresAt: new Date(Date.now() + 5 * 60_000),
    });
    const team = await slackUserLinkAccessRequestTeam(db, {
      workspaceId: routed!.id,
      requestId: prepared.id,
    });
    expect(team).toEqual({
      slackTeamId: `T_${label}`,
      connectionId: connection.id,
      slackUserId: `U_${label}`,
    });

    const pending = await requestSlackUserLinkWorkspaceAccess(db, {
      workspaceId: routed!.id,
      requestId: prepared.id,
      actorSubjectId: subjectId,
      expectedVersion: prepared.version,
      idempotencyKey: randomUUID(),
    });
    await approveSlackUserLinkAccessRequest(db, {
      workspaceId: routed!.id,
      requestId: prepared.id,
      actorSubjectId: `user:${randomUUID()}`,
      expectedVersion: pending.version,
      idempotencyKey: randomUUID(),
      permissions: ["sessions:create", "sessions:read"],
      identityHome: home,
    });

    // The grant is in the routed workspace, where the work will run.
    const [membership] = await admin<{ n: number }[]>`
      select count(*)::int as n from workspace_memberships
      where workspace_id = ${routed!.id} and subject_id = ${subjectId}`;
    expect(membership!.n).toBe(1);
    // The identity link is at home, where the Slack pump reads it.
    const [link] = await admin<{ workspace_id: string }[]>`
      select workspace_id from slack_bot_user_links
      where connection_id = ${connection.id} and slack_user_id = ${`U_${label}`}`;
    expect(link?.workspace_id).toBe(home.workspaceId);
    expect(
      await getSlackBotUserLink(db, home.workspaceId, connection.id, `U_${label}`),
    ).toMatchObject({
      subjectId,
    });
  });

  test("declares FORCE-RLS tables, exact constraints, policies, and runtime DML", async () => {
    if (!available) return;
    const named = await admin<{ name: string }[]>`
      select conname as name from pg_constraint
      where conrelid in (
        'slack_user_link_access_requests'::regclass,
        'slack_user_link_access_request_operations'::regclass
      )
      union
      select indexname from pg_indexes
      where tablename in ('slack_user_link_access_requests', 'slack_user_link_access_request_operations')`;
    expect(named.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        "slack_user_link_access_requests_active_principal_uq",
        "slack_user_link_access_request_operations_idempotency_uq",
        "slack_user_link_access_requests_tenant_uq",
        "slack_user_link_access_request_operations_request_tenant_fk",
        "slack_user_link_access_requests_lifecycle_check",
      ]),
    );
    const [policies] = await admin<{ count: number }[]>`
      select count(*)::int as count from pg_policies
      where tablename in ('slack_user_link_access_requests', 'slack_user_link_access_request_operations')
        and qual like '%workspace_rls_visible(account_id, workspace_id)%'`;
    expect(policies?.count).toBe(2);
    const rows = await admin<
      {
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        canSelect: boolean;
        canInsert: boolean;
        canUpdate: boolean;
        canDelete: boolean;
        canTruncate: boolean;
      }[]
    >`
      select
        C.relname,
        C.relrowsecurity,
        C.relforcerowsecurity,
        has_table_privilege('opengeni_app', C.oid, 'select') as "canSelect",
        has_table_privilege('opengeni_app', C.oid, 'insert') as "canInsert",
        has_table_privilege('opengeni_app', C.oid, 'update') as "canUpdate",
        has_table_privilege('opengeni_app', C.oid, 'delete') as "canDelete",
        has_table_privilege('opengeni_app', C.oid, 'truncate') as "canTruncate"
      from pg_class C
      where C.oid in (
        'slack_user_link_access_requests'::regclass,
        'slack_user_link_access_request_operations'::regclass
      )
      order by C.relname`;
    expect(rows).toHaveLength(2);
    expect([...rows]).toEqual([
      {
        relname: "slack_user_link_access_request_operations",
        relrowsecurity: true,
        relforcerowsecurity: true,
        canSelect: true,
        canInsert: true,
        canUpdate: false,
        canDelete: false,
        canTruncate: false,
      },
      {
        relname: "slack_user_link_access_requests",
        relrowsecurity: true,
        relforcerowsecurity: true,
        canSelect: true,
        canInsert: true,
        canUpdate: true,
        canDelete: false,
        canTruncate: false,
      },
    ]);
    await expect(
      Promise.resolve(runtime`delete from slack_user_link_access_requests where false`),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      Promise.resolve(
        runtime`update slack_user_link_access_request_operations set result_status = result_status where false`,
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      Promise.resolve(runtime`delete from slack_user_link_access_request_operations where false`),
    ).rejects.toMatchObject({ code: "42501" });
  });

  test("binds operation receipts to one tenant and an exact token-free result shape", async () => {
    if (!available) return;

    const tenantFixture = await preparedFixture("receipt-tenant");
    const otherTenant = await workspace("receipt-other-tenant");
    await expect(
      insertOperationReceipt({
        ...otherTenant,
        requestId: tenantFixture.prepared.id,
        result: pendingResult(tenantFixture.prepared, otherTenant.workspaceId),
      }),
    ).rejects.toMatchObject({ code: "23503" });

    const shapeFixture = await preparedFixture("receipt-shape");
    const exact = pendingResult(shapeFixture.prepared);
    await expect(
      insertOperationReceipt({
        ...shapeFixture.target,
        requestId: shapeFixture.prepared.id,
        result: { ...exact, linkToken: "must-not-persist" },
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertOperationReceipt({
        ...shapeFixture.target,
        requestId: shapeFixture.prepared.id,
        result: { ...exact, rawToken: "must-not-persist" },
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertOperationReceipt({
        ...shapeFixture.target,
        requestId: shapeFixture.prepared.id,
        result: { ...exact, subjectLabel: { bearer: "must-not-persist" } },
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertOperationReceipt({
        ...shapeFixture.target,
        requestId: shapeFixture.prepared.id,
        result: { ...exact, version: "2" },
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertOperationReceipt({
        ...shapeFixture.target,
        requestId: shapeFixture.prepared.id,
        result: { ...exact, version: 2.5 },
      }),
    ).rejects.toMatchObject({ code: "23514" });

    await insertOperationReceipt({
      ...shapeFixture.target,
      requestId: shapeFixture.prepared.id,
      result: exact,
    });
    const [stored] = await admin<{ result: SlackUserLinkAccessRequest }[]>`
      select result from slack_user_link_access_request_operations
      where request_id = ${shapeFixture.prepared.id}`;
    expect(stored?.result).toEqual(exact);
    expect(Object.keys(stored!.result).sort()).toEqual(
      [
        "completedAt",
        "createdAt",
        "decidedAt",
        "expiresAt",
        "id",
        "requestedAt",
        "status",
        "subjectLabel",
        "updatedAt",
        "version",
        "workspaceDisplayName",
        "workspaceId",
      ].sort(),
    );
  });

  test("stores only the digest, binds exact claims and subject, and supersedes only a fresh exact-subject intent", async () => {
    if (!available) return;
    const fixture = await preparedFixture("prepare");
    expect(fixture.prepared).not.toHaveProperty("token");
    expect(fixture.prepared).not.toHaveProperty("tokenDigest");

    const [stored] = await admin<
      { id: string; tokenDigest: string; subjectId: string; status: string }[]
    >`
      select id, token_digest as "tokenDigest", subject_id as "subjectId", status
      from slack_user_link_access_requests where id = ${fixture.prepared.id}`;
    expect(stored).toMatchObject({
      tokenDigest: digest(fixture.token),
      subjectId: fixture.subjectId,
      status: "prepared",
    });
    expect(JSON.stringify(stored)).not.toContain(fixture.token);

    const replay = await prepareSlackUserLinkAccessRequest(db, {
      ...fixture.target,
      tokenDigest: digest(fixture.token),
      connectionId: fixture.connection.id,
      slackTeamId: "T_prepare",
      slackUserId: "U_prepare",
      subjectId: fixture.subjectId,
      subjectLabel: "prepare@example.test",
      expiresAt: fixture.expiresAt,
    });
    expect(replay.id).toBe(fixture.prepared.id);

    await expect(
      prepareSlackUserLinkAccessRequest(db, {
        ...fixture.target,
        tokenDigest: digest(fixture.token),
        connectionId: fixture.connection.id,
        slackTeamId: "T_prepare",
        slackUserId: "U_prepare",
        subjectId: `user:${randomUUID()}`,
        expiresAt: fixture.expiresAt,
      }),
    ).rejects.toMatchObject({ code: "subject_mismatch" });

    const replacementToken = `replacement-${randomUUID()}`;
    const replacement = await prepareSlackUserLinkAccessRequest(db, {
      ...fixture.target,
      tokenDigest: digest(replacementToken),
      connectionId: fixture.connection.id,
      slackTeamId: "T_prepare",
      slackUserId: "U_prepare",
      subjectId: fixture.subjectId,
      subjectLabel: "prepare@example.test",
      expiresAt: new Date(fixture.expiresAt.getTime() + 1_000),
    });
    expect(replacement.id).not.toBe(fixture.prepared.id);
    const [old] = await admin<{ status: string }[]>`
      select status from slack_user_link_access_requests where id = ${fixture.prepared.id}`;
    expect(old?.status).toBe("cancelled");
  });

  test("uses CAS plus durable idempotency and atomically grants membership before linking", async () => {
    if (!available) return;
    const fixture = await preparedFixture("approve");
    const requestKey = randomUUID();
    const [pending, replay] = await Promise.all([
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        actorSubjectId: fixture.subjectId,
        expectedVersion: fixture.prepared.version,
        idempotencyKey: requestKey,
      }),
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        actorSubjectId: fixture.subjectId,
        expectedVersion: fixture.prepared.version,
        idempotencyKey: requestKey,
      }),
    ]);
    expect(pending).toMatchObject({ status: "pending", version: 2 });
    expect(replay).toMatchObject({ id: pending.id, status: "pending", version: 2 });

    await expect(
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        actorSubjectId: fixture.subjectId,
        expectedVersion: pending.version,
        idempotencyKey: requestKey,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const approved = await approveSlackUserLinkAccessRequest(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: pending.id,
      actorSubjectId: `user:admin-${randomUUID()}`,
      expectedVersion: pending.version,
      idempotencyKey: randomUUID(),
      role: "member",
      permissions: ["sessions:create", "sessions:read"],
    });
    expect(approved).toMatchObject({ status: "completed", version: 3 });
    const [membership] = await admin<{ role: string; permissions: string[]; createdAt: Date }[]>`
      select role, permissions, created_at as "createdAt"
      from workspace_memberships
      where workspace_id = ${fixture.target.workspaceId} and subject_id = ${fixture.subjectId}`;
    const link = await getSlackBotUserLink(
      db,
      fixture.target.workspaceId,
      fixture.connection.id,
      "U_approve",
    );
    expect(membership).toMatchObject({
      role: "member",
      permissions: ["sessions:create", "sessions:read"],
    });
    expect(link?.subjectId).toBe(fixture.subjectId);

    const audits = await admin<
      {
        action: string;
        metadata: {
          membershipPermissions?: string[];
          membershipRole?: string;
          status: string;
          version: number;
        };
      }[]
    >`
      select action, metadata from audit_events
      where target_type = 'slack_user_link_access_request'
        and target_id = ${fixture.prepared.id}`;
    expect(audits).toHaveLength(4);
    const auditCounts = audits.reduce<Record<string, number>>((counts, row) => {
      counts[row.action] = (counts[row.action] ?? 0) + 1;
      return counts;
    }, {});
    expect(auditCounts).toEqual({
      "slack.user_link.prepared": 1,
      "workspace.access_request.created": 1,
      "workspace.access_request.approved": 1,
      "slack.user_link.completed": 1,
    });
    const auditsByAction = Object.fromEntries(audits.map((row) => [row.action, row.metadata]));
    expect(Object.keys(auditsByAction).sort()).toEqual([
      "slack.user_link.completed",
      "slack.user_link.prepared",
      "workspace.access_request.approved",
      "workspace.access_request.created",
    ]);
    expect(auditsByAction["slack.user_link.prepared"]).toMatchObject({
      status: "prepared",
      version: 1,
    });
    expect(auditsByAction["workspace.access_request.created"]).toMatchObject({
      status: "pending",
      version: 2,
    });
    expect(auditsByAction["workspace.access_request.approved"]).toMatchObject({
      status: "completed",
      version: 3,
      membershipRole: "member",
      membershipPermissions: ["sessions:create", "sessions:read"],
    });
    expect(auditsByAction["slack.user_link.completed"]).toMatchObject({
      status: "completed",
      version: 3,
    });
    expect(JSON.stringify(audits)).not.toContain(fixture.token);
    expect(JSON.stringify(audits)).not.toContain(digest(fixture.token));
  });

  test("replays the stored original result before expiry or later approval without side effects", async () => {
    if (!available) return;

    const expiring = await preparedFixture("replay-expiry");
    const expiringKey = randomUUID();
    const originalPending = await requestSlackUserLinkWorkspaceAccess(db, {
      workspaceId: expiring.target.workspaceId,
      requestId: expiring.prepared.id,
      actorSubjectId: expiring.subjectId,
      expectedVersion: expiring.prepared.version,
      idempotencyKey: expiringKey,
    });
    const [expiryAuditCountBefore] = await admin<{ count: number }[]>`
      select count(*)::int as count from audit_events
      where target_type = 'slack_user_link_access_request'
        and target_id = ${expiring.prepared.id}`;
    const [expiryReceiptBefore] = await admin<
      { count: number; result: SlackUserLinkAccessRequest }[]
    >`
      select count(*)::int as count, min(result::text)::jsonb as result
      from slack_user_link_access_request_operations
      where request_id = ${expiring.prepared.id}`;
    expect(expiryReceiptBefore).toMatchObject({ count: 1, result: originalPending });
    expect(Object.keys(expiryReceiptBefore!.result).sort()).toEqual(
      Object.keys(originalPending).sort(),
    );
    expect(
      await requestSlackUserLinkWorkspaceAccess(
        db,
        {
          workspaceId: expiring.target.workspaceId,
          requestId: expiring.prepared.id,
          actorSubjectId: expiring.subjectId,
          expectedVersion: expiring.prepared.version,
          idempotencyKey: expiringKey,
        },
        new Date(expiring.expiresAt.getTime() + 1),
      ),
    ).toEqual(originalPending);
    const [afterExpiryReplay] = await admin<{ status: string; version: number }[]>`
      select status, version from slack_user_link_access_requests
      where id = ${expiring.prepared.id}`;
    const [expiryAuditCountAfter] = await admin<{ count: number }[]>`
      select count(*)::int as count from audit_events
      where target_type = 'slack_user_link_access_request'
        and target_id = ${expiring.prepared.id}`;
    const [expiryReceiptAfter] = await admin<{ count: number }[]>`
      select count(*)::int as count from slack_user_link_access_request_operations
      where request_id = ${expiring.prepared.id}`;
    expect(afterExpiryReplay).toEqual({ status: "pending", version: 2 });
    expect(expiryAuditCountAfter).toEqual(expiryAuditCountBefore);
    expect(expiryReceiptAfter).toEqual({ count: expiryReceiptBefore!.count });

    const approvedFixture = await preparedFixture("replay-approval");
    const approvedKey = randomUUID();
    const pendingBeforeApproval = await requestSlackUserLinkWorkspaceAccess(db, {
      workspaceId: approvedFixture.target.workspaceId,
      requestId: approvedFixture.prepared.id,
      actorSubjectId: approvedFixture.subjectId,
      expectedVersion: approvedFixture.prepared.version,
      idempotencyKey: approvedKey,
    });
    const approved = await approveSlackUserLinkAccessRequest(db, {
      workspaceId: approvedFixture.target.workspaceId,
      requestId: approvedFixture.prepared.id,
      actorSubjectId: `user:admin-${randomUUID()}`,
      expectedVersion: pendingBeforeApproval.version,
      idempotencyKey: randomUUID(),
      permissions: ["sessions:create"],
    });
    const [approvalAuditCountBefore] = await admin<{ count: number }[]>`
      select count(*)::int as count from audit_events
      where target_type = 'slack_user_link_access_request'
        and target_id = ${approvedFixture.prepared.id}`;
    const [membershipCountBefore] = await admin<{ count: number }[]>`
      select count(*)::int as count from workspace_memberships
      where workspace_id = ${approvedFixture.target.workspaceId}
        and subject_id = ${approvedFixture.subjectId}`;
    const [linkCountBefore] = await admin<{ count: number }[]>`
      select count(*)::int as count from slack_bot_user_links
      where workspace_id = ${approvedFixture.target.workspaceId}
        and connection_id = ${approvedFixture.connection.id}
        and slack_user_id = 'U_replay-approval'`;
    const [approvalReceiptBefore] = await admin<
      { count: number; result: SlackUserLinkAccessRequest }[]
    >`
      select count(*)::int as count,
        (min(result::text) filter (where operation = 'request'))::jsonb as result
      from slack_user_link_access_request_operations
      where request_id = ${approvedFixture.prepared.id}`;
    expect(approvalReceiptBefore).toMatchObject({ count: 2, result: pendingBeforeApproval });
    expect(
      await requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: approvedFixture.target.workspaceId,
        requestId: approvedFixture.prepared.id,
        actorSubjectId: approvedFixture.subjectId,
        expectedVersion: approvedFixture.prepared.version,
        idempotencyKey: approvedKey,
      }),
    ).toEqual(pendingBeforeApproval);
    const [afterApprovalReplay] = await admin<{ status: string; version: number }[]>`
      select status, version from slack_user_link_access_requests
      where id = ${approvedFixture.prepared.id}`;
    const [approvalAuditCountAfter] = await admin<{ count: number }[]>`
      select count(*)::int as count from audit_events
      where target_type = 'slack_user_link_access_request'
        and target_id = ${approvedFixture.prepared.id}`;
    const [membershipCountAfter] = await admin<{ count: number }[]>`
      select count(*)::int as count from workspace_memberships
      where workspace_id = ${approvedFixture.target.workspaceId}
        and subject_id = ${approvedFixture.subjectId}`;
    const [linkCountAfter] = await admin<{ count: number }[]>`
      select count(*)::int as count from slack_bot_user_links
      where workspace_id = ${approvedFixture.target.workspaceId}
        and connection_id = ${approvedFixture.connection.id}
        and slack_user_id = 'U_replay-approval'`;
    const [approvalReceiptAfter] = await admin<{ count: number }[]>`
      select count(*)::int as count from slack_user_link_access_request_operations
      where request_id = ${approvedFixture.prepared.id}`;
    expect(afterApprovalReplay).toEqual({ status: approved.status, version: approved.version });
    expect(approvalAuditCountAfter).toEqual(approvalAuditCountBefore);
    expect(membershipCountAfter).toEqual(membershipCountBefore);
    expect(linkCountAfter).toEqual(linkCountBefore);
    expect(approvalReceiptAfter).toEqual({ count: approvalReceiptBefore!.count });

    await expect(
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: approvedFixture.target.workspaceId,
        requestId: approvedFixture.prepared.id,
        actorSubjectId: approvedFixture.subjectId,
        expectedVersion: pendingBeforeApproval.version,
        idempotencyKey: approvedKey,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  test("cancel and expiry never grant or link, and another workspace cannot read the request", async () => {
    if (!available) return;
    const fixture = await preparedFixture("cancel");
    const other = await workspace("other-tenant");
    await expect(
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: other.workspaceId,
        requestId: fixture.prepared.id,
        actorSubjectId: fixture.subjectId,
        expectedVersion: fixture.prepared.version,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    const cancelled = await cancelSlackUserLinkAccessRequest(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      actorSubjectId: fixture.subjectId,
      expectedVersion: fixture.prepared.version,
      idempotencyKey: randomUUID(),
    });
    expect(cancelled.status).toBe("cancelled");
    const [membership] = await admin<{ count: number }[]>`
      select count(*)::int as count from workspace_memberships
      where workspace_id = ${fixture.target.workspaceId} and subject_id = ${fixture.subjectId}`;
    const link = await getSlackBotUserLink(
      db,
      fixture.target.workspaceId,
      fixture.connection.id,
      "U_cancel",
    );
    expect(membership?.count).toBe(0);
    expect(link).toBeNull();

    const expiredFixture = await preparedFixture("expired");
    const expired = await prepareSlackUserLinkAccessRequest(
      db,
      {
        ...expiredFixture.target,
        tokenDigest: digest(expiredFixture.token),
        connectionId: expiredFixture.connection.id,
        slackTeamId: "T_expired",
        slackUserId: "U_expired",
        subjectId: expiredFixture.subjectId,
        subjectLabel: "expired@example.test",
        expiresAt: expiredFixture.expiresAt,
      },
      new Date(expiredFixture.expiresAt.getTime() + 1),
    );
    expect(expired).toMatchObject({ status: "expired", version: 2 });
  });

  test("an existing identity owned by another subject rolls approval back without a membership grant", async () => {
    if (!available) return;
    const fixture = await preparedFixture("conflict");
    const otherSubject = `user:${randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...fixture.target,
      subjectId: otherSubject,
      permissions: ["sessions:create"],
    });
    await admin`
      insert into slack_bot_user_links
        (account_id, workspace_id, connection_id, slack_team_id, slack_user_id,
         subject_id, linked_by_subject_id)
      values
        (${fixture.target.accountId}, ${fixture.target.workspaceId}, ${fixture.connection.id},
         'T_conflict', 'U_conflict', ${otherSubject}, ${otherSubject})`;
    const pending = await requestSlackUserLinkWorkspaceAccess(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      actorSubjectId: fixture.subjectId,
      expectedVersion: fixture.prepared.version,
      idempotencyKey: randomUUID(),
    });

    await expect(
      approveSlackUserLinkAccessRequest(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: pending.id,
        actorSubjectId: `user:admin-${randomUUID()}`,
        expectedVersion: pending.version,
        idempotencyKey: randomUUID(),
        permissions: ["sessions:create"],
      }),
    ).rejects.toBeInstanceOf(SlackUserLinkAccessPersistenceError);
    const [membership] = await admin<{ count: number }[]>`
      select count(*)::int as count from workspace_memberships
      where workspace_id = ${fixture.target.workspaceId} and subject_id = ${fixture.subjectId}`;
    expect(membership?.count).toBe(0);
    const [unchanged] = await admin<{ status: string; version: number }[]>`
      select status, version from slack_user_link_access_requests where id = ${pending.id}`;
    expect(unchanged).toEqual({ status: "pending", version: 2 });
  });

  test("concurrent approvals for one Slack identity choose one subject and roll the loser back", async () => {
    if (!available) return;
    const first = await preparedFixture("approval-race");
    const secondSubjectId = `user:${randomUUID()}`;
    const secondPrepared = await prepareSlackUserLinkAccessRequest(db, {
      ...first.target,
      tokenDigest: digest(`second-race-token-${randomUUID()}`),
      connectionId: first.connection.id,
      slackTeamId: "T_approval-race",
      slackUserId: "U_approval-race",
      subjectId: secondSubjectId,
      subjectLabel: "second-race@example.test",
      expiresAt: first.expiresAt,
    });
    const [firstPending, secondPending] = await Promise.all([
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: first.target.workspaceId,
        requestId: first.prepared.id,
        actorSubjectId: first.subjectId,
        expectedVersion: first.prepared.version,
        idempotencyKey: randomUUID(),
      }),
      requestSlackUserLinkWorkspaceAccess(db, {
        workspaceId: first.target.workspaceId,
        requestId: secondPrepared.id,
        actorSubjectId: secondSubjectId,
        expectedVersion: secondPrepared.version,
        idempotencyKey: randomUUID(),
      }),
    ]);
    const results = await Promise.allSettled([
      approveSlackUserLinkAccessRequest(db, {
        workspaceId: first.target.workspaceId,
        requestId: firstPending.id,
        actorSubjectId: `user:admin-${randomUUID()}`,
        expectedVersion: firstPending.version,
        idempotencyKey: randomUUID(),
        permissions: ["sessions:create"],
      }),
      approveSlackUserLinkAccessRequest(db, {
        workspaceId: first.target.workspaceId,
        requestId: secondPending.id,
        actorSubjectId: `user:admin-${randomUUID()}`,
        expectedVersion: secondPending.version,
        idempotencyKey: randomUUID(),
        permissions: ["sessions:create"],
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const [link] = await admin<{ subjectId: string }[]>`
      select subject_id as "subjectId" from slack_bot_user_links
      where connection_id = ${first.connection.id} and slack_user_id = 'U_approval-race'`;
    expect(link).toBeDefined();
    expect([first.subjectId, secondSubjectId]).toContain(link!.subjectId);
    const memberships = await admin<{ subjectId: string }[]>`
      select subject_id as "subjectId" from workspace_memberships
      where workspace_id = ${first.target.workspaceId}
        and subject_id in (${first.subjectId}, ${secondSubjectId})
      order by subject_id`;
    expect([...memberships]).toEqual([{ subjectId: link!.subjectId }]);
  });

  test("a workspace member's prepared link completes only once they confirm it", async () => {
    if (!available) return;
    const fixture = await preparedFixture("member-confirm");
    await grantWorkspaceAccess(db, {
      ...fixture.target,
      subjectId: fixture.subjectId,
      subjectLabel: "member-confirm@example.test",
      permissions: ["sessions:create"],
    });
    const scope = {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      subjectId: fixture.subjectId,
    };
    const links = async () =>
      await admin<{ subjectId: string }[]>`
        select subject_id as "subjectId" from slack_bot_user_links
        where connection_id = ${fixture.connection.id} and slack_user_id = 'U_member-confirm'`;
    // Holding sessions:create is not consent to link a Slack account someone
    // else's link names: without a confirmation nothing is linked.
    expect(await completeSlackUserLinkAccessIfGranted(db, scope)).toMatchObject({
      status: "prepared",
      version: 1,
    });
    expect([...(await links())]).toEqual([]);
    expect(await slackUserLinkConfirmationVia(db, { ...scope, identityHome: fixture.target })).toBe(
      "workspace_membership",
    );
    await expect(
      completeSlackUserLinkAccessIfGranted(db, { ...scope, confirmed: { expectedVersion: 2 } }),
    ).rejects.toMatchObject({ code: "version_conflict" });
    expect([...(await links())]).toEqual([]);
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        ...scope,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "completed", version: 2 });
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        ...scope,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "completed", version: 2 });
    expect([...(await links())]).toEqual([{ subjectId: fixture.subjectId }]);
  });

  test("a separately granted canonical membership completes the exact requested access once", async () => {
    if (!available) return;
    const fixture = await preparedFixture("auto-complete");
    // Asking for access is the person's confirmation.
    await requestSlackUserLinkWorkspaceAccess(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      actorSubjectId: fixture.subjectId,
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    await grantWorkspaceAccess(db, {
      ...fixture.target,
      subjectId: fixture.subjectId,
      subjectLabel: "auto-complete@example.test",
      permissions: ["sessions:create"],
    });
    const completed = await completeSlackUserLinkAccessIfGranted(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      subjectId: fixture.subjectId,
    });
    expect(completed).toMatchObject({ status: "completed", version: 3 });
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        subjectId: fixture.subjectId,
      }),
    ).toMatchObject({ status: "completed", version: 3 });
    expect(
      await getSlackBotUserLink(
        db,
        fixture.target.workspaceId,
        fixture.connection.id,
        "U_auto-complete",
      ),
    ).toMatchObject({ subjectId: fixture.subjectId });
  });
});

/**
 * An organization membership row, as organization lifecycle writes it. An
 * active one needs the member's own personal workspace.
 */
async function organizationMember(
  accountId: string,
  subjectId: string,
  input: { status?: "active" | "provisioning" | "suspended" | "revoked"; role?: string } = {},
) {
  const status = input.status ?? "active";
  const [personal] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${personal!.id}, ${accountId})`;
  await admin`
    insert into organization_memberships (
      account_id, subject_id, role, status, personal_workspace_id, revoked_at
    ) values (
      ${accountId}, ${subjectId}, ${input.role ?? "member"}, ${status}, ${personal!.id},
      ${status === "revoked" ? new Date() : null}
    )`;
}

describe("linking Slack as an organization member, without workspace access", () => {
  async function memberLinkFixture(
    label: string,
    membership: Parameters<typeof organizationMember>[2] | null = {},
  ) {
    const fixture = await preparedFixture(label);
    if (membership)
      await organizationMember(fixture.target.accountId, fixture.subjectId, membership);
    return fixture;
  }

  async function workspaceMemberships(workspaceId: string, subjectId: string) {
    const rows = await admin<{ id: string }[]>`
      select id from workspace_memberships
      where workspace_id = ${workspaceId} and subject_id = ${subjectId}`;
    return rows.map((row) => row.id);
  }

  test("an active member links from the installation's own link, and gains no workspace access", async () => {
    if (!available) return;
    const label = `org-link-${randomUUID().slice(0, 8)}`;
    const fixture = await memberLinkFixture(label);
    const completed = await completeSlackUserLinkAccessIfGranted(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      subjectId: fixture.subjectId,
      identityHome: fixture.target,
      confirmed: { expectedVersion: 1 },
    });
    expect(completed).toMatchObject({ status: "completed", version: 2 });
    expect(
      await getSlackBotUserLink(
        db,
        fixture.target.workspaceId,
        fixture.connection.id,
        `U_${label}`,
      ),
    ).toMatchObject({ subjectId: fixture.subjectId });
    // Linking grants nothing else.
    expect(await workspaceMemberships(fixture.target.workspaceId, fixture.subjectId)).toEqual([]);
    const [audit] = await admin<{ metadata: Record<string, unknown> }[]>`
      select metadata from audit_events
      where target_id = ${fixture.prepared.id} and action = 'slack.user_link.completed'`;
    expect(audit?.metadata).toMatchObject({ via: "organization_membership" });
    // Idempotent.
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        subjectId: fixture.subjectId,
        identityHome: fixture.target,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "completed", version: 2 });
  });

  test("owners and admins are full members too", async () => {
    if (!available) return;
    for (const role of ["owner", "admin"]) {
      const fixture = await memberLinkFixture(`org-${role}-${randomUUID().slice(0, 8)}`, { role });
      expect(
        await completeSlackUserLinkAccessIfGranted(db, {
          workspaceId: fixture.target.workspaceId,
          requestId: fixture.prepared.id,
          subjectId: fixture.subjectId,
          identityHome: fixture.target,
          confirmed: { expectedVersion: 1 },
        }),
      ).toMatchObject({ status: "completed" });
    }
  });

  test("no membership, or one that isn't active, keeps the ordinary access request", async () => {
    if (!available) return;
    for (const membership of [
      null,
      { status: "suspended" as const },
      { status: "revoked" as const },
      { status: "provisioning" as const },
    ]) {
      const label = `org-inactive-${randomUUID().slice(0, 8)}`;
      const fixture = await memberLinkFixture(label, membership);
      expect(
        await completeSlackUserLinkAccessIfGranted(db, {
          workspaceId: fixture.target.workspaceId,
          requestId: fixture.prepared.id,
          subjectId: fixture.subjectId,
          identityHome: fixture.target,
          confirmed: { expectedVersion: 1 },
        }),
      ).toMatchObject({ status: "prepared", version: 1 });
      expect(
        await getSlackBotUserLink(
          db,
          fixture.target.workspaceId,
          fixture.connection.id,
          `U_${label}`,
        ),
      ).toBeNull();
    }
  });

  test("a member of another organization doesn't link here", async () => {
    if (!available) return;
    const label = `org-other-${randomUUID().slice(0, 8)}`;
    const fixture = await memberLinkFixture(label, null);
    const elsewhere = await workspace(`${label}-elsewhere`);
    await organizationMember(elsewhere.accountId, fixture.subjectId);
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        subjectId: fixture.subjectId,
        identityHome: fixture.target,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "prepared" });
  });

  test("a link for a routed workspace, or without the installation's tenancy, stays an access request", async () => {
    if (!available) return;
    const label = `org-routed-${randomUUID().slice(0, 8)}`;
    const home = await workspace(`${label}-home`);
    const connection = await slackConnection(home, label);
    const [routed] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${home.accountId}, ${`Slack access ${label} routed`}) returning id`;
    await admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${routed!.id}, ${home.accountId})`;
    const subjectId = `user:${randomUUID()}`;
    await organizationMember(home.accountId, subjectId);
    const prepared = await prepareSlackUserLinkAccessRequest(db, {
      accountId: home.accountId,
      workspaceId: routed!.id,
      tokenDigest: digest(`signed-${label}`),
      connectionId: connection.id,
      slackTeamId: `T_${label}`,
      slackUserId: `U_${label}`,
      subjectId,
      expiresAt: new Date(Date.now() + 5 * 60_000),
    });
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: routed!.id,
        requestId: prepared.id,
        subjectId,
        identityHome: home,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "prepared" });

    // The poll carries no installation tenancy: it never links on membership alone.
    const own = await memberLinkFixture(`org-poll-${randomUUID().slice(0, 8)}`);
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: own.target.workspaceId,
        requestId: own.prepared.id,
        subjectId: own.subjectId,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "prepared" });
  });

  test("it links only once the person confirms it, at the version they saw", async () => {
    if (!available) return;
    const label = `org-confirm-${randomUUID().slice(0, 8)}`;
    const fixture = await memberLinkFixture(label);
    const scope = {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      subjectId: fixture.subjectId,
      identityHome: fixture.target,
    };
    // Opening a link someone sent is not consent to link their Slack account.
    expect(await completeSlackUserLinkAccessIfGranted(db, scope)).toMatchObject({
      status: "prepared",
      version: 1,
    });
    expect(
      await getSlackBotUserLink(
        db,
        fixture.target.workspaceId,
        fixture.connection.id,
        `U_${label}`,
      ),
    ).toBeNull();
    // It is offered, to that person only.
    expect(await slackUserLinkConfirmationVia(db, scope)).toBe("organization_membership");
    expect(
      await slackUserLinkConfirmationVia(db, {
        ...scope,
        subjectId: `user:${randomUUID()}`,
      }),
    ).toBeNull();
    // A stale confirmation is refused.
    await expect(
      completeSlackUserLinkAccessIfGranted(db, {
        ...scope,
        confirmed: { expectedVersion: 2 },
      }),
    ).rejects.toMatchObject({ code: "version_conflict" });
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        ...scope,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "completed", version: 2 });
    // Once linked, nothing more is offered.
    expect(await slackUserLinkConfirmationVia(db, scope)).toBeNull();

    // Not offered to someone who isn't a member, or after the link expired.
    const outsider = await memberLinkFixture(`org-offer-none-${randomUUID().slice(0, 8)}`, null);
    expect(
      await slackUserLinkConfirmationVia(db, {
        workspaceId: outsider.target.workspaceId,
        requestId: outsider.prepared.id,
        subjectId: outsider.subjectId,
        identityHome: outsider.target,
      }),
    ).toBeNull();
    const late = await memberLinkFixture(`org-offer-late-${randomUUID().slice(0, 8)}`);
    expect(
      await slackUserLinkConfirmationVia(
        db,
        {
          workspaceId: late.target.workspaceId,
          requestId: late.prepared.id,
          subjectId: late.subjectId,
          identityHome: late.target,
        },
        new Date(Date.now() + 60 * 60_000),
      ),
    ).toBeNull();
  });

  test("an identity that is already linked keeps the access request", async () => {
    if (!available) return;
    // A linked person following a request-access link wants workspace access,
    // not a second link: their request must stay requestable.
    const label = `org-linked-${randomUUID().slice(0, 8)}`;
    const fixture = await memberLinkFixture(label);
    await admin`
      insert into slack_bot_user_links (
        account_id, workspace_id, connection_id, slack_team_id, slack_user_id,
        subject_id, linked_by_subject_id
      ) values (
        ${fixture.target.accountId}, ${fixture.target.workspaceId}, ${fixture.connection.id},
        ${`T_${label}`}, ${`U_${label}`}, ${fixture.subjectId}, ${fixture.subjectId}
      )`;
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        subjectId: fixture.subjectId,
        identityHome: fixture.target,
        confirmed: { expectedVersion: 1 },
      }),
    ).toMatchObject({ status: "prepared" });
    const requested = await requestSlackUserLinkWorkspaceAccess(db, {
      workspaceId: fixture.target.workspaceId,
      requestId: fixture.prepared.id,
      actorSubjectId: fixture.subjectId,
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    expect(requested.status).toBe("pending");
    // A pending request waits for an admin, member or not.
    expect(
      await completeSlackUserLinkAccessIfGranted(db, {
        workspaceId: fixture.target.workspaceId,
        requestId: fixture.prepared.id,
        subjectId: fixture.subjectId,
        identityHome: fixture.target,
      }),
    ).toMatchObject({ status: "pending" });
  });

  test("the membership oracle: active full members of that organization only", async () => {
    if (!available) return;
    const { accountId } = await workspace(`oracle-${randomUUID().slice(0, 8)}`);
    const active = `user:${randomUUID()}`;
    const suspended = `user:${randomUUID()}`;
    const external = `external_user:${randomUUID()}`;
    await organizationMember(accountId, active);
    await organizationMember(accountId, suspended, { status: "suspended" });
    await organizationMember(accountId, external);
    expect(await namedSubjectIsActiveOrganizationMember(db, { accountId, subjectId: active })).toBe(
      true,
    );
    expect(
      await namedSubjectIsActiveOrganizationMember(db, { accountId, subjectId: suspended }),
    ).toBe(false);
    // An embedded product's person is not a managed member.
    expect(
      await namedSubjectIsActiveOrganizationMember(db, { accountId, subjectId: external }),
    ).toBe(false);
    expect(
      await namedSubjectIsActiveOrganizationMember(db, {
        accountId,
        subjectId: `user:${randomUUID()}`,
      }),
    ).toBe(false);
    expect(
      await namedSubjectIsActiveOrganizationMember(db, {
        accountId: (await workspace(`oracle-other-${randomUUID().slice(0, 8)}`)).accountId,
        subjectId: active,
      }),
    ).toBe(false);
    expect(
      await namedSubjectIsActiveOrganizationMember(db, {
        accountId,
        subjectId: "slack-agent:00000000-0000-4000-8000-000000000001",
      }),
    ).toBe(false);
  });
});
