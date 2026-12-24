// Routines that answered wrong when the database owner does not bypass row
// security, each through its own entry point and under both kinds of owner.
// Before migrations 2141 and 2142 the second owner refused, skipped or left out
// what the first one did. Each test also holds the other side: what belongs to
// somebody else stays refused, and no access is left open afterwards.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { TransactionSql } from "postgres";
import {
  acceptOrganizationInvitation,
  claimSessionWorkForAttempt,
  createOrganizationInvitation,
  createRig,
  createRigVersion,
  createScheduledTask,
  createSession,
  ensureManagedAccessForUser,
  forkSessionContent,
  getCompanyProfileAgentPolicy,
  getOrCreatePreferenceRegistrySnapshot,
  getProviderConnectionHomeWorkspace,
  getScheduledScopedRigVersionMetadata,
  getWorkspaceUsage,
  initializeSessionStartAtomically,
  listSelfOrganizationMemberships,
  pausePrivateScheduledTask,
  readSessionArchiveRows,
  recordModelCallFact,
  replayAppliedSessionFork,
  resolveDocumentOriginalFileForSubject,
  setWorkspaceAllowance,
  submitHumanPromptInTransaction,
  transitionSessionVisibility,
  withRlsContext,
  withSessionRlsActorContext,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type DbClient,
} from "../src";
import { setSubjectRlsContext } from "../src/database";
import { acceptTurnPersonalResourceAttachmentInTransaction } from "../src/user-resource-authority";
import { resolveDocumentIndexAuthority } from "../src/workspaces/authority";
import { proposeCompanyProfileForAgent } from "./helpers/company-profile-agent-routines";
import {
  accessesLeftOpen,
  acquireOwnerPostureDatabase,
  ownerPostures,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";
import { createOrganizationSharedWorkspace } from "./helpers/workspace-rows";

let database: OwnerPostureDatabase;

beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("owner-routines-own-access");
}, 300_000);

afterAll(async () => {
  await database?.release();
}, 180_000);

afterEach(async () => {
  expect(await accessesLeftOpen(database.admin)).toEqual([]);
}, 180_000);

type World = Awaited<ReturnType<typeof world>>;

