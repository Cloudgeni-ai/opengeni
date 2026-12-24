import {
  CreateAdditionalOrganizationResponse,
  CreateOrganizationResponse,
  ListOrganizationAdministrationMembersResponse,
  ListOrganizationInvitationsResponse,
  ListOrganizationInvitationsPageResponse,
  ListOrganizationMemberNamesResponse,
  ListOrganizationMembersResponse,
  ListSelfOrganizationMembershipsResponse,
  OrganizationInvitation,
  OrganizationWorkspaceAccess,
  OrganizationPrivateSessionSettings,
  OrganizationMember,
  OrganizationRetentionDeletionClaim,
  OrganizationRetentionDatabaseFinalization,
  OrganizationRetentionDatabaseProgress,
  OrganizationRetentionDeletionObject,
  OrganizationRetentionDeletionPreview,
  OrganizationRetentionDeletionResult,
  OrganizationRetentionPolicy,
  OrganizationSummary,
  RevokeOrganizationWorkspaceMemberResponse,
  type ConsoleMemberRole,
  type CreateAdditionalOrganizationResponse as CreateAdditionalOrganizationResponseType,
  type CreateOrganizationResponse as CreateOrganizationResponseType,
  type OrganizationAdministrationMember as OrganizationAdministrationMemberType,
  type OrganizationInvitation as OrganizationInvitationType,
  type OrganizationMember as OrganizationMemberType,
  type OrganizationMemberName as OrganizationMemberNameType,
  type OrganizationPrivateSessionSettings as OrganizationPrivateSessionSettingsType,
  type OrganizationMembershipRole,
  type OrganizationRetentionDeletionClaim as OrganizationRetentionDeletionClaimType,
  type OrganizationRetentionDatabaseFinalization as OrganizationRetentionDatabaseFinalizationType,
  type OrganizationRetentionDatabaseProgress as OrganizationRetentionDatabaseProgressType,
  type OrganizationRetentionDeletionObject as OrganizationRetentionDeletionObjectType,
  type OrganizationRetentionDeletionPreview as OrganizationRetentionDeletionPreviewType,
  type OrganizationRetentionDeletionResult as OrganizationRetentionDeletionResultType,
  type OrganizationRetentionPolicy as OrganizationRetentionPolicyType,
  type OrganizationSummary as OrganizationSummaryType,
  type OrganizationWorkspaceAccess as OrganizationWorkspaceAccessType,
  type PutOrganizationWorkspaceMemberRequest,
  type RevokeOrganizationWorkspaceMemberResponse as RevokeOrganizationWorkspaceMemberResponseType,
  type UpdateOrganizationMemberRequest,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  applyInvitationConsoleRole,
  clearConsoleMemberRole,
  setConsoleMemberRole,
} from "./console-roles";
import type { Database } from "./database";
import { eraseEndUserToolData } from "./end-user-tool-data";
import { revokePersonalApiKeysForOwner } from "./personal-api-keys";
import {
  rawRows,
  setSubjectRlsContext,
  withRestoredSessionActivityRlsContext,
  withRlsContext,
} from "./database";
import { nestedPostgresSqlState } from "./persistence-errors";
import { getOrganizationAdministrationWorkspace } from "./organization-administration-directory";
import { requestComputeGroupEndTx } from "./sandbox/compute-groups";

export * from "./organization-administration-directory";
import {
  readSignupNetworkEvaluateAccounts,
  setSignupMailSignalForSetup,
  setSignupNetworkSourceForSetup,
  type SignupMailSignal,
  type SignupNetworkSource,
} from "./managed-user-setup";
import { lockSessionEventWriteRows } from "./session-control/write-lock";
import { closePendingSessionToolCallsInTransaction } from "./session-tool-call-settlement";

export async function createManagedOrganization(
  db: Database,
  input: {
    subjectId: string;
    subjectLabel: string;
    name: string;
    operationId: string;
    trialCreditsEnabled?: boolean;
    trialCreditModelIds?: string[] | undefined;
  },
): Promise<CreateOrganizationResponseType> {
  return (await createManagedOrganizationWithSignupNetwork(db, input)).organization;
}

/**
 * {@link createManagedOrganization} that also hands the setup receipt
 * trigger the signup network (migration 1354), exactly like organization
 * onboarding: this legacy route writes the same self-serve setup receipt and
 * Free eligibility, so it must be recorded, rate limited (SQLSTATE OG429)
 * and evaluated the same way. `evaluateAccountIds` lists the accounts to
 * evaluate after commit.
 */
