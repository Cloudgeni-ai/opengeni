import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  normalizePermission,
  type Permission,
  type SessionAuthorizationOperation,
  type SessionAuthorizationPort,
} from "@opengeni/contracts";
import {
  acceptOrganizationInvitation,
  claimSessionWorkForAttempt,
  createDb,
  createAgent,
  createOrganizationInvitation,
  createSession,
  ensureManagedAccessForUser,
  getSessionForSubject,
  importArchivedSession,
  createFileUpload,
  completeFileUpload,
  settleSessionAttemptInterruptions,
  submitHumanPromptInTransaction,
  withSessionRlsActorContext,
  withWorkspaceSubjectSessionActivityRls,
  SessionAgentRequiresPrivateChatError,
  SessionTenancyConflictError,
  SessionTenancyNotActivatedError,
  transitionSessionVisibility,
  type DbClient,
  nestedPostgresSqlState,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import type { AccessGrantAuthorization } from "../src/access/index";
import { HTTPException } from "hono/http-exception";
import { SessionAuthorizationDeniedError } from "../src/session-authorization";
import { readSessionAttachmentFiles } from "../src/domain/session-file-access";
import {
  forkManagedHumanSession,
  getManagedHumanSessionCreateCapabilities,
  previewManagedHumanSessionVisibilityChange,
  requireManagedHumanPrivateSessionCreate,
  SessionTenancyManagedHumanRequiredError,
  updateManagedHumanSessionVisibility,
} from "../src/application/session-tenancy";
import {
  getOrganizationPrivacySettings,
  OrganizationPrivacyLockedError,
  PersonalWorkspacesOffError,
  requirePersonalWorkspaceOpenToNewWork,
  updateOrganizationPrivacySettings,
} from "../src/application/organization-privacy";
import {
  issueManagedHumanUserResourceGrant,
  listManagedHumanUserResourceAuthorities,
  revokeManagedHumanUserResourceGrant,
} from "../src/application/user-resource-grants";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("core-session-tenancy");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

describe("managed-human session tenancy application service", () => {
  test("imported originals use the normal core attachment read path and forks fail with the typed read-only error", async () => {
    if (!shared || !client) return;
    const userId = crypto.randomUUID();
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Imported attachment owner",
    });
    const grant = access.workspaceGrants[0]!;
    await shared.admin`insert into session_tenancy_activations(account_id,activation_version,inventory_digest,parity_digest,activated_by) values(${grant.accountId},1,${"0".repeat(64)},${"1".repeat(64)},'core-archive')`;
    const owner = { subjectId: grant.subjectId, privateFileOwnerSubjectId: grant.subjectId };
    const imported = await withSessionRlsActorContext(owner, async () => {
      const upload = await createFileUpload(client!.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        privateOwnerSubjectId: grant.subjectId,
        fileId: crypto.randomUUID(),
        filename: "history.png",
        safeFilename: "history.png",
        contentType: "image/png",
        sizeBytes: 3,
        bucket: "test",
        objectKey: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      const file = await completeFileUpload(client!.db, grant.workspaceId, upload.uploadId);
      const result = await importArchivedSession(client!.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        fileOwnerSubjectId: grant.subjectId,
        requireLiveSubject: true,
        createdBy: { kind: "subject", subjectId: grant.subjectId },
        payload: {
          importId: "core-file",
          title: "Imported file",
          createdAt: "2019-01-01T00:00:00Z",
          events: [
            {
              type: "user.message",
              createdAt: "2019-01-01T00:00:00Z",
              payload: { resources: [{ kind: "file", fileId: file.id }] },
            },
          ],
        },
      });
      return { result, file };
    });
    const sessionAuthorization: SessionAuthorizationPort = {
      authorizeSession: async () => ({ allowed: true, relatedSessionAccess: "root" }),
      resolveListScope: async () => ({ kind: "all" }),
    };
    const deps = { db: client.db, bus: new MemoryEventBus(), sessionAuthorization };
    expect(
      (
        await readSessionAttachmentFiles(
          deps,
          { ...grant, subjectId: "user:archive-viewer" },
          imported.result.session.id,
          [imported.file.id],
        )
      ).map((file) => file.id),
    ).toEqual([imported.file.id]);
    await expect(
      forkManagedHumanSession(
        deps,
        {
          grant,
          accountGrant: access.accountGrants[0] ?? null,
          authenticatedSubjectId: grant.subjectId,
          contextIntegrity: true,
          canonicalManagedHumanSession: true,
        },
        grant.workspaceId,
        imported.result.session.id,
        {
          idempotencyKey: "core-no-import-fork",
          visibility: "shared",
          workspaceSharedAcknowledged: false,
        },
      ),
    ).rejects.toMatchObject({ code: "SESSION_IMPORTED_READ_ONLY" });
  });

  test("reports private-create availability to members only after organization enablement", async () => {
    if (!shared || !client) return;
    const userId = `core-private-create-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Private create capability",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no shared workspace grant");
    const deps = { db: client.db, settings: testSettings() };
    const canonical = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;

    await expect(
      getManagedHumanSessionCreateCapabilities(
        deps,
        {
          ...canonical,
          grant: {
            ...grant,
            permissions: grant.permissions.filter(
              (permission) => permission !== "sessions:create" && permission !== "workspace:admin",
            ),
          },
        },
        grant.workspaceId,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // No activation receipt and no setting row (0611): Only me defaults on.
    await expect(
      getManagedHumanSessionCreateCapabilities(deps, canonical, grant.workspaceId),
    ).resolves.toEqual({
      activated: true,
      canCreatePrivate: true,
      reason: "available",
      defaultVisibility: "workspace",
    });
    // An explicit owner/admin disable is the only thing that turns it off.
    const [membership] = await shared.admin<{ id: string }[]>`
      select id from organization_memberships
      where account_id = ${grant.accountId} and subject_id = ${subjectId}`;
    if (!membership) throw new Error("organization membership missing");
    await shared.admin`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${grant.accountId}, false, 1, ${membership.id})`;
    await expect(
      getManagedHumanSessionCreateCapabilities(deps, canonical, grant.workspaceId),
    ).resolves.toEqual({
      activated: false,
      canCreatePrivate: false,
      reason: "not_activated",
      defaultVisibility: "workspace",
    });
    await shared.admin`
      update organization_private_session_settings set enabled = true, version = 2
      where account_id = ${grant.accountId}`;
    await shared.admin`
      update organization_memberships set role = 'member' where id = ${membership.id}`;
    await expect(
      getManagedHumanSessionCreateCapabilities(deps, canonical, grant.workspaceId),
    ).resolves.toEqual({
      activated: true,
      canCreatePrivate: true,
      reason: "available",
      defaultVisibility: "workspace",
    });
    // A canonical managed human without an ACTIVE organization membership is a
    // capability answer (not private-ready), never an unmapped database error.
    await shared.admin`
      update organization_memberships set status = 'suspended' where id = ${membership.id}`;
    try {
      await expect(
        getManagedHumanSessionCreateCapabilities(deps, canonical, grant.workspaceId),
      ).resolves.toEqual({
        activated: false,
        canCreatePrivate: false,
        reason: "not_activated",
        defaultVisibility: "workspace",
      });
    } finally {
      await shared.admin`
        update organization_memberships set status = 'active' where id = ${membership.id}`;
    }

    await expect(
      getManagedHumanSessionCreateCapabilities(
        deps,
        { ...canonical, canonicalManagedHumanSession: false },
        grant.workspaceId,
      ),
    ).resolves.toEqual({
      activated: false,
      canCreatePrivate: false,
      reason: "managed_session_required",
      defaultVisibility: "workspace",
    });
  }, 180_000);

  test("new chats start with the organization's default audience, within the deployment's limits", async () => {
    if (!shared || !client) return;
    const userId = `core-privacy-defaults-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Privacy defaults",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no shared workspace grant");
    const canonical = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;
    const deps = (overrides: Parameters<typeof testSettings>[0] = {}) => ({
      db: client!.db,
      settings: testSettings(overrides),
    });
    const capabilities = async (overrides: Parameters<typeof testSettings>[0] = {}) =>
      await getManagedHumanSessionCreateCapabilities(deps(overrides), canonical, grant.workspaceId);

    // The organization's owner picks Only me as the default.
    expect(await capabilities()).toMatchObject({ defaultVisibility: "workspace" });
    const chosen = await updateOrganizationPrivacySettings(deps(), {
      organizationId: grant.accountId,
      actorSubjectId: subjectId,
      request: { defaultVisibility: "private" },
    });
    expect(chosen).toMatchObject({
      defaultVisibility: "private",
      adminsSeePrivateSchedules: true,
      limits: {
        onlyMeAllowed: true,
        defaultVisibilityLocked: false,
        adminsSeePrivateSchedulesLocked: false,
      },
    });
    expect(await capabilities()).toEqual({
      activated: true,
      canCreatePrivate: true,
      reason: "available",
      defaultVisibility: "private",
    });

    // A deployment that requires Workspace as the default wins, and refuses
    // the organization choosing Only me again.
    expect(await capabilities({ privacyWorkspaceDefaultRequired: true })).toMatchObject({
      canCreatePrivate: true,
      defaultVisibility: "workspace",
    });
    await expect(
      updateOrganizationPrivacySettings(deps({ privacyWorkspaceDefaultRequired: true }), {
        organizationId: grant.accountId,
        actorSubjectId: subjectId,
        request: { defaultVisibility: "private" },
      }),
    ).rejects.toBeInstanceOf(OrganizationPrivacyLockedError);

    // A deployment that turns Only me off: no Only me chats in shared
    // workspaces, whatever the organization chose.
    expect(await capabilities({ privacyOnlyMeAllowed: false })).toEqual({
      activated: false,
      canCreatePrivate: false,
      reason: "not_activated",
      defaultVisibility: "workspace",
    });
    await expect(
      requireManagedHumanPrivateSessionCreate(
        deps({ privacyOnlyMeAllowed: false }),
        canonical,
        grant.workspaceId,
      ),
    ).rejects.toBeInstanceOf(SessionTenancyNotActivatedError);
    await expect(
      requireManagedHumanPrivateSessionCreate(deps(), canonical, grant.workspaceId),
    ).resolves.toBeUndefined();
    // Their Personal workspace is theirs alone, so it is unaffected.
    const personal = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (personal) {
      await expect(
        requireManagedHumanPrivateSessionCreate(
          deps({ privacyOnlyMeAllowed: false }),
          { ...canonical, grant: personal },
          personal.workspaceId,
        ),
      ).resolves.toBeUndefined();
    }

    // Admins can be kept from seeing Only me schedules, unless the deployment
    // requires it.
    expect(
      await updateOrganizationPrivacySettings(deps(), {
        organizationId: grant.accountId,
        actorSubjectId: subjectId,
        request: { adminsSeePrivateSchedules: false },
      }),
    ).toMatchObject({ defaultVisibility: "private", adminsSeePrivateSchedules: false });
    expect(
      await getOrganizationPrivacySettings(
        deps({ privacyAdminScheduleSummariesRequired: true }),
        grant.accountId,
      ),
    ).toMatchObject({
      adminsSeePrivateSchedules: true,
      limits: { adminsSeePrivateSchedulesLocked: true },
    });
    await expect(
      updateOrganizationPrivacySettings(deps({ privacyAdminScheduleSummariesRequired: true }), {
        organizationId: grant.accountId,
        actorSubjectId: subjectId,
        request: { adminsSeePrivateSchedules: false },
      }),
    ).rejects.toBeInstanceOf(OrganizationPrivacyLockedError);

    // Only an owner or admin changes them.
    const [membership] = await shared.admin<{ id: string }[]>`
      select id from organization_memberships
      where account_id = ${grant.accountId} and subject_id = ${subjectId}`;
    await shared.admin`update organization_memberships set role = 'member' where id = ${membership!.id}`;
    const denied = await updateOrganizationPrivacySettings(deps(), {
      organizationId: grant.accountId,
      actorSubjectId: subjectId,
      request: { defaultVisibility: "workspace" },
    }).catch((error: unknown) => error);
    expect(nestedPostgresSqlState(denied)).toBe("42501");
    expect(await getOrganizationPrivacySettings(deps(), grant.accountId)).toMatchObject({
      defaultVisibility: "private",
    });
  }, 180_000);

  test("with Personal workspaces off, nobody starts new chats or schedules in one", async () => {
    if (!shared || !client) return;
    const userId = `core-personal-off-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Personal off",
    });
    const accountId = access.defaultAccountId!;
    const sharedWorkspaceId = access.defaultWorkspaceId!;
    const personalWorkspaceId = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== sharedWorkspaceId,
    )!.workspaceId;
    const deps = { db: client.db, settings: testSettings() };
    const open = (workspaceId: string) =>
      requirePersonalWorkspaceOpenToNewWork(deps, { accountId, workspaceId });

    expect(await getOrganizationPrivacySettings(deps, accountId)).toMatchObject({
      personalWorkspaces: true,
    });
    await expect(open(personalWorkspaceId)).resolves.toBeUndefined();

    expect(
      await updateOrganizationPrivacySettings(deps, {
        organizationId: accountId,
        actorSubjectId: subjectId,
        request: { personalWorkspaces: false },
      }),
    ).toMatchObject({ personalWorkspaces: false, defaultVisibility: "workspace" });
    const refused = await open(personalWorkspaceId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PersonalWorkspacesOffError);
    expect((refused as PersonalWorkspacesOffError).code).toBe("personal_workspaces_off");
    // Shared workspaces are where the work goes now.
    await expect(open(sharedWorkspaceId)).resolves.toBeUndefined();

    await updateOrganizationPrivacySettings(deps, {
      organizationId: accountId,
      actorSubjectId: subjectId,
      request: { personalWorkspaces: true },
    });
    await expect(open(personalWorkspaceId)).resolves.toBeUndefined();
  }, 180_000);

  test("the Personal workspace limit takes the usage-allowance switch to set, never to remove", async () => {
    if (!shared || !client) return;
    const userId = `core-personal-limit-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Personal limit",
    });
    const accountId = access.defaultAccountId!;
    const change = (usageAllowancesEnabled: boolean, credits: number | null) =>
      updateOrganizationPrivacySettings(
        { db: client!.db, settings: { ...testSettings(), usageAllowancesEnabled } },
        {
          organizationId: accountId,
          actorSubjectId: subjectId,
          request: { personalWorkspaceMonthlyCredits: credits },
        },
      );

    expect(
      await getOrganizationPrivacySettings({ db: client.db, settings: testSettings() }, accountId),
    ).toMatchObject({ personalWorkspaceMonthlyCredits: null });
    await expect(change(false, 50_000_000)).rejects.toBeInstanceOf(OrganizationPrivacyLockedError);
    expect(await change(true, 50_000_000)).toMatchObject({
      personalWorkspaceMonthlyCredits: 50_000_000,
      personalWorkspaces: true,
    });
    expect(await change(false, null)).toMatchObject({ personalWorkspaceMonthlyCredits: null });
  }, 180_000);

  test("counting usage not paid with credits takes the usage-allowance switch to turn on, never off", async () => {
    if (!shared || !client) return;
    const userId = `core-personal-unbilled-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Personal unbilled",
    });
    const accountId = access.defaultAccountId!;
    const change = (usageAllowancesEnabled: boolean, mode: "ignore" | "list_price") =>
      updateOrganizationPrivacySettings(
        { db: client!.db, settings: { ...testSettings(), usageAllowancesEnabled } },
        {
          organizationId: accountId,
          actorSubjectId: subjectId,
          request: { personalWorkspaceUnbilledUsage: mode },
        },
      );

    expect(
      await getOrganizationPrivacySettings({ db: client.db, settings: testSettings() }, accountId),
    ).toMatchObject({ personalWorkspaceUnbilledUsage: "ignore" });
    await expect(change(false, "list_price")).rejects.toBeInstanceOf(
      OrganizationPrivacyLockedError,
    );
    expect(await change(true, "list_price")).toMatchObject({
      personalWorkspaceUnbilledUsage: "list_price",
      personalWorkspaceMonthlyCredits: null,
    });
    expect(await change(false, "ignore")).toMatchObject({
      personalWorkspaceUnbilledUsage: "ignore",
    });
  }, 180_000);

  test("serves personal-resource discovery for a receipt-less organization; unknown authorities deny", async () => {
    if (!shared || !client) return;
    const userId = `core-personal-discovery-inactive-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Inactive personal-resource discovery",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no shared workspace grant");
    const authorization = {
      grant: {
        ...grant,
        permissions: [...new Set([...grant.permissions, "rigs:use", "sessions:create"])],
      },
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;
    const deps = {
      db: client.db,
      sessionAuthorization: {
        authorizeSession: async () => {
          throw new Error("host authorization must not run for an unknown authority");
        },
        resolveListScope: async () => ({ kind: "all" as const }),
      },
    };

    await expect(
      listManagedHumanUserResourceAuthorities(
        deps,
        { ...authorization, canonicalManagedHumanSession: false },
        grant.workspaceId,
        { resourceKind: "rig", limit: 100 },
      ),
    ).rejects.toBeInstanceOf(SessionTenancyManagedHumanRequiredError);
    await expect(
      listManagedHumanUserResourceAuthorities(
        deps,
        {
          ...authorization,
          grant: {
            ...authorization.grant,
            permissions: authorization.grant.permissions.filter(
              (permission) => permission !== "rigs:use" && permission !== "workspace:admin",
            ),
          },
        },
        grant.workspaceId,
        { resourceKind: "rig", limit: 100 },
      ),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<HTTPException>);
    await expect(
      listManagedHumanUserResourceAuthorities(deps, authorization, grant.workspaceId, {
        resourceKind: "rig",
        limit: 100,
      }),
    ).resolves.toEqual({ authorities: [], nextCursor: null });
    let issueFailure: unknown;
    try {
      await issueManagedHumanUserResourceGrant(
        deps,
        authorization,
        grant.workspaceId,
        crypto.randomUUID(),
        {
          scope: "user",
          resourceKind: "rig",
          mode: "always",
          context: "user_private",
          workspaceSharedAcknowledged: false,
        },
      );
    } catch (error) {
      issueFailure = error;
    }
    // The database authority check (not an activation gate) denies it.
    expect(issueFailure).not.toBeInstanceOf(SessionTenancyNotActivatedError);
    expect(nestedPostgresSqlState(issueFailure)).toBe("42501");
    await expect(
      revokeManagedHumanUserResourceGrant(
        deps,
        authorization,
        grant.workspaceId,
        crypto.randomUUID(),
      ),
    ).rejects.not.toBeInstanceOf(SessionTenancyNotActivatedError);
  }, 180_000);

  test("personal-resource gates accept canonical or historical secret grants without rewriting either", async () => {
    if (!shared || !client) return;
    const userId = `core-personal-secret-grants-${crypto.randomUUID()}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Personal secret grants",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no personal workspace grant");
    const deps = { db: client.db };
    const permissionSets: Permission[][] = [
      ["secrets:list", "secrets:use", "sessions:create"],
      ["variable-sets:list", "variable-sets:attach", "variable-sets:use", "sessions:create"],
    ];
    for (const permissions of permissionSets) {
      Object.freeze(permissions);
      const before = JSON.stringify(permissions);
      const authorization = {
        grant: { ...grant, permissions, permissionMode: "explicit" },
        accountGrant: access.accountGrants[0] ?? null,
        authenticatedSubjectId: grant.subjectId,
        contextIntegrity: true,
        canonicalManagedHumanSession: true,
      } satisfies AccessGrantAuthorization;
      await expect(
        listManagedHumanUserResourceAuthorities(deps, authorization, grant.workspaceId, {
          resourceKind: "variable_set",
          limit: 100,
        }),
      ).resolves.toEqual({ authorities: [], nextCursor: null });
      const issue = (input: AccessGrantAuthorization) =>
        issueManagedHumanUserResourceGrant(deps, input, grant.workspaceId, crypto.randomUUID(), {
          scope: "user",
          resourceKind: "variable_set",
          mode: "always",
          context: "user_private",
          workspaceSharedAcknowledged: false,
        });
      // Full permission is not resource authority: an unknown target still
      // fails the database's exact owner/authority check.
      const failure = await issue(authorization).catch((error: unknown) => error);
      expect(nestedPostgresSqlState(failure)).toBe("42501");
      for (const missing of ["secrets:list", "secrets:use", "sessions:create"] as const) {
        await expect(
          issue({
            ...authorization,
            grant: {
              ...authorization.grant,
              permissions: permissions.filter(
                (permission) => normalizePermission(permission) !== missing,
              ),
            },
          }),
        ).rejects.toMatchObject({ status: 403, permission: missing });
      }
      expect(JSON.stringify(permissions)).toBe(before);
    }
  }, 180_000);

  test("lists, issues, reissues expired identities, and route-fences revocation", async () => {
    if (!shared || !client) return;
    const userId = `core-personal-grants-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Core personal grants",
    });
    const personalGrant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!personalGrant) throw new Error("managed human has no personal workspace grant");
    await shared.admin`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (
        ${personalGrant.accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'grant-test'
      )`;
    const [membership] = await shared.admin<{ id: string }[]>`
      select id from organization_memberships
      where account_id = ${personalGrant.accountId} and subject_id = ${subjectId}`;
    if (!membership) throw new Error("managed human membership missing");
    const authorityIds = [crypto.randomUUID(), crypto.randomUUID()];
    const resourceIds = [crypto.randomUUID(), crypto.randomUUID()];
    for (let index = 0; index < authorityIds.length; index += 1) {
      await shared.admin`
        insert into organization_user_resource_authorities (
          id, account_id, organization_membership_id, resource_kind, resource_id,
          origin_workspace_id, generation, status, created_at
        ) values (
          ${authorityIds[index]}, ${personalGrant.accountId}, ${membership.id}, 'rig',
          ${resourceIds[index]}, ${personalGrant.workspaceId}, 1, 'active',
          clock_timestamp() + (${index}::text || ' milliseconds')::interval
        )`;
    }
    const authorization = {
      grant: {
        ...personalGrant,
        permissions: [...new Set([...personalGrant.permissions, "rigs:use", "sessions:control"])],
      },
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;
    const session = await createSession(client.db, {
      accountId: personalGrant.accountId,
      workspaceId: personalGrant.workspaceId,
      initialMessage: "grant target",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const grantOperations: SessionAuthorizationOperation[] = [];
    const deps = {
      db: client.db,
      sessionAuthorization: {
        authorizeSession: async (input) => {
          grantOperations.push(input.operation);
          return { allowed: true as const, relatedSessionAccess: "root" as const };
        },
        resolveListScope: async () => ({ kind: "all" as const }),
      },
    };

    const firstPage = await listManagedHumanUserResourceAuthorities(
      deps,
      authorization,
      personalGrant.workspaceId,
      { resourceKind: "rig", limit: 1 },
    );
    expect(firstPage.authorities).toHaveLength(1);
    expect(firstPage.nextCursor).toBe(firstPage.authorities[0]?.authorityId ?? null);
    const secondPage = await listManagedHumanUserResourceAuthorities(
      deps,
      authorization,
      personalGrant.workspaceId,
      { resourceKind: "rig", cursor: firstPage.nextCursor ?? undefined, limit: 1 },
    );
    expect(secondPage.authorities).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();

    const issued = await issueManagedHumanUserResourceGrant(
      deps,
      authorization,
      personalGrant.workspaceId,
      authorityIds[0]!,
      {
        scope: "user",
        resourceKind: "rig",
        mode: "session",
        context: "workspace_shared",
        sessionId: session.id,
        expectedAuthorityEpoch: 1,
        workspaceSharedAcknowledged: true,
      },
    );
    expect(issued).toMatchObject({
      action: "rig.use",
      authorityEpoch: 1,
      mode: "session",
      status: "active",
      delegation: {
        authorityId: authorityIds[0],
        organizationId: personalGrant.accountId,
        workspaceId: personalGrant.workspaceId,
        sessionId: session.id,
        authorityEpoch: 1,
        authorityGeneration: 1,
        grantGeneration: 1,
      },
    });
    expect(grantOperations).toEqual(["session.personal_resource.grant"]);
    await shared.admin`
      update organization_user_resource_grants
      set expires_at = clock_timestamp() - interval '1 second'
      where id = ${issued.grantId}`;
    const reissued = await issueManagedHumanUserResourceGrant(
      deps,
      authorization,
      personalGrant.workspaceId,
      authorityIds[0]!,
      {
        scope: "user",
        resourceKind: "rig",
        mode: "session",
        context: "workspace_shared",
        sessionId: session.id,
        expectedAuthorityEpoch: 1,
        workspaceSharedAcknowledged: true,
      },
    );
    expect(reissued).toMatchObject({ status: "active", action: "rig.use" });
    expect(reissued.grantId).not.toBe(issued.grantId);
    await expect(
      issueManagedHumanUserResourceGrant(
        deps,
        authorization,
        personalGrant.workspaceId,
        authorityIds[1]!,
        {
          scope: "user",
          resourceKind: "rig",
          mode: "session",
          context: "workspace_shared",
          sessionId: crypto.randomUUID(),
          expectedAuthorityEpoch: 1,
          workspaceSharedAcknowledged: true,
        },
      ),
    ).rejects.toBeInstanceOf(SessionAuthorizationDeniedError);
    expect(grantOperations).toEqual([
      "session.personal_resource.grant",
      "session.personal_resource.grant",
    ]);

    const revoked = await revokeManagedHumanUserResourceGrant(
      deps,
      authorization,
      personalGrant.workspaceId,
      reissued.grantId,
    );
    expect(revoked).toMatchObject({ grantId: reissued.grantId, status: "revoked", generation: 2 });
    const replay = await revokeManagedHumanUserResourceGrant(
      deps,
      authorization,
      personalGrant.workspaceId,
      reissued.grantId,
    );
    expect(replay).toEqual(revoked);

    const otherWorkspaceGrant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
    );
    if (!otherWorkspaceGrant) throw new Error("managed human has no shared workspace grant");
    const otherAuthorization = { ...authorization, grant: otherWorkspaceGrant };
    await expect(
      revokeManagedHumanUserResourceGrant(
        deps,
        otherAuthorization,
        otherWorkspaceGrant.workspaceId,
        reissued.grantId,
      ),
    ).rejects.toBeDefined();
  }, 180_000);

  test("authorizes, mutates, publishes the exact durable events, and replays without a wake", async () => {
    if (!shared || !client) return;
    const userId = `core-session-tenancy-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Core session tenancy",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no personal workspace grant");
    await shared.admin`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (
        ${grant.accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'core-test'
      )`;
    // Migration 0336 applies the same organization owner/admin product decision
    // to a private fork destination in a shared workspace that migration 0323
    // applies to a private create. This organization has enabled it.
    await shared.admin`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${grant.accountId}, true, 1, null)
      on conflict (account_id) do update set enabled = true`;
    const source = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "fork me",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const authorization: AccessGrantAuthorization = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    };
    const operations: SessionAuthorizationOperation[] = [];
    const sessionAuthorization: SessionAuthorizationPort = {
      authorizeSession: async (input) => {
        operations.push(input.operation);
        return { allowed: true, relatedSessionAccess: "root" };
      },
      resolveListScope: async () => ({ kind: "all" }),
    };
    const bus = new MemoryEventBus();
    const deps = { db: client.db, bus, sessionAuthorization, settings: testSettings() };

    const changed = await updateManagedHumanSessionVisibility(
      deps,
      authorization,
      grant.workspaceId,
      source.id,
      {
        visibility: "private",
        expectedAuthorityEpoch: 1,
        idempotencyKey: "visibility-core-1",
      },
    );
    expect(changed).toMatchObject({
      visibility: "private",
      authorityEpoch: 2,
      changed: true,
      replay: false,
    });
    expect(bus.published[0]?.[0]).toMatchObject({
      id: changed.eventId,
      sessionId: source.id,
      sequence: changed.eventSequence,
      type: "session.visibility.changed",
    });

    const forked = await forkManagedHumanSession(
      deps,
      authorization,
      grant.workspaceId,
      source.id,
      {
        idempotencyKey: "fork-core-1",
        visibility: "workspace",
        workspaceSharedAcknowledged: true,
      },
    );
    expect(forked).toMatchObject({ visibility: "workspace", authorityEpoch: 1, replay: false });
    expect(bus.published[1]?.[0]).toMatchObject({
      id: forked.eventId,
      sessionId: forked.sessionId,
      sequence: 1,
      type: "session.created",
    });

    const replay = await forkManagedHumanSession(
      deps,
      authorization,
      grant.workspaceId,
      source.id,
      {
        idempotencyKey: "fork-core-1",
        visibility: "workspace",
        workspaceSharedAcknowledged: true,
      },
    );
    expect(replay).toMatchObject({
      replay: true,
      sessionId: forked.sessionId,
      eventId: forked.eventId,
    });
    expect(bus.published[2]?.[0]?.id).toBe(forked.eventId);
    expect(operations).toEqual(["session.visibility.write", "session.fork.create"]);

    const destination = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      forked.sessionId,
      subjectId,
    );
    expect(destination?.tenancy).toMatchObject({
      visibility: "workspace",
      authorityEpoch: 1,
      ownedByCurrentUser: true,
      fork: { sourceVisibility: "private", sourceAuthorityEpoch: 2 },
    });
  }, 180_000);

  test("a fork cannot copy a session onto a sandbox backend the deployment does not serve", async () => {
    if (!shared || !client) return;
    const userId = `core-session-fork-backend-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Core fork backend",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no personal workspace grant");
    await shared.admin`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (
        ${grant.accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'core-test'
      )`;
    // A row on the host backend, as main used to accept on any deployment.
    const source = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "fork me onto the host",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    const authorization: AccessGrantAuthorization = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    };
    const sessionAuthorization: SessionAuthorizationPort = {
      authorizeSession: async () => ({ allowed: true, relatedSessionAccess: "root" }),
      resolveListScope: async () => ({ kind: "all" }),
    };
    const request = {
      idempotencyKey: `fork-backend-${crypto.randomUUID()}`,
      visibility: "workspace" as const,
      workspaceSharedAcknowledged: true,
    };
    const cloud = testSettings({
      sandboxBackend: "modal",
      modalTokenId: "test-modal-token-id",
      modalTokenSecret: "test-modal-token-secret",
    });
    const countSessions = async () => {
      const [row] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count from sessions where workspace_id = ${grant.workspaceId}`;
      return row?.count ?? 0;
    };
    const before = await countSessions();
    await expect(
      forkManagedHumanSession(
        { db: client.db, bus: new MemoryEventBus(), sessionAuthorization, settings: cloud },
        authorization,
        grant.workspaceId,
        source.id,
        request,
      ),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('sandboxBackend "local" is not available'),
    });
    expect(await countSessions()).toBe(before);
    // Where the backend is the deployment default, forking is unchanged.
    const forked = await forkManagedHumanSession(
      {
        db: client.db,
        bus: new MemoryEventBus(),
        sessionAuthorization,
        settings: testSettings({ sandboxBackend: "local" }),
      },
      authorization,
      grant.workspaceId,
      source.id,
      request,
    );
    expect(forked).toMatchObject({ replay: false });
    expect(await countSessions()).toBe(before + 1);
    // A chat stored on the removed OpenSandbox backend forks where it runs now:
    // on the deployment's backend.
    const legacy = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "fork me off OpenSandbox",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "opensandbox",
    });
    const legacyFork = await forkManagedHumanSession(
      { db: client.db, bus: new MemoryEventBus(), sessionAuthorization, settings: cloud },
      authorization,
      grant.workspaceId,
      legacy.id,
      { ...request, idempotencyKey: `fork-legacy-${crypto.randomUUID()}` },
    );
    expect(legacyFork).toMatchObject({ replay: false });
    expect(await countSessions()).toBe(before + 3);
  }, 180_000);

  test("a chat with an Only me agent cannot be shared", async () => {
    if (!shared || !client) return;
    const userId = `core-session-agent-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Only me agent owner",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no personal workspace grant");
    await shared.admin`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (
        ${grant.accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'core-test'
      )`;
    await shared.admin`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${grant.accountId}, true, 1, null)
      on conflict (account_id) do update set enabled = true`;
    const { agent } = await createAgent(
      client.db,
      { accountId: grant.accountId, workspaceId: grant.workspaceId },
      {
        visibility: "private",
        ownerSubjectId: subjectId,
        name: "Diary",
        description: "",
        avatar: null,
        instructions: "Keep it private.",
        firstMessage: "",
        memoryEnabled: false,
        origin: "app",
        sourceSessionId: null,
        createdBySubjectId: subjectId,
      },
    );
    const chat = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "Dear diary",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      subjectId,
      visibility: "user_private",
      agent: { id: agent.id },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const authorization: AccessGrantAuthorization = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    };
    const sessionAuthorization: SessionAuthorizationPort = {
      authorizeSession: async () => ({ allowed: true, relatedSessionAccess: "root" }),
      resolveListScope: async () => ({ kind: "all" }),
    };
    const deps = {
      db: client.db,
      bus: new MemoryEventBus(),
      sessionAuthorization,
      settings: testSettings(),
    };
    await expect(
      updateManagedHumanSessionVisibility(deps, authorization, grant.workspaceId, chat.id, {
        visibility: "workspace",
        expectedAuthorityEpoch: 1,
        idempotencyKey: "agent-chat-share-1",
      }),
    ).rejects.toBeInstanceOf(SessionAgentRequiresPrivateChatError);
    const [row] = await shared.admin<{ visibility: string; agent_id: string }[]>`
      select visibility, agent_id::text from sessions where id = ${chat.id}`;
    expect(row).toEqual({ visibility: "user_private", agent_id: agent.id });
  }, 180_000);

  test("make private anyway stops a running response and drops another member's authority in one call", async () => {
    if (!shared || !client) return;
    const db = client.db;
    const userId = `core-private-anyway-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: "Make private anyway",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no personal workspace grant");
    await shared.admin`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${grant.accountId}, true, 1, null)
      on conflict (account_id) do update set enabled = true`;
    const session = await createSession(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const submit = async (text: string) =>
      await withWorkspaceSubjectSessionActivityRls(db, grant.workspaceId, subjectId, (scoped) =>
        scoped.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof scoped, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text,
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
      );
    const running = await submit("running right now");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, grant.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed" || claimed.turn.id !== running.turnId) {
      throw new Error("turn was not claimed");
    }
    await submit("queued behind it");
    // Another member's authority in the chat: a pending update carrying their
    // delegation and their personal subscription account chosen for the chat.
    const otherSubjectId = `user:core-private-anyway-member-${crypto.randomUUID()}`;
    const foreignUpdateId = crypto.randomUUID();
    const foreignConnectionId = crypto.randomUUID();
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role=replica`;
      await tx`insert into session_system_updates
        (id, account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key,
         summary, payload, lineage, personal_connection_delegations,
         xai_provider_account_authority_snapshot)
        values (${foreignUpdateId}, ${grant.accountId}, ${grant.workspaceId}, ${session.id},
          'session_wait_timeout', 'info', ${foreignUpdateId}, ${foreignUpdateId}, 'Wait ended',
          ${tx.json({ type: "session_wait_timeout", deadlineAt: new Date().toISOString() })},
          ${tx.json({ connectionAuthoritySubjectId: otherSubjectId })},
          ${tx.json([
            {
              kind: "oauth2",
              serverId: `account-${foreignConnectionId}`,
              connectionId: foreignConnectionId,
              connectionType: "mcp",
              ownerSubjectId: otherSubjectId,
              providerDomain: "mcp.example.test",
              canonicalServerId: "example-mcp",
            },
          ])},
          ${tx.json({ version: 1, scope: "workspace" })})`;
      await tx`insert into subscription_connections (
          id, account_id, provider, credential_encrypted, ownership, scope_kind,
          owner_organization_membership_id, owner_subject_id, authority_id,
          authority_resource_kind, authority_generation, provider_account_id
        ) values (
          ${foreignConnectionId}::uuid, ${grant.accountId}::uuid, 'codex', 'sealed', 'personal',
          'people', ${crypto.randomUUID()}::uuid, ${otherSubjectId}, ${crypto.randomUUID()}::uuid,
          'subscription_connection', 1, ${`chatgpt-${foreignConnectionId}`}
        )`;
      await tx`insert into subscription_session_bindings (
          account_id, workspace_id, session_id, provider, connection_id, model_id, choice,
          last_switch_reason
        ) values (
          ${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${session.id}::uuid, 'codex',
          ${foreignConnectionId}::uuid, 'gpt-test', 'explicit', 'explicit_choice'
        )`;
    });

    const authorization: AccessGrantAuthorization = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    };
    const sessionAuthorization: SessionAuthorizationPort = {
      authorizeSession: async () => ({ allowed: true, relatedSessionAccess: "root" }),
      resolveListScope: async () => ({ kind: "all" }),
    };
    // The fake worker: an interruption wake makes it settle the attempt the
    // way the real worker does when it observes the interruption.
    const wakes: Array<{ interruptionRequested?: boolean }> = [];
    const workflowClient = {
      wakeSessionWorkflow: async (input: { interruptionRequested?: boolean }) => {
        wakes.push(input);
        if (input.interruptionRequested) {
          await settleSessionAttemptInterruptions(db, grant.workspaceId, session.id, attemptId);
        }
      },
    };
    const bus = new MemoryEventBus();
    const deps = { db, bus, sessionAuthorization, settings: testSettings(), workflowClient };

    expect(
      await previewManagedHumanSessionVisibilityChange(
        deps,
        authorization,
        grant.workspaceId,
        session.id,
        "private",
      ),
    ).toEqual({
      visibility: "workspace",
      targetVisibility: "private",
      authorityEpoch: 1,
      work: {
        runningTurnCount: 1,
        queuedTurnCount: 1,
        activeGoal: false,
        liveVoice: false,
        otherPeoplePendingUpdateCount: 1,
        otherPeopleAccountChoiceCount: 1,
      },
      blocker: null,
    });
    const request = {
      visibility: "private" as const,
      expectedAuthorityEpoch: 1,
      idempotencyKey: `private-anyway-${crypto.randomUUID()}`,
    };
    await expect(
      updateManagedHumanSessionVisibility(
        deps,
        authorization,
        grant.workspaceId,
        session.id,
        request,
      ),
    ).rejects.toMatchObject({ reason: "active_work", liveAttemptCount: 1 });
    expect(wakes).toEqual([]);

    const changed = await updateManagedHumanSessionVisibility(
      deps,
      authorization,
      grant.workspaceId,
      session.id,
      { ...request, stopActiveWork: true },
    );
    expect(changed).toMatchObject({ visibility: "private", authorityEpoch: 2, changed: true });
    expect(wakes.some((wake) => wake.interruptionRequested === true)).toBe(true);
    const turns = await shared.admin<Array<{ status: string; cancelReason: string | null }>>`
      select status, cancel_reason as "cancelReason" from session_turns
      where session_id = ${session.id} order by position`;
    expect(turns).toEqual([
      { status: "cancelled", cancelReason: "authority_changed" },
      { status: "cancelled", cancelReason: "authority_changed" },
    ]);
    const published = bus.published.flat().map((event) => event.type);
    expect(published).toContain("turn.cancelled");
    expect(published.at(-1)).toBe("session.visibility.changed");
    // Nothing of the other member's is usable from the private chat.
    const [foreignUpdate] = await shared.admin<Array<{ state: string }>>`
      select state from session_system_updates where id = ${foreignUpdateId}`;
    expect(foreignUpdate?.state).toBe("cancelled");
    expect(
      await shared.admin`select 1 from subscription_session_bindings where session_id = ${session.id}`,
    ).toHaveLength(0);
    expect(
      await previewManagedHumanSessionVisibilityChange(
        deps,
        authorization,
        grant.workspaceId,
        session.id,
        "private",
      ),
    ).toMatchObject({
      visibility: "private",
      work: { runningTurnCount: 0, queuedTurnCount: 0, activeGoal: false },
    });
  }, 180_000);

  test("replays an exact applied fork after the shared source becomes private", async () => {
    if (!shared || !client) return;
    const ownerUserId = `core-fork-replay-owner-${crypto.randomUUID()}`;
    const memberUserId = `core-fork-replay-member-${crypto.randomUUID()}`;
    const ownerSubjectId = `user:${ownerUserId}`;
    const memberSubjectId = `user:${memberUserId}`;
    const ownerAccess = await ensureManagedAccessForUser(client.db, {
      userId: ownerUserId,
      email: `${ownerUserId}@example.test`,
      name: "Fork replay source owner",
    });
    await ensureManagedAccessForUser(client.db, {
      userId: memberUserId,
      email: `${memberUserId}@example.test`,
      name: "Fork replay member",
    });
    const ownerWorkspaceGrant = ownerAccess.workspaceGrants.find(
      (candidate) => candidate.workspaceId === ownerAccess.defaultWorkspaceId,
    );
    if (!ownerWorkspaceGrant) throw new Error("source owner has no shared workspace grant");

    const invitation = await createOrganizationInvitation(client.db, {
      organizationId: ownerWorkspaceGrant.accountId,
      actorSubjectId: ownerSubjectId,
      operationId: crypto.randomUUID(),
      targetSubjectId: memberSubjectId,
      targetEmail: `${memberUserId}@example.test`,
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptOrganizationInvitation(client.db, {
      organizationId: ownerWorkspaceGrant.accountId,
      actorSubjectId: memberSubjectId,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    await shared.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, role, permissions
      ) values (
        ${ownerWorkspaceGrant.accountId}, ${ownerWorkspaceGrant.workspaceId},
        ${memberSubjectId}, 'member',
        '["sessions:read","sessions:create","sessions:control"]'::jsonb
      )`;
    const memberAccess = await ensureManagedAccessForUser(client.db, {
      userId: memberUserId,
      email: `${memberUserId}@example.test`,
      name: "Fork replay member",
    });
    const memberGrant = memberAccess.workspaceGrants.find(
      (candidate) =>
        candidate.accountId === ownerWorkspaceGrant.accountId &&
        candidate.workspaceId === ownerWorkspaceGrant.workspaceId,
    );
    if (!memberGrant) throw new Error("member has no shared workspace grant");
    await shared.admin`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (
        ${ownerWorkspaceGrant.accountId}, 1, ${"7".repeat(64)}, ${"8".repeat(64)},
        'core-fork-replay-test'
      )`;
    // Migration 0336 applies the same organization owner/admin product decision
    // to a private fork destination in a shared workspace that migration 0323
    // applies to a private create. This organization has enabled it.
    await shared.admin`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${ownerWorkspaceGrant.accountId}, true, 1, null)
      on conflict (account_id) do update set enabled = true`;

    const source = await createSession(client.db, {
      accountId: ownerWorkspaceGrant.accountId,
      workspaceId: ownerWorkspaceGrant.workspaceId,
      initialMessage: "fork before privacy transition",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: ownerSubjectId },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const authorization = {
      grant: memberGrant,
      accountGrant:
        memberAccess.accountGrants.find(
          (candidate) => candidate.accountId === ownerWorkspaceGrant.accountId,
        ) ?? null,
      authenticatedSubjectId: memberSubjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;
    const operations: SessionAuthorizationOperation[] = [];
    const deps = {
      db: client.db,
      bus: new MemoryEventBus(),
      settings: testSettings(),
      sessionAuthorization: {
        authorizeSession: async (input) => {
          operations.push(input.operation);
          return { allowed: true as const, relatedSessionAccess: "root" as const };
        },
        resolveListScope: async () => ({ kind: "all" as const }),
      },
    };
    const request = {
      idempotencyKey: `core-private-fork-${crypto.randomUUID()}`,
      visibility: "private" as const,
      workspaceSharedAcknowledged: false,
    };
    const created = await forkManagedHumanSession(
      deps,
      authorization,
      ownerWorkspaceGrant.workspaceId,
      source.id,
      request,
    );
    expect(created).toMatchObject({ visibility: "private", replay: false });

    await transitionSessionVisibility(client.db, {
      workspaceId: ownerWorkspaceGrant.workspaceId,
      sessionId: source.id,
      actorSubjectId: ownerSubjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: `core-source-private-${crypto.randomUUID()}`,
    });

    await expect(
      forkManagedHumanSession(
        deps,
        authorization,
        ownerWorkspaceGrant.workspaceId,
        source.id,
        request,
      ),
    ).resolves.toMatchObject({
      replay: true,
      sessionId: created.sessionId,
      eventId: created.eventId,
    });
    await expect(
      forkManagedHumanSession(deps, authorization, ownerWorkspaceGrant.workspaceId, source.id, {
        ...request,
        visibility: "workspace",
        workspaceSharedAcknowledged: true,
      }),
    ).rejects.toBeInstanceOf(SessionTenancyConflictError);
    await expect(
      forkManagedHumanSession(deps, authorization, ownerWorkspaceGrant.workspaceId, source.id, {
        ...request,
        idempotencyKey: `core-fresh-fork-${crypto.randomUUID()}`,
      }),
    ).rejects.toBeInstanceOf(SessionAuthorizationDeniedError);
    expect(operations).toEqual(["session.fork.create"]);
  }, 180_000);

  test("rejects a human-shaped bearer before activation, target resolution, or host authorization", async () => {
    const authorization = {
      grant: {
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        subjectId: `user:${crypto.randomUUID()}`,
        permissions: ["sessions:read", "sessions:create", "sessions:control"],
      },
      accountGrant: null,
      authenticatedSubjectId: "user:substituted",
      contextIntegrity: false,
      canonicalManagedHumanSession: false,
    } satisfies AccessGrantAuthorization;
    const deps = {
      db: null as never,
      bus: null as never,
      settings: testSettings(),
      sessionAuthorization: {
        authorizeSession: async () => {
          throw new Error("host authorization must not run");
        },
        resolveListScope: async () => ({ kind: "all" as const }),
      },
    };
    for (const sessionId of [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]) {
      await expect(
        updateManagedHumanSessionVisibility(
          deps,
          authorization,
          authorization.grant.workspaceId,
          sessionId,
          {
            visibility: "private",
            expectedAuthorityEpoch: 1,
            idempotencyKey: `denied-visibility-${sessionId}`,
          },
        ),
      ).rejects.toBeInstanceOf(SessionTenancyManagedHumanRequiredError);
      await expect(
        forkManagedHumanSession(deps, authorization, authorization.grant.workspaceId, sessionId, {
          idempotencyKey: `denied-fork-${sessionId}`,
          visibility: "private",
          workspaceSharedAcknowledged: false,
        }),
      ).rejects.toBeInstanceOf(SessionTenancyManagedHumanRequiredError);
    }
  });

  test("rejects missing exact permissions before activation or host authorization", async () => {
    const workspaceId = crypto.randomUUID();
    const subjectId = `user:${crypto.randomUUID()}`;
    const authorization = {
      grant: {
        accountId: crypto.randomUUID(),
        workspaceId,
        subjectId,
        permissions: [],
      },
      accountGrant: null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;
    const deps = {
      db: null as never,
      bus: null as never,
      settings: testSettings(),
      sessionAuthorization: {
        authorizeSession: async () => {
          throw new Error("host authorization must not run");
        },
        resolveListScope: async () => ({ kind: "all" as const }),
      },
    };
    await expect(
      updateManagedHumanSessionVisibility(deps, authorization, workspaceId, crypto.randomUUID(), {
        visibility: "private",
        expectedAuthorityEpoch: 1,
        idempotencyKey: "missing-control",
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<HTTPException>);
    await expect(
      forkManagedHumanSession(deps, authorization, workspaceId, crypto.randomUUID(), {
        idempotencyKey: "missing-read-create",
        visibility: "private",
        workspaceSharedAcknowledged: false,
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<HTTPException>);
  });

  test("a receipt-less organization has no activation pre-gate and reaches ordinary target authorization", async () => {
    if (!shared || !client) return;
    const userId = `core-session-tenancy-inactive-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Inactive session tenancy",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId !== access.defaultWorkspaceId,
    );
    if (!grant) throw new Error("managed human has no personal workspace grant");
    const authorization = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    } satisfies AccessGrantAuthorization;
    let hostCalls = 0;
    const deps = {
      db: client.db,
      bus: new MemoryEventBus(),
      settings: testSettings(),
      sessionAuthorization: {
        authorizeSession: async () => {
          hostCalls += 1;
          return { allowed: true as const };
        },
        resolveListScope: async () => ({ kind: "all" as const }),
      },
    };
    for (const sessionId of [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]) {
      await expect(
        updateManagedHumanSessionVisibility(deps, authorization, grant.workspaceId, sessionId, {
          visibility: "private",
          expectedAuthorityEpoch: 1,
          idempotencyKey: `inactive-visibility-${sessionId}`,
        }),
      ).rejects.toBeInstanceOf(SessionAuthorizationDeniedError);
      await expect(
        forkManagedHumanSession(deps, authorization, grant.workspaceId, sessionId, {
          idempotencyKey: `inactive-fork-${sessionId}`,
          visibility: "private",
          workspaceSharedAcknowledged: false,
        }),
      ).rejects.toBeInstanceOf(SessionAuthorizationDeniedError);
    }
    // A missing target is denied before any host authorization.
    expect(hostCalls).toBe(0);
  });
});