/** Two members of one organization in a shared workspace, each with a Personal one. */
async function world(client: DbClient) {
  const db = client.db;
  const admin = database.admin;
  const person = async (label: string) => {
    const userId = `own-access-${label}-${crypto.randomUUID()}`;
    await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: label,
    });
    return `user:${userId}`;
  };
  const owner = await person("owner");
  const member = await person("member");
  const [mine] = await listSelfOrganizationMemberships(db, owner);
  const accountId = mine!.organizationId;
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  await admin`
    insert into organization_private_session_settings (account_id, enabled, version)
    values (${accountId}, true, 1) on conflict (account_id) do update set enabled = true`;
  const invitation = await createOrganizationInvitation(db, {
    organizationId: accountId,
    actorSubjectId: owner,
    operationId: crypto.randomUUID(),
    targetSubjectId: member,
    targetEmail: `${member.slice(5)}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(db, {
    organizationId: accountId,
    actorSubjectId: member,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  const workspaceId = crypto.randomUUID();
  await admin`
    insert into workspaces (id, account_id, name, external_source, external_id)
    values (${workspaceId}, ${accountId}, 'Shared', 'test', ${crypto.randomUUID()})`;
  await admin`
    insert into workspace_inference_controls (account_id, workspace_id)
    values (${accountId}, ${workspaceId})`;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${owner}, 'owner', '["workspace:admin"]'::jsonb),
      (${accountId}, ${workspaceId}, ${member}, 'member',
        '["sessions:read","sessions:create","sessions:control"]'::jsonb)`;
  const memberships = await admin<{ id: string; subjectId: string; personal: string }[]>`
    select id, subject_id as "subjectId", personal_workspace_id as personal
    from organization_memberships where account_id = ${accountId}`;
  const of = (subjectId: string) => {
    const row = memberships.find((entry) => entry.subjectId === subjectId)!;
    return { subjectId, membershipId: row.id, personalWorkspaceId: row.personal };
  };
  return { accountId, workspaceId, owner: of(owner), member: of(member) };
}

type Person = World["owner"];

/** A chat with its first message accepted, and claimed when a test needs a running attempt. */
async function chat(
  client: DbClient,
  value: World,
  person: Person,
  input: {
    visibility?: "user_private" | "workspace_shared";
    workspaceId?: string;
    rig?: Awaited<ReturnType<typeof personalRig>>;
    claim?: boolean;
    /** False: the chat exists, but its first message is not accepted yet. */
    accept?: boolean;
  } = {},
) {
  const scope = { accountId: value.accountId, workspaceId: input.workspaceId ?? value.workspaceId };
  const session = await createSession(client.db, {
    ...scope,
    initialMessage: "Start",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: person.subjectId },
    subjectId: person.subjectId,
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    visibility: input.visibility ?? "workspace_shared",
    ...(input.rig ? { rigId: input.rig.id, rigVersionId: input.rig.activeVersion!.id } : {}),
  });
  if (input.accept !== false) {
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    });
  }
  const [turn] = await database.admin<{ id: string; generation: number }[]>`
    select id, execution_generation as generation from session_turns
    where session_id = ${session.id}`;
  const claims = {
    ...scope,
    sessionId: session.id,
    turnId: turn?.id ?? "",
    attemptId: crypto.randomUUID(),
    executionGeneration: turn?.generation ?? 0,
  };
  if (input.claim) {
    const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: claims.attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.reason}`);
    claims.executionGeneration = claimed.turn.executionGeneration;
  }
  return { ...claims, session };
}

/** The person's own environment, kept in their Personal workspace. */
function personalRig(client: DbClient, value: World, person: Person) {
  return createRig(client.db, {
    accountId: value.accountId,
    workspaceId: person.personalWorkspaceId,
    scope: "user",
    subjectId: person.subjectId,
    name: "Mine",
  });
}

const as = <T>(
  client: DbClient,
  value: World,
  subjectId: string | null,
  body: (db: Database) => Promise<T>,
  workspaceId: string = value.workspaceId,
) =>
  withRlsContext(client.db, { accountId: value.accountId, workspaceId }, async (db) => {
    if (subjectId) await setSubjectRlsContext(db, subjectId);
    return await body(db);
  });

const fork = (value: World, sessionId: string, person: Person, operationKey: string) => ({
  sourceWorkspaceId: value.workspaceId,
  sourceSessionId: sessionId,
  actorSubjectId: person.subjectId,
  destinationWorkspaceId: value.workspaceId,
  destinationVisibility: "user_private" as const,
  workspaceSharedAcknowledged: false,
  operationKey,
});

const rigOf = async (sessionId: string) => {
  const [row] = await database.admin<{ rig: string | null; version: string | null }[]>`
    select rig_id as rig, rig_version_id as version from sessions where id = ${sessionId}`;
  return row;
};

describe.each([...ownerPostures])("owner routines, owner %s", (posture) => {
  const under = (body: (client: DbClient, value: World) => Promise<void>) => () =>
    underOwnerPosture(database, posture, async (client) => body(client, await world(client)));

  test(
    "an organization owner creates a shared workspace, a member does not",
    under(async (client, value) => {
      const create = (person: Person) =>
        createOrganizationSharedWorkspace(client.db, {
          organizationId: value.accountId,
          actorSubjectId: person.subjectId,
          name: "New",
          operationId: crypto.randomUUID(),
        });
      const created = await create(value.owner);
      expect(created).toMatchObject({ accountId: value.accountId, name: "New" });
      const [controls] = await database.admin<{ n: number }[]>`
        select count(*)::int as n from workspace_inference_controls
        where workspace_id = ${created.id}`;
      expect(controls!.n).toBe(1);
      await expect(create(value.member)).rejects.toThrow();
    }),
    180_000,
  );

  test(
    "a schedule finds its person's environment in another workspace, and nobody else's",
    under(async (client, value) => {
      const rig = await personalRig(client, value, value.owner);
      const read = (person: Person) =>
        getScheduledScopedRigVersionMetadata(
          client.db,
          {
            accountId: value.accountId,
            workspaceId: value.workspaceId,
            subjectId: person.subjectId,
          },
          rig.id,
          rig.activeVersion!.id,
        );
      expect(await read(value.owner)).toMatchObject({
        name: "Mine",
        version: { id: rig.activeVersion!.id, rigId: rig.id },
      });
      expect(await read(value.member)).toBeNull();
      // The read looks into the environment's own workspace and comes back.
      const after = await as(client, value, value.owner.subjectId, async (db) => {
        const found = await db.execute(sql`select scheduled_scoped_rig_version_metadata(
          ${value.accountId}::uuid, ${value.workspaceId}::uuid, ${value.owner.subjectId},
          ${rig.id}::uuid, ${rig.activeVersion!.id}::uuid) as found`);
        expect((found as unknown as { found: unknown }[])[0]!.found).not.toBeNull();
        const [scope] = (await db.execute(
          sql`select current_setting('opengeni.workspace_id') as workspace`,
        )) as unknown as { workspace: string }[];
        return scope!.workspace;
      });
      expect(after).toBe(value.workspaceId);
    }),
    180_000,
  );

  test(
    "a fork keeps the forking person's environment and drops somebody else's",
    under(async (client, value) => {
      const rig = await personalRig(client, value, value.owner);
      const { sessionId } = await chat(client, value, value.owner, { rig, accept: false });
      const own = await forkSessionContent(
        client.db,
        fork(value, sessionId, value.owner, crypto.randomUUID()),
      );
      expect(await rigOf(own.sessionId)).toEqual({ rig: rig.id, version: rig.activeVersion!.id });
      const others = await forkSessionContent(
        client.db,
        fork(value, sessionId, value.member, crypto.randomUUID()),
      );
      expect(await rigOf(others.sessionId)).toEqual({ rig: null, version: null });
    }),
    180_000,
  );

  test(
    "a fork can start on the person's own environment, not on somebody else's",
    under(async (client, value) => {
      const rig = await personalRig(client, value, value.owner);
      const { sessionId } = await chat(client, value, value.owner, { accept: false });
      const start = (person: Person, version = rig.activeVersion!.id) =>
        forkSessionContent(client.db, {
          ...fork(value, sessionId, person, crypto.randomUUID()),
          runtimeRequest: { rigId: rig.id },
          runtimeConfiguration: { rigId: rig.id, rigVersionId: version },
        });
      expect(await rigOf((await start(value.owner)).sessionId)).toEqual({
        rig: rig.id,
        version: rig.activeVersion!.id,
      });
      await expect(start(value.member)).rejects.toThrow();
      // Only the environment's current version: a version that was replaced, or
      // that nobody turned on, is refused to its own person too.
      const first = rig.activeVersion!.id;
      const second = await createRigVersion(
        client.db,
        value.owner.personalWorkspaceId,
        rig.id,
        { changelog: "second" },
        { activate: true },
      );
      const draft = await createRigVersion(client.db, value.owner.personalWorkspaceId, rig.id, {
        changelog: "third",
      });
      for (const version of [first, draft.id]) {
        await expect(start(value.owner, version)).rejects.toThrow();
      }
      expect(await rigOf((await start(value.owner, second.id)).sessionId)).toEqual({
        rig: rig.id,
        version: second.id,
      });
    }),
    180_000,
  );

  test(
    "a repeated fork answers the same after its source became private to somebody else",
    under(async (client, value) => {
      const { sessionId } = await chat(client, value, value.owner, { accept: false });
      const input = fork(value, sessionId, value.member, crypto.randomUUID());
      const forked = await forkSessionContent(client.db, input);
      await transitionSessionVisibility(client.db, {
        workspaceId: value.workspaceId,
        sessionId,
        actorSubjectId: value.owner.subjectId,
        targetVisibility: "user_private",
        expectedAuthorityEpoch: 1,
        operationKey: crypto.randomUUID(),
        stopActiveWork: true,
      });
      expect(await replayAppliedSessionFork(client.db, input)).toMatchObject({
        sessionId: forked.sessionId,
        replay: true,
      });
      // The receipt is the member's own: another key or person finds nothing.
      for (const other of [
        { ...input, operationKey: crypto.randomUUID() },
        { ...input, actorSubjectId: value.owner.subjectId },
      ]) {
        expect(await replayAppliedSessionFork(client.db, other)).toBeNull();
      }
    }),
    180_000,
  );

  test(
    "a message attaches the sender's environment from another workspace",
    under(async (client, value) => {
      const rig = await personalRig(client, value, value.owner);
      const { sessionId, turnId } = await chat(client, value, value.owner, { rig });
      const accept = (person: Person) =>
        as(client, value, person.subjectId, (db) =>
          acceptTurnPersonalResourceAttachmentInTransaction(db, {
            accountId: value.accountId,
            workspaceId: value.workspaceId,
            sessionId,
            turnId,
            subjectId: person.subjectId,
            intent: {
              mode: "session",
              workspaceSharedAcknowledged: true,
              sharedOutputWarningVersion: 1,
              expectedAuthorityEpoch: 1,
            },
          }),
        );
      await expect(accept(value.member)).rejects.toThrow();
      expect(await accept(value.owner)).toMatchObject({
        summary: { mode: "session", resourceCount: 1, resourceKinds: ["rig"] },
        replay: false,
      });
    }),
    180_000,
  );

  test(
    "a connection's home workspace is found for its person and for an organization vault",
    under(async (client, value) => {
      const admin = database.admin;
      const connection = (subjectId: string | null) =>
        admin.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${value.accountId}, true),
            set_config('opengeni.workspace_id', ${value.owner.personalWorkspaceId}, true),
            set_config('opengeni.subject_id', ${subjectId ?? ""}, true)`;
          const [row] = await tx<{ id: string }[]>`
            insert into connections (
              account_id, workspace_id, subject_id, provider_domain, kind, status,
              credential_encrypted
            ) values (${value.accountId}, ${value.owner.personalWorkspaceId}, ${subjectId},
              'vault.example.test', 'api_key', 'active', 'sealed') returning id`;
          return row!.id;
        });
      const personal = await connection(value.owner.subjectId);
      const organization = await connection(null);
      const unlinked = await connection(null);
      await admin`
        insert into vaults (
          account_id, workspace_id, owner_kind, name, source, provider_connection_id,
          provider_vault_ref
        ) values (${value.accountId}, ${value.owner.personalWorkspaceId}, 'organization',
          'Linked', 'onepassword', ${organization}, 'ref')`;
      const home = (id: string, person: Person) =>
        getProviderConnectionHomeWorkspace(client.db, value.workspaceId, id, person.subjectId);
      const expected = value.owner.personalWorkspaceId;
      expect(await home(personal, value.owner)).toBe(expected);
      expect(await home(personal, value.member)).toBeNull();
      expect(await home(organization, value.member)).toBe(expected);
      expect(await home(unlinked, value.owner)).toBeNull();
      const removed = await connection(value.member.subjectId);
      expect(await home(removed, value.member)).toBe(expected);
      await admin`update organization_memberships set status = 'suspended'
        where id = ${value.member.membershipId}`;
      expect(await home(removed, value.member)).toBeNull();
      const elsewhere = await world(client);
      expect(
        await getProviderConnectionHomeWorkspace(
          client.db,
          elsewhere.workspaceId,
          organization,
          elsewhere.owner.subjectId,
        ),
      ).toBeNull();
    }),
    180_000,
  );

  test(
    "a personal document is indexed as its person's, and only they open its file",
    under(async (client, value) => {
      const documentId = await personalDocument(value, value.owner);
      const index = (workspaceId: string) =>
        as(
          client,
          value,
          null,
          (db) =>
            resolveDocumentIndexAuthority(db, {
              accountId: value.accountId,
              workspaceId,
              documentId,
            }),
          workspaceId,
        );
      expect(await index(value.owner.personalWorkspaceId)).toMatchObject({
        authorityKind: "personal",
        authoritySubjectId: value.owner.subjectId,
      });
      expect(await index(value.workspaceId)).toBeNull();
      const open = (person: Person) =>
        resolveDocumentOriginalFileForSubject(client.db, {
          accountId: value.accountId,
          workspaceId: value.workspaceId,
          subjectId: person.subjectId,
          documentId,
        });
      expect(await open(value.owner)).toMatchObject({
        workspaceId: value.owner.personalWorkspaceId,
        filename: "mine.txt",
      });
      expect(await open(value.member)).toBeNull();
    }),
    180_000,
  );

  test(
    "somebody else's private schedule in a private chat is paused, the excluded person's is not",
    under(async (client, value) => {
      const target = await chat(client, value, value.member, { visibility: "user_private" });
      const task = await createScheduledTask(client.db, {
        accountId: value.accountId,
        workspaceId: value.workspaceId,
        createdBy: { kind: "subject", subjectId: value.member.subjectId },
        name: "nightly",
        status: "active",
        schedule: { type: "manual" },
        temporalScheduleId: `own-access-${crypto.randomUUID()}`,
        runMode: "existing_session",
        targetSessionId: target.sessionId,
        overlapPolicy: "allow_concurrent",
        agentConfig: { prompt: "continue", resources: [], tools: [], metadata: {} },
        metadata: {},
      });
      await database.admin`
        update scheduled_tasks set visibility = 'user_private',
          owner_subject_id = ${value.member.subjectId},
          reusable_session_id = ${target.sessionId} where id = ${task.id}`;
      // The API runs a request as the person who asks: here an administrator who
      // sees neither the chat nor, by the chat, the schedule that posts into it.
      const pause = (excludeOwnerSubjectId: string) =>
        withSessionRlsActorContext({ subjectId: value.owner.subjectId }, () =>
          pausePrivateScheduledTask(client.db, {
            workspaceId: value.workspaceId,
            taskId: task.id,
            excludeOwnerSubjectId,
          }),
        );
      const status = async () =>
        (await database.admin`select status from scheduled_tasks where id = ${task.id}`)[0]!.status;
      expect(await pause(value.member.subjectId)).toBe(false);
      expect(await status()).toBe("active");
      expect(await pause(value.owner.subjectId)).toBe(true);
      expect(await status()).toBe("paused");
    }),
    180_000,
  );

  test(
    "a turn is accepted in a shared child of somebody else's private chat",
    under(async (client, value) => {
      const root = await chat(client, value, value.owner, { visibility: "user_private" });
      const child = await createSession(client.db, {
        accountId: value.accountId,
        workspaceId: value.workspaceId,
        initialMessage: "Child",
        resources: [],
        metadata: {},
        createdBy: { kind: "subject", subjectId: value.member.subjectId },
        subjectId: value.member.subjectId,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        visibility: "workspace_shared",
      });
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set root_session_id = ${root.sessionId},
          parent_session_id = ${root.sessionId} where id = ${child.id}`;
      });
      await initializeSessionStartAtomically(client.db, {
        accountId: value.accountId,
        workspaceId: value.workspaceId,
        sessionId: child.id,
        reasoningEffortFallback: "medium",
        createdEventPayload: {},
      });
      // In the member's own scope, which hides the root chat of the tree.
      const accepted = await withWorkspaceSubjectSessionActivityRls(
        client.db,
        value.workspaceId,
        value.member.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              accountId: value.accountId,
              workspaceId: value.workspaceId,
              sessionId: child.id,
              subjectId: value.member.subjectId,
              actor: { type: "human", subjectId: value.member.subjectId },
              operationKey: crypto.randomUUID(),
              delivery: "send",
              text: "Carry on",
              resources: [],
              reasoningEffortFallback: "medium",
              source: "user",
            }),
          ),
      );
      const snapshots = await database.admin<{ root: string }[]>`
        select root_session_id as root from company_brain_turn_context_snapshots
        where session_id = ${child.id}`;
      expect(accepted).toBeDefined();
      expect(snapshots.map((row) => row.root)).toEqual([root.sessionId, root.sessionId]);
    }),
    180_000,
  );

  test(
    "a running turn gets its preferences after its chat became somebody else's private one, and the archive has them",
    under(async (client, value) => {
      const running = await chat(client, value, value.member, { claim: true });
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set visibility = 'user_private',
          owner_subject_id = ${value.owner.subjectId},
          owner_organization_membership_id = ${value.owner.membershipId}
          where id = ${running.sessionId}`;
      });
      const { session: _session, ...claims } = running;
      const snapshot = await getOrCreatePreferenceRegistrySnapshot(client.db, claims);
      expect(snapshot).toMatchObject({ initiatingHumanSubjectId: value.member.subjectId });
      // The same attempt asks again and gets the same one.
      expect((await getOrCreatePreferenceRegistrySnapshot(client.db, claims)).id).toBe(snapshot.id);

      const archived = () =>
        readSessionArchiveRows(
          client.db,
          {
            accountId: value.accountId,
            workspaceId: value.workspaceId,
            sessionId: running.sessionId,
          } as never,
          { table: "preference_registry_snapshots" } as never,
          { after: null, limit: 10 },
        );
      expect((await archived()).rows).toEqual([]);
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set content_archive_state = 'archiving',
          content_archive_started_at = now(), content_archive = '{}'::jsonb
          where id = ${running.sessionId}`;
      });
      expect((await archived()).rows.map((row) => JSON.parse(row).id)).toEqual([snapshot.id]);
    }),
    180_000,
  );

  test(
    "a call that spends no credits counts for the workspace and for the person",
    under(async (client, value) => {
      const scope = { accountId: value.accountId, workspaceId: value.workspaceId };
      await setWorkspaceAllowance(client.db, {
        ...scope,
        actorSubjectId: value.owner.subjectId,
        includedCredits: 100,
        period: "monthly",
        memberDefault: "equal_share",
        unbilledUsage: "list_price",
        expectedVersion: 0,
      });
      const call = await chat(client, value, value.member);
      await recordModelCallFact(client.db, {
        ...scope,
        sessionId: call.sessionId,
        turnId: call.turnId,
        sourceKey: crypto.randomUUID(),
        provider: "subscription-provider",
        providerApi: "responses",
        model: "listed-model",
        billingPath: "external",
        pricedCostMicros: 0,
        estimatedProviderCostMicros: 40,
        pricingSource: "configured_list_price",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      });
      const usage = await getWorkspaceUsage(client.db, scope);
      expect(usage.workspace.used).toBe(40);
      const used = (person: Person) =>
        usage.members.find((entry) => entry.subjectId === person.subjectId)?.used ?? 0;
      expect(used(value.member)).toBe(40);
      expect(used(value.owner)).toBe(0);
    }),
    180_000,
  );

  test(
    "an agent in a private chat starts a private chat of the same person",
    under(async (client, value) => {
      const parent = await chat(client, value, value.member, {
        visibility: "user_private",
        workspaceId: value.member.personalWorkspaceId,
        claim: true,
      });
      const child = await createSession(client.db, {
        accountId: value.accountId,
        workspaceId: value.member.personalWorkspaceId,
        visibility: "user_private",
        initialMessage: "Child",
        resources: [],
        metadata: {},
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        parentSessionId: parent.sessionId,
        sandboxGroupId: parent.session.sandboxGroupId,
        createdByActor: {
          type: "agent_attempt",
          sessionId: parent.sessionId,
          turnId: parent.turnId,
          attemptId: parent.attemptId,
          executionGeneration: parent.executionGeneration,
        },
      });
      const [row] = await database.admin<{ owner: string; visibility: string }[]>`
        select owner_subject_id as owner, visibility from sessions where id = ${child.id}`;
      expect(row).toEqual({ owner: value.member.subjectId, visibility: "user_private" });
    }),
    180_000,
  );

  test(
    "an organization owner's agent proposes a company profile, a member's does not",
    under(async (client, value) => {
      const propose = async (person: Person) => {
        const run = await chat(client, value, person, { claim: true });
        const { session: _session, ...attempt } = run;
        return await proposeCompanyProfileForAgent(client.db, {
          attempt: { ...attempt, agentSubjectId: "worker:own-access" },
          request: {
            operationId: crypto.randomUUID(),
            profile: {
              identity: "Acme builds logistics software.",
              mission: "Make supply chains predictable.",
              products: [],
              customers: [],
              goals: [],
              constraints: [],
            },
            reason: "The organization owner asked for it.",
          },
        });
      };
      expect(await propose(value.owner)).toMatchObject({ status: "confirmation_required" });
      await expect(propose(value.member)).rejects.toThrow();
      const policy = (person: Person) =>
        getCompanyProfileAgentPolicy(client.db, {
          accountId: value.accountId,
          workspaceId: value.workspaceId,
          actorSubjectId: person.subjectId,
        } as never);
      expect(await policy(value.owner)).toMatchObject({ version: 0 });
    }),
    180_000,
  );
});

/** A document of the person's own, kept in their Personal workspace. */
async function personalDocument(value: World, person: Person) {
  const documentId = crypto.randomUUID();
  const authorityId = crypto.randomUUID();
  const workspaceId = person.personalWorkspaceId;
  await database.admin.begin(async (tx) => {
    const [file] = await tx<{ id: string }[]>`
      insert into files (
        account_id, workspace_id, status, filename, safe_filename, content_type, size_bytes,
        bucket, object_key
      ) values (${value.accountId}, ${workspaceId}, 'ready', 'mine.txt', 'mine.txt', 'text/plain',
        1, 'test', ${`documents/${crypto.randomUUID()}`}) returning id`;
    const [base] = await tx<{ id: string }[]>`
      insert into document_bases (account_id, workspace_id, name)
      values (${value.accountId}, ${workspaceId}, 'Mine') returning id`;
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into organization_user_resource_authorities (
        id, account_id, organization_membership_id, resource_kind, resource_id,
        origin_workspace_id, generation, status
      ) values (${authorityId}, ${value.accountId}, ${person.membershipId}, 'document',
        ${documentId}, ${workspaceId}, 1, 'active')`;
    await tx`
      insert into documents (
        id, account_id, workspace_id, origin_workspace_id, base_id, file_id, status, title,
        created_by, authority_kind, authority_id, owner_organization_membership_id,
        authority_subject_id, visibility, index_sequence, indexed_at
      ) values (${documentId}, ${value.accountId}, ${workspaceId}, ${workspaceId}, ${base!.id},
        ${file!.id}, 'ready', 'Mine', ${person.subjectId}, 'personal', ${authorityId},
        ${person.membershipId}, ${person.subjectId}, 'private', 1, now())`;
  });
  return documentId;
}