export async function createManagedOrganizationWithSignupNetwork(
  db: Database,
  input: {
    subjectId: string;
    subjectLabel: string;
    name: string;
    operationId: string;
    trialCreditsEnabled?: boolean;
    trialCreditModelIds?: string[] | undefined;
    signupNetwork?: SignupNetworkSource | null;
    signupMailSignal?: SignupMailSignal | null;
  },
): Promise<{ organization: CreateOrganizationResponseType; evaluateAccountIds: string[] }> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, input.subjectId);
    // This legacy first-organization route delegates to the same self-service
    // receipt writer. The trigger now records zero-value Free eligibility;
    // keep the old GUC only for compatibility with pre-0845 schemas.
    await rawRows(
      tx,
      sql`select pg_catalog.set_config(
      'opengeni.verified_signup_trial_enabled',
      ${input.trialCreditsEnabled === true ? "on" : "off"}, true
    )`,
    );
    await rawRows(
      tx,
      sql`select pg_catalog.set_config(
      'opengeni.signup_credit_model_ids',
      ${input.trialCreditModelIds ? JSON.stringify(input.trialCreditModelIds) : ""}, true
    )`,
    );
    await setSignupNetworkSourceForSetup(tx as unknown as Database, input.signupNetwork);
    await setSignupMailSignalForSetup(tx as unknown as Database, input.signupMailSignal);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select create_managed_organization(
        ${input.subjectId},
        ${input.subjectLabel},
        ${input.name},
        ${input.operationId}::uuid
      ) as result`,
    );
    return {
      organization: CreateOrganizationResponse.parse(row?.result),
      evaluateAccountIds: await readSignupNetworkEvaluateAccounts(tx as unknown as Database),
    };
  });
}

/**
 * Create one more organization for a person who already has one. Like a
 * first organization's setup (migration 1484), it records the signup network
 * passed here and may be refused with SQLSTATE OG429 by the network rate
 * limit; `evaluateAccountIds` lists the accounts to evaluate after commit.
 * A person who owns or administers a held or denied organization gets the new
 * one held.
 */
export async function createAdditionalManagedOrganizationWithSignupNetwork(
  db: Database,
  input: {
    subjectId: string;
    subjectLabel: string;
    name: string;
    workspaceName: string;
    operationId: string;
    signupNetwork?: SignupNetworkSource | null;
    signupMailSignal?: SignupMailSignal | null;
  },
): Promise<{
  organization: CreateAdditionalOrganizationResponseType;
  evaluateAccountIds: string[];
}> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, input.subjectId);
    await setSignupNetworkSourceForSetup(tx as unknown as Database, input.signupNetwork);
    await setSignupMailSignalForSetup(tx as unknown as Database, input.signupMailSignal);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select create_additional_managed_organization(
        ${input.subjectId},
        ${input.subjectLabel},
        ${input.name},
        ${input.workspaceName},
        ${input.operationId}::uuid
      ) as result`,
    );
    return {
      organization: CreateAdditionalOrganizationResponse.parse(row?.result),
      evaluateAccountIds: await readSignupNetworkEvaluateAccounts(tx as unknown as Database),
    };
  });
}

export async function createAdditionalManagedOrganization(
  db: Database,
  input: {
    subjectId: string;
    subjectLabel: string;
    name: string;
    workspaceName: string;
    operationId: string;
  },
): Promise<CreateAdditionalOrganizationResponseType> {
  return (await createAdditionalManagedOrganizationWithSignupNetwork(db, input)).organization;
}

/**
 * Bounded replay of one exact organization-lifecycle transaction after a
 * PostgreSQL deadlock abort.
 *
 * A lifecycle command spans an entire organization and therefore touches many
 * rows that ordinary workspace writers touch too, so it can land in a lock
 * cycle with one. PostgreSQL resolves a cycle by aborting one of the two
 * transactions with `40P01`.
 *
 * Replay is exact rather than approximate: the whole lifecycle command runs in
 * one transaction keyed by its caller-supplied operation id
 * (`organization_membership_operation_receipts`) plus its CAS revisions, and a
 * deadlock abort rolls back every durable effect, so re-running the identical
 * command either applies it once or observes the newer authoritative state.
 *
 * Only `40P01` is replayed. `40001` is the lifecycle's own authoritative
 * stale-revision / stale-epoch conflict and must reach the caller unchanged,
 * and the original failure is rethrown untouched once the budget is spent.
 *
 * SCOPE - read this before assuming a deadlock cannot escape. PostgreSQL picks
 * ONE of the two transactions in the cycle as the victim, and it may pick the
 * ordinary workspace writer instead of the lifecycle command. That writer is a
 * plain caller of an unrelated module (`transitionSessionVisibility`, a session
 * event/goal/system-update insert, ...); nothing here can replay it. So this
 * covers exactly the lifecycle side of a cycle: it is a caller-side safety net,
 * NOT a lock-order fix. The known organization/workspace lock-order inversion
 * was removed in SQL by migration
 * `0299_organization_membership_lock_order.sql` (advisory-lock mutual exclusion
 * plus a downgraded `managed_accounts FOR KEY SHARE` row lock), and its
 * parallel-load probe reads `pg_stat_database.deadlocks` directly so this
 * replay cannot mask a regression. Do not treat this wrapper as licence to
 * reintroduce a conflicting organization row lock.
 *
 * Every lifecycle entry point whose command acquires workspace rows - and so
 * can be inside the cycle at all - is wrapped: `accept` (it inserts the
 * personal workspace) and `suspend`/`offboard` (they take the account's
 * `workspaces` rows `FOR KEY SHARE`). The remaining actions never reach a
 * workspace row, so they can block an ordinary writer but cannot close a cycle
 * with one.
 *
 * The wrapper must stay OUTSIDE any transaction it replays: retrying inside an
 * already-aborted transaction is not a retry.
 */
async function withOrganizationLifecycleDeadlockReplay<T>(operation: () => Promise<T>): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxAttempts || nestedPostgresSqlState(error) !== "40P01") throw error;
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
    }
  }
}

type CommandBase = {
  organizationId: string;
  actorSubjectId: string;
  operationId: string;
};

type OrganizationMembershipProtocolSettlement = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  turnAssociation: "current" | null;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseOrganizationMembershipProtocolSettlements(
  value: unknown,
): OrganizationMembershipProtocolSettlement[] {
  if (!Array.isArray(value)) {
    throw new Error("Organization membership protocol preparation returned a non-array result");
  }
  return value.map((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("Organization membership protocol preparation returned an invalid item");
    }
    const item = candidate as Record<string, unknown>;
    if (
      typeof item.accountId !== "string" ||
      !uuidPattern.test(item.accountId) ||
      typeof item.workspaceId !== "string" ||
      !uuidPattern.test(item.workspaceId) ||
      typeof item.sessionId !== "string" ||
      !uuidPattern.test(item.sessionId) ||
      typeof item.turnId !== "string" ||
      !uuidPattern.test(item.turnId) ||
      typeof item.executionGeneration !== "number" ||
      !Number.isSafeInteger(item.executionGeneration) ||
      item.executionGeneration <= 0 ||
      (item.turnAssociation !== "current" && item.turnAssociation !== null)
    ) {
      throw new Error("Organization membership protocol preparation returned an invalid item");
    }
    return {
      accountId: item.accountId,
      workspaceId: item.workspaceId,
      sessionId: item.sessionId,
      turnId: item.turnId,
      executionGeneration: item.executionGeneration,
      turnAssociation: item.turnAssociation,
    };
  });
}

async function prepareOrganizationMembershipProtocolSettlements(
  db: Database,
  command: CommandBase & Record<string, unknown>,
): Promise<OrganizationMembershipProtocolSettlement[]> {
  return await withRlsContext(
    db,
    { accountId: command.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, command.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select prepare_organization_membership_protocol_settlements(
          ${JSON.stringify(command)}::jsonb
        ) as result`,
      );
      return parseOrganizationMembershipProtocolSettlements(row?.result ?? []);
    },
  );
}

async function settleOrganizationMembershipProtocols(
  db: Database,
  settlements: OrganizationMembershipProtocolSettlement[],
): Promise<void> {
  const [prior] = await rawRows<{
    subject_id: string;
    initiating_human_subject_id: string;
  }>(
    db,
    sql`select
      coalesce(current_setting('opengeni.subject_id', true), '') as subject_id,
      coalesce(
        current_setting('opengeni.initiating_human_subject_id', true), ''
      ) as initiating_human_subject_id`,
  );
  try {
    // The SECURITY DEFINER preparation has already authorized and locked each
    // exact target turn. Canonical settlement needs the established internal
    // service RLS view because an administrator cannot otherwise see another
    // member's user-private session rows.
    await db.execute(sql`select
      set_config('opengeni.subject_id', '', true),
      set_config('opengeni.initiating_human_subject_id', '', true)`);
    const workspaceIds = [
      ...new Set(settlements.map((settlement) => settlement.workspaceId)),
    ].sort();
    for (const workspaceId of workspaceIds) {
      const workspaceSettlements = settlements
        .filter((settlement) => settlement.workspaceId === workspaceId)
        .sort(
          (left, right) =>
            left.sessionId.localeCompare(right.sessionId) ||
            left.turnId.localeCompare(right.turnId),
        );
      const accountId = workspaceSettlements[0]?.accountId;
      if (!accountId) continue;
      await withRestoredSessionActivityRlsContext(
        db,
        { accountId, workspaceId },
        async (scopedDb) => {
          for (const settlement of workspaceSettlements) {
            const locks = await lockSessionEventWriteRows(scopedDb, {
              workspaceId,
              controlLock: "already_locked",
              workspaceLock: "already_locked",
              sessionIds: [settlement.sessionId],
              turnIds: [settlement.turnId],
            });
            const session = locks.sessions[0];
            const turn = locks.turns[0];
            if (
              !session ||
              !turn ||
              session.accountId !== settlement.accountId ||
              turn.accountId !== settlement.accountId ||
              turn.sessionId !== settlement.sessionId ||
              turn.executionGeneration !== settlement.executionGeneration ||
              !["queued", "running", "requires_action", "recovering", "waiting_capacity"].includes(
                turn.status,
              )
            ) {
              throw new Error("Organization membership protocol settlement lost its locked turn");
            }
            const now = new Date();
            await closePendingSessionToolCallsInTransaction(scopedDb, {
              accountId: settlement.accountId,
              workspaceId,
              sessionId: settlement.sessionId,
              turnId: settlement.turnId,
              reason: "authority_changed",
              sequence: session.lastSequence,
              now,
              turnAssociation: settlement.turnAssociation,
            });
          }
        },
      );
    }
  } finally {
    await db.execute(sql`select
      set_config('opengeni.subject_id', ${prior?.subject_id ?? ""}, true),
      set_config(
        'opengeni.initiating_human_subject_id',
        ${prior?.initiating_human_subject_id ?? ""}, true
      )`);
  }
}

const EXTERNAL_USER_SUBJECT = /^external_user:[0-9a-f-]{36}$/;

/**
 * Remove one workspace membership through the fenced SECURITY DEFINER
 * teardown (migration 0278): the same prepare/settle/command protocol as
 * organization offboarding, scoped to exactly one workspace and one subject.
 * Cancels the removed member's queued/live turns in the workspace, interrupts
 * live attempts, ends their realtime modes, advances their private sessions'
 * authority epochs, registers workflow wakes, deletes their per-workspace
 * personal rows, and deletes the membership - in one transaction. Returns
 * false when no membership row exists (idempotent retry).
 */
export async function removeWorkspaceMember(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actorSubjectId: string;
    targetSubjectId: string;
    requireOrganizationSharedWorkspaceAdministration?: boolean;
    operationId?: string;
  },
): Promise<boolean> {
  const command = {
    action: "remove",
    organizationId: input.accountId,
    workspaceId: input.workspaceId,
    actorSubjectId: input.actorSubjectId,
    targetSubjectId: input.targetSubjectId,
    operationId: input.operationId ?? crypto.randomUUID(),
  };
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    let organizationAdministrationCapabilityId: string | null = null;
    if (input.requireOrganizationSharedWorkspaceAdministration) {
      organizationAdministrationCapabilityId = await withRlsContext(
        txDb,
        { accountId: input.accountId, workspaceId: null },
        async (scopedDb) => {
          await setSubjectRlsContext(scopedDb, input.actorSubjectId);
          const [row] = await rawRows<{ capabilityId: string }>(
            scopedDb,
            sql`select open_organization_shared_workspace_administration_capability(
              ${input.accountId}::uuid,
              ${input.workspaceId}::uuid,
              ${input.actorSubjectId}
            ) as "capabilityId"`,
          );
          if (!row) throw new Error("Organization administration capability was not opened");
          return row.capabilityId;
        },
      );
    }
    // Enter the canonical organization -> session-tenancy prefix before the
    // SECURITY-DEFINER command can lock or mutate session rows. Both locks are
    // reentrant with the command's narrower lifecycle work. The shared tenancy
    // fence lets ordinary writers continue while excluding a concurrent
    // visibility transition/fork for this exact workspace.
    await txDb.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(
        ${`organization-membership:${input.accountId}`}, 0))`,
    );
    await txDb.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(
        ${`session-tenancy:${input.workspaceId}`}, 0))`,
    );
    // The personal-state fence follows that common prefix. Session listing
    // takes its shared counterpart and pin mutation the same exclusive one.
    await txDb.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(
        ${`session-personal-state:${input.workspaceId}:${input.targetSubjectId}`}, 0))`,
    );
    const settlements = await withRlsContext(
      txDb,
      { accountId: input.accountId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [row] = await rawRows<{ result: unknown }>(
          scopedDb,
          sql`select prepare_workspace_membership_removal_settlements(
            ${JSON.stringify(command)}::jsonb
          ) as result`,
        );
        return parseOrganizationMembershipProtocolSettlements(row?.result ?? []);
      },
    );
    await settleOrganizationMembershipProtocols(txDb, settlements);
    const removed = await withRlsContext(
      txDb,
      { accountId: input.accountId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [row] = await rawRows<{ result: unknown }>(
          scopedDb,
          sql`select workspace_membership_removal_command(
            ${JSON.stringify(command)}::jsonb
          ) as result`,
        );
        if (!row) throw new Error("Workspace membership removal returned no result");
        return (row.result as { removed?: unknown } | null)?.removed === true;
      },
    );
    // Every removal of an external member, by the app's key or by a person,
    // stamps a revocation marker under the organization fence held above,
    // even when no row was left to remove: a request that authenticated
    // before this removal must not state the member back in afterwards.
    if (EXTERNAL_USER_SUBJECT.test(input.targetSubjectId)) {
      await withRlsContext(
        txDb,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (scopedDb) => {
          await scopedDb.execute(sql`insert into external_workspace_member_revocations
              (account_id, workspace_id, subject_id, revocation_sequence)
            values (${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.targetSubjectId},
              nextval('external_workspace_member_revocation_seq'))
            on conflict (account_id, workspace_id, subject_id) do update
              set revocation_sequence = excluded.revocation_sequence,
                revoked_at = clock_timestamp()`);
        },
      );
    }
    // A removed end user's stored tool logins for this workspace go with the
    // membership (Console agents). Their profile stays: it is organization-wide.
    await eraseEndUserToolData(txDb, {
      accountId: input.accountId,
      subjectId: input.targetSubjectId,
      workspaceId: input.workspaceId,
      includeProfile: false,
      actorSubjectId: input.actorSubjectId,
      reason: "workspace_member_removed",
    });
    if (organizationAdministrationCapabilityId) {
      await txDb.execute(
        sql`select close_organization_shared_workspace_administration_capability(
          ${organizationAdministrationCapabilityId}::uuid
        )`,
      );
    }
    return removed;
  });
}