describe("organization_memberships under an owner without BYPASSRLS", () => {
  test("shows the owner the organization in scope, for reading and locking only", async () => {
    await underOwnerPosture(database, "nobypassrls", async (client) => {
      const value = await world(client);
      await world(client);
      const seen = (role: string, account: string | null, statement: string) =>
        database.admin.begin(async (tx) => {
          await tx.unsafe(`set local role "${role}"`);
          await tx`select set_config('opengeni.account_id', ${account ?? ""}, true)`;
          return (await tx.unsafe(statement)).count;
        });
      const read = "select id from organization_memberships";
      expect(await seen(database.ownerRole, value.accountId, read)).toBe(2);
      expect(await seen(database.ownerRole, value.accountId, `${read} for share`)).toBe(2);
      expect(await seen(database.ownerRole, null, read)).toBe(0);
      // The runtime role reads this table only through routines.
      await expect(seen(new URL(database.appUrl).username, value.accountId, read)).rejects.toThrow(
        "permission denied",
      );
      await expect(
        seen(
          database.ownerRole,
          value.accountId,
          "update organization_memberships set status = 'suspended'",
        ),
      ).rejects.toThrow("row-level security");
      expect(
        await seen(database.ownerRole, value.accountId, "delete from organization_memberships"),
      ).toBe(0);
    });
  }, 180_000);
});