type OrganizationWorkspaceCommandResult = {
  workspaceId: string;
  organizationMembershipId?: string;
  workspaceMembershipId?: string;
  updatedAt: string;
  replay: boolean;
};

async function runOrganizationWorkspaceCommand(
  db: Database,
  command: Record<string, unknown> & {
    organizationId: string;
    actorSubjectId: string;
  },
): Promise<OrganizationWorkspaceCommandResult> {
  return await withRlsContext(
    db,
    { accountId: command.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, command.actorSubjectId);
      const [row] = await rawRows<{
        result: OrganizationWorkspaceCommandResult;
      }>(
        scopedDb,
        sql`select organization_workspace_command(${JSON.stringify(command)}::jsonb) as result`,
      );
      if (!row) throw new Error("Organization workspace command returned no result");
      return row.result;
    },
  );
}

export async function createOrganizationWorkspace(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    name: string;
    operationId: string;
  },
): Promise<OrganizationWorkspaceAccessType> {
  const command = await runOrganizationWorkspaceCommand(db, {
    action: "create",
    ...input,
  });
  const workspace = await getOrganizationAdministrationWorkspace(db, {
    organizationId: input.organizationId,
    actorSubjectId: input.actorSubjectId,
    workspaceId: command.workspaceId,
  });
  if (!workspace) throw new Error("Created organization workspace is missing from its overview");
  return OrganizationWorkspaceAccess.parse(workspace);
}

export async function updateOrganizationWorkspace(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    workspaceId: string;
    name: string;
    expectedUpdatedAt: string;
    operationId: string;
  },
): Promise<OrganizationWorkspaceAccessType> {
  await runOrganizationWorkspaceCommand(db, { action: "rename", ...input });
  const workspace = await getOrganizationAdministrationWorkspace(db, {
    organizationId: input.organizationId,
    actorSubjectId: input.actorSubjectId,
    workspaceId: input.workspaceId,
  });
  if (!workspace) throw new Error("Renamed organization workspace is missing from its overview");
  return OrganizationWorkspaceAccess.parse(workspace);
}

export async function putOrganizationWorkspaceMember(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    workspaceId: string;
    targetOrganizationMembershipId: string;
    access: PutOrganizationWorkspaceMemberRequest;
  },
) {
  const result = await runOrganizationWorkspaceCommand(db, {
    action: "grant",
    organizationId: input.organizationId,
    actorSubjectId: input.actorSubjectId,
    workspaceId: input.workspaceId,
    targetOrganizationMembershipId: input.targetOrganizationMembershipId,
    ...input.access,
  });
  const workspace = await getOrganizationAdministrationWorkspace(db, {
    organizationId: input.organizationId,
    actorSubjectId: input.actorSubjectId,
    workspaceId: input.workspaceId,
    organizationMembershipId: input.targetOrganizationMembershipId,
  });
  const member = workspace?.members.find(
    (candidate) => candidate.membershipId === result.workspaceMembershipId,
  );
  if (!member) throw new Error("Organization workspace member is missing from its overview");
  return member;
}

/**
 * Revoke one managed human's shared-workspace access. The existing fenced
 * prepare/settle/removal protocol remains the teardown authority. This outer
 * transaction enters the canonical organization -> session-tenancy ->
 * personal-state prefix before any row lock, then adds caller-owned
 * idempotency, CAS, and immutable organization audit evidence.
 */
export async function revokeOrganizationWorkspaceMember(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    workspaceId: string;
    targetOrganizationMembershipId: string;
    expectedUpdatedAt: string;
    operationId: string;
  },
): Promise<RevokeOrganizationWorkspaceMemberResponseType> {
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await txDb.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(
        ${`organization-membership:${input.organizationId}`}, 0
      ))`,
    );
    const targetSubjectId = await withRlsContext(
      txDb,
      { accountId: input.organizationId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [row] = await rawRows<{ subject_id: string }>(
          scopedDb,
          sql`select resolve_organization_workspace_removal_subject(
            ${input.organizationId}::uuid,
            ${input.actorSubjectId},
            ${input.targetOrganizationMembershipId}::uuid
          ) as subject_id`,
        );
        if (!row?.subject_id) throw new Error("Organization member subject resolution failed");
        return row.subject_id;
      },
    );
    await txDb.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(
        ${`session-tenancy:${input.workspaceId}`}, 0
      ))`,
    );
    await txDb.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(
        ${`session-personal-state:${input.workspaceId}:${targetSubjectId}`}, 0
      ))`,
    );
    const command = { action: "revoke", ...input, targetSubjectId };
    const prepared = await withRlsContext(
      txDb,
      { accountId: input.organizationId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [row] = await rawRows<{ result: Record<string, unknown> }>(
          scopedDb,
          sql`select prepare_organization_workspace_member_removal(
            ${JSON.stringify(command)}::jsonb
          ) as result`,
        );
        if (!row) throw new Error("Organization workspace removal preparation returned no result");
        return row.result;
      },
    );
    if (prepared.replay === true) {
      return RevokeOrganizationWorkspaceMemberResponse.parse(prepared);
    }
    const workspaceMembershipId = String(prepared.workspaceMembershipId ?? "");
    const actorMembershipId = String(prepared.actorMembershipId ?? "");
    if (!uuidPattern.test(workspaceMembershipId) || !uuidPattern.test(actorMembershipId)) {
      throw new Error("Organization workspace removal preparation returned invalid evidence");
    }
    const removed = await removeWorkspaceMember(txDb, {
      accountId: input.organizationId,
      workspaceId: input.workspaceId,
      actorSubjectId: input.actorSubjectId,
      targetSubjectId,
      requireOrganizationSharedWorkspaceAdministration: true,
      operationId: input.operationId,
    });
    if (!removed) throw new Error("Organization workspace removal lost its locked membership");
    return await withRlsContext(
      txDb,
      { accountId: input.organizationId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [row] = await rawRows<{ result: unknown }>(
          scopedDb,
          sql`select record_organization_workspace_member_removal(
            ${JSON.stringify(command)}::jsonb,
            ${workspaceMembershipId}::uuid,
            ${actorMembershipId}::uuid
          ) as result`,
        );
        if (!row) throw new Error("Organization workspace removal audit returned no result");
        return RevokeOrganizationWorkspaceMemberResponse.parse(row.result);
      },
    );
  });
}

export async function assertActiveManagedHumanOrganizationMembership(
  db: Database,
  input: { accountId: string; subjectId: string },
): Promise<number | null> {
  const [row] = await rawRows<{
    authorization_revision: number | string | null;
  }>(
    db,
    sql`select assert_active_managed_human_organization_membership(
      ${input.accountId}::uuid,
      ${input.subjectId}
    ) as authorization_revision`,
  );
  return row?.authorization_revision === null || row?.authorization_revision === undefined
    ? null
    : Number(row.authorization_revision);
}

async function runCommand(
  db: Database,
  command: CommandBase & Record<string, unknown>,
): Promise<unknown> {
  return await withRlsContext(
    db,
    { accountId: command.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, command.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select organization_membership_command(${JSON.stringify(command)}::jsonb) as result`,
      );
      if (!row) throw new Error("Organization membership command returned no result");
      return row.result;
    },
  );
}

export async function listSelfOrganizationMemberships(
  db: Database,
  subjectId: string,
): Promise<OrganizationMemberType[]> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, subjectId);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select list_self_organization_memberships(${subjectId}) as result`,
    );
    return ListSelfOrganizationMembershipsResponse.parse({
      memberships: row?.result ?? [],
    }).memberships;
  });
}

export async function listSelfOrganizationInvitations(
  db: Database,
  input: { subjectId: string; cursor?: string; limit: number },
): Promise<{
  invitations: OrganizationInvitationType[];
  nextCursor: string | null;
}> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, input.subjectId);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select list_self_organization_invitations(
        ${input.subjectId},
        ${input.cursor ?? null}::uuid,
        ${input.limit}
      ) as result`,
    );
    const candidates = ListOrganizationInvitationsResponse.parse({
      invitations: row?.result ?? [],
    }).invitations;
    const hasMore = candidates.length > input.limit;
    const invitations = candidates.slice(0, input.limit);
    return ListOrganizationInvitationsPageResponse.parse({
      invitations,
      nextCursor: hasMore ? (invitations.at(-1)?.id ?? null) : null,
    });
  });
}