describe("migration 2165", () => {
  const migration = new URL(
    "../drizzle/2165_scheduled_attempt_closes_its_access.sql",
    import.meta.url,
  );
  const open = (query: typeof database.admin | TransactionSql) =>
    query`insert into opengeni_private.scheduled_personal_resource_capabilities
      (backend_pid, transaction_id, capability_kind)
      values (pg_backend_pid(), pg_current_xact_id(), 'attempt_match')`;

  test("removes what earlier attempts left, not the access of one being claimed now", async () => {
    const admin = database.admin;
    const text = await Bun.file(migration).text();
    const definition = async () =>
      (
        await admin<{ text: string }[]>`select pg_get_functiondef(
          'validate_scheduled_task_attempt_personal_resources()'::regprocedure) as text`
      )[0]!.text;
    const before = await definition();
    await open(admin);
    await open(admin);
    await admin.begin(async (claiming) => {
      await open(claiming);
      await admin.begin(async (tx) => {
        await tx`select set_config('role', ${database.ownerRole}, true)`;
        await tx.unsafe(text);
      });
      const left = await claiming<{ mine: boolean }[]>`
        select backend_pid = pg_backend_pid() and transaction_id = pg_current_xact_id() as mine
        from opengeni_private.scheduled_personal_resource_capabilities`;
      expect([...left]).toEqual([{ mine: true }]);
      await claiming`delete from opengeni_private.scheduled_personal_resource_capabilities`;
    });
    // Running the file again changes nothing else.
    expect(await definition()).toBe(before);
  }, 180_000);
});