export async function getSelfOrganizationInvitation(
  db: Database,
  input: { subjectId: string; invitationId: string },
): Promise<OrganizationInvitationType> {
  return await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, input.subjectId);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select get_self_organization_invitation(
        ${input.subjectId},
        ${input.invitationId}::uuid
      ) as result`,
    );
    if (!row) throw new Error("Self organization invitation lookup returned no result");
    return OrganizationInvitation.parse(row.result);
  });
}

export async function listOrganizationMembers(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<OrganizationMemberType[]> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select list_organization_members(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId}
        ) as result`,
      );
      return ListOrganizationMembersResponse.parse({
        members: row?.result ?? [],
      }).members;
    },
  );
}

export async function listOrganizationAdministrationMembers(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<OrganizationAdministrationMemberType[]> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select list_organization_administration_members(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId}
        ) as result`,
      );
      return ListOrganizationAdministrationMembersResponse.parse({
        members: row?.result ?? [],
      }).members;
    },
  );
}

const MEMBER_NAMES_ROUTINE = "opengeni_private.list_organization_member_names_v1(uuid)";

/**
 * The names of the active people in the actor's organization, for any of its
 * members (owner, admin or member), or null while the deployment's database
 * still withholds the names list from the runtime (1211 creates it withheld;
 * a later migration grants it). The database refuses an actor who is not an
 * active member of exactly this organization (42501). Product users,
 * services and keys are never listed, and no email, role or status is
 * returned.
 */
export async function listOrganizationMemberNames(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<OrganizationMemberNameType[] | null> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      // A separate statement: EXECUTE is checked when a statement starts, so a
      // guard inside the calling statement would not avoid the permission error.
      const [granted] = await rawRows<{ granted: boolean | null }>(
        scopedDb,
        sql`select has_function_privilege(to_regprocedure(${MEMBER_NAMES_ROUTINE})::oid, 'EXECUTE')
          as granted`,
      );
      if (granted?.granted !== true) return null;
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select opengeni_private.list_organization_member_names_v1(
          ${input.organizationId}::uuid
        ) as result`,
      );
      return ListOrganizationMemberNamesResponse.parse({
        available: true,
        members: row?.result ?? [],
      }).members;
    },
  );
}

export async function updateOrganizationName(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    name: string;
    expectedUpdatedAt: string;
    operationId: string;
  },
): Promise<OrganizationSummaryType> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select update_organization_name(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId},
          ${input.name},
          ${input.expectedUpdatedAt}::timestamptz,
          ${input.operationId}::uuid
        ) as result`,
      );
      return OrganizationSummary.parse(row?.result);
    },
  );
}

export async function getOrganizationPrivateSessionSettings(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<OrganizationPrivateSessionSettingsType> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select get_organization_private_session_settings(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId}
        ) as result`,
      );
      return OrganizationPrivateSessionSettings.parse(row?.result);
    },
  );
}

export async function updateOrganizationPrivateSessionSettings(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    enabled: boolean;
    expectedVersion: number;
    operationId: string;
  },
): Promise<OrganizationPrivateSessionSettingsType> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select update_organization_private_session_settings(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId},
          ${input.enabled},
          ${input.expectedVersion}::bigint,
          ${input.operationId}::uuid
        ) as result`,
      );
      return OrganizationPrivateSessionSettings.parse(row?.result);
    },
  );
}

export async function listOrganizationInvitations(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    cursor?: string;
    limit: number;
  },
): Promise<{
  invitations: OrganizationInvitationType[];
  nextCursor: string | null;
}> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select list_organization_invitations(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId},
          ${input.cursor ?? null}::uuid,
          ${input.limit}
        ) as result`,
      );
      const candidates = ListOrganizationInvitationsResponse.parse({
        invitations: row?.result ?? [],
      }).invitations;
      const hasMore = candidates.length > input.limit;
      const invitations = candidates.slice(0, input.limit);
      return ListOrganizationInvitationsPageResponse.parse({
        invitations,
        nextCursor: hasMore ? (invitations.at(-1)?.id ?? null) : null,
      });
    },
  );
}

export async function getOrganizationInvitationForAdministration(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    invitationId: string;
  },
): Promise<OrganizationInvitationType> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select get_organization_invitation_for_administration(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId},
          ${input.invitationId}::uuid
        ) as result`,
      );
      return OrganizationInvitation.parse(row?.result);
    },
  );
}

export async function createOrganizationInvitation(
  db: Database,
  input: CommandBase & {
    targetSubjectId: string | null;
    targetEmail: string;
    targetName?: string;
    initialWorkspaceIds?: string[];
    role: OrganizationMembershipRole;
    expiresAt: string;
    /**
     * The Console role the person gets when they accept (members only; the
     * caller checked that the actor may set it). Written in the invitation's
     * own transaction, so the invitation never exists without it.
     */
    consoleRole?: Exclude<ConsoleMemberRole, "none">;
  },
): Promise<OrganizationInvitationType> {
  const { consoleRole, ...rest } = input;
  const command = { action: "invite", ...rest };
  const result = await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select create_organization_invitation_v2(
          ${JSON.stringify(command)}::jsonb
        ) as result`,
      );
      if (!row) throw new Error("Organization invitation command returned no result");
      const invitationId = (row.result as { id?: unknown } | null)?.id;
      if (consoleRole && typeof invitationId === "string") {
        await setConsoleMemberRole(scopedDb, {
          accountId: input.organizationId,
          target: { invitationId },
          role: consoleRole,
          actorSubjectId: input.actorSubjectId,
          actorLabel: null,
        });
      }
      return row.result;
    },
  );
  return OrganizationInvitation.parse(result);
}

export async function bindPendingOrganizationInvitationsForVerifiedEmail(
  db: Database,
  input: { subjectId: string; email: string },
): Promise<number> {
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await setSubjectRlsContext(txDb, input.subjectId);
    const [row] = await rawRows<{ result: number | string }>(
      txDb,
      sql`select bind_pending_organization_invitations_for_verified_email(
        ${input.subjectId}::text, ${input.email}::text
      ) as result`,
    );
    return Number(row?.result ?? 0);
  });
}

export async function acceptOrganizationInvitation(
  db: Database,
  input: CommandBase & { invitationId: string; expectedRevision: number },
): Promise<{
  invitation: OrganizationInvitationType;
  membership: OrganizationMemberType;
}> {
  // `accept` inserts the invited human's personal workspace, so like
  // suspend/offboard it acquires workspace rows and can be inside a lock cycle
  // with an ordinary workspace writer. It needs the identical replay.
  const command = { action: "accept", ...input };
  const result = await withOrganizationLifecycleDeadlockReplay(async () =>
    withRlsContext(db, { accountId: input.organizationId, workspaceId: null }, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select accept_organization_invitation_v2(
            ${JSON.stringify(command)}::jsonb
          ) as result`,
      );
      if (!row) throw new Error("Organization invitation acceptance returned no result");
      // Their Console role becomes the invitation's (none when it carried
      // none), in this transaction, once per invitation.
      const subjectId = (row.result as { membership?: { subjectId?: unknown } } | null)?.membership
        ?.subjectId;
      if (typeof subjectId === "string" && subjectId.startsWith("user:")) {
        await applyInvitationConsoleRole(scopedDb, {
          accountId: input.organizationId,
          invitationId: input.invitationId,
          subjectId,
        });
      }
      return row.result;
    }),
  );
  return {
    invitation: OrganizationInvitation.parse((result as { invitation?: unknown }).invitation),
    membership: OrganizationMember.parse((result as { membership?: unknown }).membership),
  };
}

export async function revokeOrganizationInvitation(
  db: Database,
  input: CommandBase & { invitationId: string; expectedRevision: number },
): Promise<OrganizationInvitationType> {
  return OrganizationInvitation.parse(
    await runCommand(db, { action: "revoke_invitation", ...input }),
  );
}

export async function updateOrganizationMember(
  db: Database,
  input: CommandBase & {
    membershipId: string;
    transition:
      | UpdateOrganizationMemberRequest
      | { kind: "leave"; expectedAuthorizationRevision: number; role?: never; reason?: never };
  },
): Promise<OrganizationMemberType> {
  const { transition, ...base } = input;
  const command = {
    action: transition.kind,
    ...base,
    expectedAuthorizationRevision: transition.expectedAuthorizationRevision,
    ...(transition.role === undefined ? {} : { role: transition.role }),
    ...(transition.reason === undefined ? {} : { reason: transition.reason }),
  };
  return await withOrganizationLifecycleDeadlockReplay(async () =>
    db.transaction(async (tx) => {
      const offboard = transition.kind === "offboard" || transition.kind === "leave";
      if (transition.kind === "suspend" || offboard) {
        const settlements = await prepareOrganizationMembershipProtocolSettlements(
          tx as unknown as Database,
          command,
        );
        await settleOrganizationMembershipProtocols(tx as unknown as Database, settlements);
      }
      const member = OrganizationMember.parse(await runCommand(tx as unknown as Database, command));
      // A person who leaves loses every key that acts as them here, so
      // rejoining later never revives one. Suspension keeps keys: they stop
      // working while suspended because each request rechecks membership.
      if (offboard && member.status === "revoked")
        await revokePersonalApiKeysForOwner(tx as unknown as Database, {
          accountId: member.organizationId,
          ownerSubjectId: member.subjectId,
        });
      // A Console role belongs to a member with their current organization
      // role: a new role or leaving resets it, in this transaction, so it
      // can't outlive the change (docs/opengeni-console.md, "Roles").
      if ((transition.kind === "change_role" || offboard) && member.subjectId.startsWith("user:")) {
        await clearConsoleMemberRole(tx as unknown as Database, {
          accountId: member.organizationId,
          subjectId: member.subjectId,
          actorSubjectId: input.actorSubjectId,
          actorLabel: null,
          reason: offboard ? "member_offboarded" : "organization_role_changed",
        });
      }
      // An offboarded end user's stored tool logins (every workspace) and
      // display profile are erased with them (Console agents).
      if (offboard && member.status === "revoked")
        await eraseEndUserToolData(tx as unknown as Database, {
          accountId: member.organizationId,
          subjectId: member.subjectId,
          workspaceId: null,
          includeProfile: true,
          actorSubjectId: input.actorSubjectId,
          reason: "organization_member_offboarded",
        });
      return member;
    }),
  );
}

export async function getOrganizationRetentionPolicy(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<OrganizationRetentionPolicyType> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select get_organization_retention_policy(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId}
        ) as result`,
      );
      return OrganizationRetentionPolicy.parse(row?.result);
    },
  );
}

export async function updateOrganizationRetentionPolicy(
  db: Database,
  input: CommandBase & {
    mode: "retain" | "delete_after";
    retentionDays: number | null;
    expectedVersion: number;
  },
): Promise<OrganizationRetentionPolicyType> {
  return OrganizationRetentionPolicy.parse(await runCommand(db, { action: "retention", ...input }));
}

async function runRetentionCapability<T>(
  db: Database,
  organizationId: string,
  query: (scopedDb: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: organizationId, workspaceId: null },
    async (scopedDb) => await query(scopedDb),
  );
}

export async function previewOrganizationRetentionDeletions(
  db: Database,
  input: { organizationId: string; limit?: number },
): Promise<OrganizationRetentionDeletionPreviewType[]> {
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    const [row] = await rawRows<{ result: unknown }>(
      scopedDb,
      sql`select preview_organization_retention_deletions(
        ${input.organizationId}::uuid, ${input.limit ?? 25}
      ) as result`,
    );
    return OrganizationRetentionDeletionPreview.array().parse(row?.result ?? []);
  });
}

export async function claimOrganizationRetentionDeletion(
  db: Database,
  input: {
    organizationId: string;
    operationId: string;
    excludedMembershipIds?: string[];
  },
): Promise<OrganizationRetentionDeletionClaimType | null> {
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    const excludedMembershipIds = input.excludedMembershipIds ?? [];
    const excludedMembershipArray =
      excludedMembershipIds.length === 0
        ? sql`ARRAY[]::uuid[]`
        : sql`ARRAY[${sql.join(
            excludedMembershipIds.map((membershipId) => sql`${membershipId}::uuid`),
            sql`, `,
          )}]::uuid[]`;
    const [row] = await rawRows<{ result: unknown }>(
      scopedDb,
      sql`select claim_organization_retention_deletion(
        ${input.organizationId}::uuid, ${input.operationId}::uuid,
        ${excludedMembershipArray}
      ) as result`,
    );
    return row?.result === null || row?.result === undefined
      ? null
      : OrganizationRetentionDeletionClaim.parse(row.result);
  });
}

export async function listOrganizationRetentionDeletionObjects(
  db: Database,
  input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectBucket: string;
    limit?: number;
  },
): Promise<OrganizationRetentionDeletionObjectType[]> {
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    const [row] = await rawRows<{ result: unknown }>(
      scopedDb,
      sql`select list_organization_retention_deletion_objects(
        ${input.organizationId}::uuid,
        ${input.membershipId}::uuid,
        ${input.operationId}::uuid,
        ${input.objectBucket},
        ${input.limit ?? 100}
      ) as result`,
    );
    return OrganizationRetentionDeletionObject.array().parse(row?.result ?? []);
  });
}

export async function recordOrganizationRetentionObjectDeleted(
  db: Database,
  input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectKind: OrganizationRetentionDeletionObjectType["objectKind"];
    sourceId: string;
    objectBucket: string;
    objectKey: string;
    siteSqlHandled?: boolean;
  },
): Promise<boolean> {
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    const [row] = await rawRows<{ result: boolean }>(
      scopedDb,
      sql`select record_organization_retention_object_deleted(
        ${input.organizationId}::uuid,
        ${input.membershipId}::uuid,
        ${input.operationId}::uuid,
        ${input.objectKind},
        ${input.objectKind === "site_sql" && input.siteSqlHandled ? `site-sql-confirmed:${input.sourceId}` : input.sourceId},
        ${input.objectBucket},
        ${input.objectKey}
      ) as result`,
    );
    return row?.result === true;
  });
}

export async function failOrganizationRetentionDeletion(
  db: Database,
  input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    reasonCode: string;
  },
): Promise<boolean> {
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    const [row] = await rawRows<{ result: boolean }>(
      scopedDb,
      sql`select fail_organization_retention_deletion(
        ${input.organizationId}::uuid,
        ${input.membershipId}::uuid,
        ${input.operationId}::uuid,
        ${input.reasonCode}
      ) as result`,
    );
    return row?.result === true;
  });
}

/** How many chats, recordings, editable artifacts and apps one step takes. */
export const ORGANIZATION_RETENTION_STEP_LIMIT = 200;

/**
 * One step of deleting the rows of a member whose retention period has ended.
 * A member can have thousands of chats: each step takes a part and commits,
 * and says `in_progress` until the last one.
 */
export async function finalizeOrganizationRetentionDeletion(
  db: Database,
  input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectBucket: string;
    stepLimit?: number;
  },
): Promise<
  OrganizationRetentionDatabaseFinalizationType | OrganizationRetentionDatabaseProgressType
> {
  const stepLimit = input.stepLimit ?? ORGANIZATION_RETENTION_STEP_LIMIT;
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    await scopedDb.execute(
      sql`select set_config('opengeni.retention_step_limit', ${String(stepLimit)}, true)`,
    );
    const [row] = await rawRows<{ result: unknown }>(
      scopedDb,
      sql`select finalize_organization_retention_deletion(
        ${input.organizationId}::uuid,
        ${input.membershipId}::uuid,
        ${input.operationId}::uuid,
        ${input.objectBucket}
      ) as result`,
    );
    const progress = OrganizationRetentionDatabaseProgress.safeParse(row?.result);
    return progress.success
      ? progress.data
      : OrganizationRetentionDatabaseFinalization.parse(row?.result);
  });
}

/**
 * Asks the sandboxes that keep a leaver's chats from going to shut down, as
 * deleting such a chat does. One that somebody still works in is left alone.
 */
export async function endOrganizationRetentionSandboxes(
  db: Database,
  input: {
    organizationId: string;
    groups: OrganizationRetentionDatabaseProgressType["busyGroups"];
  },
): Promise<void> {
  for (const workspaceId of new Set(input.groups.map((group) => group.workspaceId))) {
    const groupIds = input.groups
      .filter((group) => group.workspaceId === workspaceId)
      .map((group) => group.sandboxGroupId);
    await withRlsContext(db, { accountId: input.organizationId, workspaceId }, async (scopedDb) => {
      await scopedDb.execute(sql`
        select lease.id from sandbox_leases lease
        where lease.workspace_id = ${workspaceId}::uuid
          and lease.sandbox_group_id in (${sql.join(
            groupIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
        order by lease.id for update
      `);
      await requestComputeGroupEndTx(scopedDb, { workspaceId, sandboxGroupIds: groupIds });
    });
  }
}

export async function completeOrganizationRetentionDeletion(
  db: Database,
  input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectBucket: string;
  },
): Promise<OrganizationRetentionDeletionResultType> {
  return await runRetentionCapability(db, input.organizationId, async (scopedDb) => {
    const [row] = await rawRows<{ result: unknown }>(
      scopedDb,
      sql`select complete_organization_retention_deletion(
        ${input.organizationId}::uuid,
        ${input.membershipId}::uuid,
        ${input.operationId}::uuid,
        ${input.objectBucket}
      ) as result`,
    );
    return OrganizationRetentionDeletionResult.parse(row?.result);
  });
}
