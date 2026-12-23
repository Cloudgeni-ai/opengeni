// Every command that gives or takes access, run once under a database owner that
// bypasses row security and once under the documented one that does not, on two
// organizations with the same people, chats and work. Both must be left with the
// same rows. Before migration 2121 suspending, offboarding, leaving, removing
// from a workspace and narrowing a machine skipped sessions the second owner
// could not see, and reported success.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type postgres from "postgres";
import {
  acceptOrganizationInvitation,
  addSessionSystemUpdate,
  changeMachineAudience,
  claimSessionWorkForAttempt,
  createOrganizationInvitation,
  createScheduledTask,
  createSession,
  ensureManagedAccessForUser,
  initializeSessionStartAtomically,
  listSelfOrganizationMemberships,
  materializeGoalContinuation,
  putOrganizationWorkspaceMember,
  removeEnrollment,
  removeWorkspaceMember,
  revokeOrganizationWorkspaceMember,
  startAccountDeletion,
  transitionSessionVisibility,
  updateOrganizationMember,
  updateOrganizationPrivateSessionSettings,
  updateOrganizationWorkspace,
  type DbClient,
} from "../src";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import {
  acquireOwnerPostureDatabase,
  documentedCheck,
  ownerPostures,
  readAccountState,
  stateDifference,
  underOwnerPosture,
  type AccountState,
  type OwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

let database: OwnerPostureDatabase;

beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("membership-commands-owner-posture");
}, 300_000);

afterAll(async () => {
  await database?.release();
}, 180_000);

type Organization = Awaited<ReturnType<typeof organization>>;

/** A member with every kind of work a membership command has to stop. */
async function organization(client: DbClient) {
  const db = client.db;
  const admin = database.admin;
  const names: Record<string, string> = {};
  const name = (value: string, label: string) => {
    names[value] = `<${label}>`;
    return value;
  };
  const person = async (label: string) => {
    const userId = name(`posture-${label}-${crypto.randomUUID()}`, label);
    await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: label,
    });
    return `user:${userId}`;
  };
  const owner = await person("owner");
  const member = await person("member");
  const other = await person("other");
  const [ownerMembership] = await listSelfOrganizationMemberships(db, owner);
  const accountId = name(ownerMembership!.organizationId, "account");
  name(ownerMembership!.id, "owner membership");
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  await admin`
    insert into organization_private_session_settings (
      account_id, enabled, version, updated_by_membership_id
    ) values (${accountId}, true, 1, null)
    on conflict (account_id) do update set enabled = true`;
  const join = async (subjectId: string) => {
    const invitation = await createOrganizationInvitation(db, {
      organizationId: accountId,
      actorSubjectId: owner,
      operationId: crypto.randomUUID(),
      targetSubjectId: subjectId,
      targetEmail: `${subjectId.slice(5)}@example.test`,
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    return (
      await acceptOrganizationInvitation(db, {
        organizationId: accountId,
        actorSubjectId: subjectId,
        operationId: crypto.randomUUID(),
        invitationId: invitation.id,
        expectedRevision: invitation.revision,
      })
    ).membership;
  };
  const membership = await join(member);
  const otherMembership = await join(other);
  name(membership.id, "membership");
  name(otherMembership.id, "other membership");
  const [personal] = await admin<{ id: string }[]>`
    select personal_workspace_id as id from organization_memberships where id = ${membership.id}`;
  const personalWorkspaceId = name(personal!.id, "personal workspace");
  const workspaceId = name(crypto.randomUUID(), "workspace");
  await admin`
    insert into workspaces (id, account_id, name, external_source, external_id)
    values (${workspaceId}, ${accountId}, 'Shared', 'test', ${crypto.randomUUID()})`;
  await admin`
    insert into workspace_inference_controls (account_id, workspace_id)
    values (${accountId}, ${workspaceId})`;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values
      (${accountId}, ${workspaceId}, ${owner}, 'owner', '["workspace:admin"]'::jsonb),
      (${accountId}, ${workspaceId}, ${member}, 'member',
        '["sessions:read","sessions:create","sessions:control"]'::jsonb),
      (${accountId}, ${workspaceId}, ${other}, 'member',
        '["sessions:read","sessions:create","sessions:control"]'::jsonb)`;

  const chat = async (
    label: string,
    input: {
      subjectId: string;
      visibility: "user_private" | "workspace_shared";
      workspaceId?: string;
      metadata?: Record<string, unknown>;
      run?: boolean;
    },
  ) => {
    const scope = { accountId, workspaceId: input.workspaceId ?? workspaceId };
    const session = await createSession(db, {
      ...scope,
      initialMessage: `${label} prompt`,
      resources: [],
      metadata: input.metadata ?? {},
      createdBy: { kind: "subject", subjectId: input.subjectId },
      subjectId: input.subjectId,
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: input.visibility,
    } as never);
    name(session.id, label);
    await initializeSessionStartAtomically(db, {
      ...scope,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    } as never);
    let attemptId: string | null = null;
    if (input.run) {
      attemptId = name(crypto.randomUUID(), `${label} attempt`);
      const claimed = await claimSessionWorkForAttempt(db, scope.workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.reason}`);
    }
    const [turn] = await admin<{ id: string }[]>`
      select id from session_turns where session_id = ${session.id}`;
    name(turn!.id, `${label} turn`);
    return { ...scope, id: session.id, turnId: turn!.id, attemptId };
  };

  const mine = { subjectId: member, visibility: "user_private" as const };
  const running = await chat("private running", { ...mine, run: true });
  const waiting = await chat("private waiting", { ...mine, run: true });
  const queued = await chat("private queued", mine);
  const personalChat = await chat("personal running", {
    ...mine,
    workspaceId: personalWorkspaceId,
    run: true,
  });
  const siteId = name(crypto.randomUUID(), "app");
  const appChat = await chat("app running", {
    ...mine,
    metadata: { _opengeniSiteOrigin: { siteId, title: "App" } },
    run: true,
  });
  const appQueued = await chat("app queued", {
    ...mine,
    metadata: { _opengeniSiteOrigin: { siteId, title: "App" } },
  });
  const shared = await chat("shared running", {
    subjectId: member,
    visibility: "workspace_shared",
    run: true,
  });
  const othersPrivate = await chat("others private", {
    subjectId: other,
    visibility: "user_private",
    run: true,
  });
  const othersShared = await chat("others shared", {
    subjectId: other,
    visibility: "workspace_shared",
    run: true,
  });

  // The rest of what a chat can hold, written the way its own paths leave it.
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const each of [running, waiting, queued, personalChat, appChat, shared, othersPrivate]) {
      await attachWork(tx, each, each === othersPrivate ? other : member);
    }
    await waitForAnswer(tx, waiting);
    const membershipOf = async (id: string, scope: typeof running) => {
      const authorityId = crypto.randomUUID();
      await tx`
        insert into organization_user_resource_authorities (
          id, account_id, organization_membership_id, resource_kind, resource_id,
          origin_workspace_id, status
        ) values (${authorityId}, ${accountId}, ${id}, 'test_resource', ${crypto.randomUUID()},
          ${scope.workspaceId}, 'active')`;
      await tx`
        insert into organization_user_resource_grants (
          account_id, authority_id, owner_organization_membership_id, workspace_id,
          session_id, action, mode, context, authority_epoch, status
        ) values
          (${accountId}, ${authorityId}, ${id}, ${scope.workspaceId}, ${scope.id}, 'use',
            'session', 'user_private', 1, 'active'),
          (${accountId}, ${authorityId}, ${id}, ${scope.workspaceId}, null, 'use',
            'always', 'user_private', null, 'active')`;
    };
    await membershipOf(membership.id, running);
    await membershipOf(otherMembership.id, othersPrivate);
    // Held by the other member, for one of this member's chats.
    await tx`
      insert into organization_user_resource_grants (
        account_id, authority_id, owner_organization_membership_id, workspace_id,
        session_id, action, mode, context, authority_epoch, status
      ) values (${accountId}, ${crypto.randomUUID()}, ${otherMembership.id}, ${workspaceId},
        ${queued.id}, 'use', 'session', 'user_private', 1, 'active')`;
    // A turn this member sent to another member's chat.
    await tx`
      update session_turns set initiating_human_subject_id = ${member}
      where id = ${othersShared.turnId}`;
  });

  const schedule = async (label: string, subjectId: string, reusableSessionId?: string) => {
    const task = await createScheduledTask(db, {
      accountId,
      workspaceId,
      name: label,
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `posture-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: label, resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId },
    } as never);
    name(task.id, label);
    if (reusableSessionId) {
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`
          update scheduled_tasks set run_mode = 'reusable_session',
            reusable_session_id = ${reusableSessionId}
          where id = ${task.id}`;
      });
    }
  };
  await schedule("schedule", member);
  await schedule("schedule in a private chat", member, queued.id);
  await schedule("schedule in an app chat", member, appQueued.id);
  await schedule("others schedule", other, othersPrivate.id);

  return {
    accountId,
    workspaceId,
    owner,
    member,
    other,
    membership,
    names,
    chats: { running, queued, personalChat, appChat, appQueued, shared, othersPrivate },
    name,
  };
}

/** Sorts after any generated id, so a chat's two turns always end in the same order. */
const lastId = () => `ffffffff${crypto.randomUUID().slice(8)}`;

async function attachWork(
  tx: postgres.TransactionSql,
  chat: { accountId: string; workspaceId: string; id: string; turnId: string },
  subjectId: string,
) {
  const { accountId, workspaceId, id } = chat;
  await tx`
    insert into session_turns (
      id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id, status,
      position, prompt, model, reasoning_effort, latency_mode, sandbox_backend, initiator_kind,
      initiator_subject_id, initiating_human_subject_id, subscription_authority
    ) select ${lastId()}::uuid, account_id, workspace_id, session_id, gen_random_uuid(), temporal_workflow_id,
      'queued', 50, 'next', 'test-model', 'medium', 'standard', 'none', 'subject',
      ${subjectId}, ${subjectId}, subscription_authority
    from session_turns where id = ${chat.turnId}`;
  await tx`
    insert into session_goals (account_id, workspace_id, session_id, text)
    values (${accountId}, ${workspaceId}, ${id}, 'goal')`;
  await tx`
    insert into session_system_updates (
      account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key, summary,
      payload
    ) values (${accountId}, ${workspaceId}, ${id}, 'agent_message', 'info', 'source',
      ${crypto.randomUUID()}, 'pending', '{"type":"agent_message"}'::jsonb)`;
  await tx`
    insert into session_system_update_outbox (
      account_id, workspace_id, source_session_id, target_session_id, dedupe_key, kind,
      classification, source_id, summary, payload
    ) values (${accountId}, ${workspaceId}, ${id}, ${id}, ${crypto.randomUUID()},
      'child_progress', 'info', 'source', 'progress', '{"type":"child_progress"}'::jsonb)`;
  await tx`
    insert into session_pins (account_id, workspace_id, session_id, subject_id, pinned, pinned_at)
    values (${accountId}, ${workspaceId}, ${id}, ${subjectId}, true, now())`;
  const realtimeId = crypto.randomUUID();
  await tx`
    insert into session_realtime_modes (
      id, account_id, workspace_id, session_id, operation_id, owner_subject_id,
      browser_instance_id, owner_key_hash, model, state, lease_expires_at, last_heartbeat_at
    ) values (${realtimeId}, ${accountId}, ${workspaceId}, ${id}, ${crypto.randomUUID()},
      ${subjectId}, 'browser', ${"a".repeat(64)}, 'opengeni-azure/gpt-live-1', 'active',
      now() + interval '1 hour', now())`;
  await tx`
    insert into session_realtime_connections (
      account_id, workspace_id, session_id, realtime_id, operation_id, connection_epoch
    ) values (${accountId}, ${workspaceId}, ${id}, ${realtimeId}, ${crypto.randomUUID()}, 1)`;
}

/** Its turn waits for the person: no live attempt, an open tool call and a question. */
async function waitForAnswer(
  tx: postgres.TransactionSql,
  chat: {
    accountId: string;
    workspaceId: string;
    id: string;
    turnId: string;
    attemptId: string | null;
  },
) {
  const { accountId, workspaceId, id, turnId } = chat;
  await tx`
    update session_turns set status = 'requires_action', active_attempt_id = null
    where id = ${turnId}`;
  await tx`
    update session_turn_attempts set state = 'closed', outcome = 'requires_action',
      closed_at = now(), quiesced_at = now()
    where turn_id = ${turnId}`;
  await tx`update sessions set status = 'requires_action' where id = ${id}`;
  await tx`
    insert into session_pending_tool_calls (
      account_id, workspace_id, session_id, turn_id, execution_generation, attempt_id, call_id,
      call_type, call_item, call_item_ordered
    ) values (${accountId}, ${workspaceId}, ${id}, ${turnId}, 1, ${chat.attemptId}, 'call-1',
      'function_call',
      '{"type":"function_call","callId":"call-1","name":"ask","arguments":"{}"}'::jsonb,
      '{"type":"function_call","callId":"call-1","name":"ask","arguments":"{}"}'::json)`;
  await tx`
    insert into session_human_input_requests (
      account_id, workspace_id, session_id, turn_id, turn_generation, creation_attempt_id,
      tool_call_id, questions
    ) values (${accountId}, ${workspaceId}, ${id}, ${turnId}, 1, ${chat.attemptId}, 'call-1',
      '[]'::jsonb)`;
  await tx`
    insert into session_system_updates (
      account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key, summary,
      payload, state, delivered_turn_id, delivered_at, delivered_history_item_id
    ) values (${accountId}, ${workspaceId}, ${id}, 'agent_message', 'info', 'source',
      ${crypto.randomUUID()}, 'delivered', '{"type":"agent_message"}'::jsonb, 'delivered',
      ${turnId}, now(), ${crypto.randomUUID()})`;
  await tx`
    insert into agent_run_states (
      account_id, workspace_id, session_id, turn_id, state_version, serialized_run_state
    ) values (${accountId}, ${workspaceId}, ${id}, ${turnId}, 1, '{}')`;
  await tx`
    insert into interaction_interventions (
      account_id, workspace_id, resource_kind, resource_id, target_id, controller_generation,
      target_generation, kind, reason, originating_session_id, originating_turn_id, operation_id,
      expires_at
    ) values (${accountId}, ${workspaceId}, 'browser_session', ${crypto.randomUUID()}, 'tab',
      '1', '1', 'confirmation', 'confirm', ${id}, ${turnId}, ${crypto.randomUUID()},
      now() + interval '1 hour')`;
}

async function transition(
  client: DbClient,
  org: Organization,
  kind: "suspend" | "reactivate" | "offboard" | "leave" | "change_role",
) {
  const [current] = await database.admin<{ revision: number }[]>`
    select authorization_revision::int as revision from organization_memberships
    where id = ${org.membership.id}`;
  await updateOrganizationMember(client.db, {
    organizationId: org.accountId,
    actorSubjectId: kind === "leave" ? org.member : org.owner,
    operationId: crypto.randomUUID(),
    membershipId: org.membership.id,
    transition: {
      kind,
      expectedAuthorizationRevision: current!.revision,
      ...(kind === "change_role" ? { role: "admin" } : {}),
    },
  } as never);
}

/** A workspace machine that chats of both members run on. */
async function machineInUse(org: Organization) {
  const { accountId, workspaceId } = org;
  const machine = await database.admin.begin(async (tx) => {
    await tx`select
      set_config('opengeni.account_id', ${accountId}, true),
      set_config('opengeni.workspace_id', ${workspaceId}, true),
      set_config('opengeni.subject_id', ${org.owner}, true)`;
    const [row] = await tx<{ enrollmentId: string; sandboxId: string }[]>`
      select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
      from finalize_scoped_enrollment(${accountId}::uuid, ${workspaceId}::uuid, 'workspace',
        ${`ed25519:${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', 'Build box', false)`;
    return row!;
  });
  org.name(machine.enrollmentId, "enrollment");
  org.name(machine.sandboxId, "sandbox");
  const { running, queued, appChat, appQueued, shared, othersPrivate } = org.chats;
  await database.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      update sessions set active_sandbox_id = ${machine.sandboxId}
      where id in ${tx([running, queued, appChat, appQueued, shared, othersPrivate].map(({ id }) => id))}`;
  });
  return machine;
}

const commands: Record<string, (client: DbClient, org: Organization) => Promise<unknown>> = {
  "no command": async () => undefined,
  suspend: async (client, org) => await transition(client, org, "suspend"),
  "suspend, then reactivate": async (client, org) => {
    await transition(client, org, "suspend");
    await transition(client, org, "reactivate");
  },
  "suspend, then offboard": async (client, org) => {
    await transition(client, org, "suspend");
    await transition(client, org, "offboard");
  },
  offboard: async (client, org) => await transition(client, org, "offboard"),
  leave: async (client, org) => await transition(client, org, "leave"),
  "change role": async (client, org) => await transition(client, org, "change_role"),
  "remove from workspace": async (client, org) =>
    await removeWorkspaceMember(client.db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      actorSubjectId: org.owner,
      targetSubjectId: org.member,
    }),
  "remove from workspace as organization administrator": async (client, org) => {
    const [seat] = await database.admin<{ at: string }[]>`
      select to_json(updated_at) #>> '{}' as at from workspace_memberships
      where workspace_id = ${org.workspaceId} and subject_id = ${org.member}`;
    await revokeOrganizationWorkspaceMember(client.db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      workspaceId: org.workspaceId,
      targetOrganizationMembershipId: org.membership.id,
      expectedUpdatedAt: seat!.at,
      operationId: crypto.randomUUID(),
    });
  },
  "change workspace access": async (client, org) => {
    const [seat] = await database.admin<{ at: string }[]>`
      select to_json(updated_at) #>> '{}' as at from workspace_memberships
      where workspace_id = ${org.workspaceId} and subject_id = ${org.member}`;
    await putOrganizationWorkspaceMember(client.db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      workspaceId: org.workspaceId,
      targetOrganizationMembershipId: org.membership.id,
      access: {
        role: "viewer",
        expectedUpdatedAt: seat!.at,
        operationId: crypto.randomUUID(),
      } as never,
    });
  },
  "rename workspace": async (client, org) => {
    const [workspace] = await database.admin<{ at: string }[]>`
      select to_json(updated_at) #>> '{}' as at from workspaces where id = ${org.workspaceId}`;
    await updateOrganizationWorkspace(client.db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      workspaceId: org.workspaceId,
      name: "Renamed",
      expectedUpdatedAt: workspace!.at,
      operationId: crypto.randomUUID(),
    });
  },
  "turn private chats off": async (client, org) => {
    const [settings] = await database.admin<{ version: number }[]>`
      select version::int as version from organization_private_session_settings
      where account_id = ${org.accountId}`;
    await updateOrganizationPrivateSessionSettings(client.db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      enabled: false,
      expectedVersion: settings!.version,
      operationId: crypto.randomUUID(),
    });
  },
  "share a private chat": async (client, org) => {
    await transitionSessionVisibility(client.db, {
      workspaceId: org.workspaceId,
      sessionId: org.chats.queued.id,
      actorSubjectId: org.member,
      targetVisibility: "workspace_shared",
      expectedAuthorityEpoch: 1,
      operationKey: crypto.randomUUID(),
    });
  },
  "make a machine only mine": async (client, org) => {
    const { enrollmentId } = await machineInUse(org);
    const [enrollment] = await database.admin<{ generation: number }[]>`
      select generation::int as generation from enrollments where id = ${enrollmentId}`;
    const changed = await changeMachineAudience(client.db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      subjectId: org.owner,
      enrollmentId,
      target: "only_me",
      ownerSubjectId: org.owner,
      expectedGeneration: enrollment!.generation,
    });
    if (changed.outcome !== "changed") throw new Error(JSON.stringify(changed));
  },
  "remove a machine": async (client, org) => {
    const { enrollmentId } = await machineInUse(org);
    await removeEnrollment(client.db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      enrollmentId,
      operationKey: crypto.randomUUID(),
      subjectId: org.owner,
    });
  },
  "delete my account": async (client, org) => {
    const userId = org.member.slice(5);
    await database.admin`
      insert into auth_users (id, name, email, email_verified)
      values (${userId}, 'member', ${`${userId}@example.test`}, true)`;
    await database.admin`
      insert into auth_identities (id, user_id, provider_id, account_id)
      values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
    await synchronizeCanonicalHumanLoginBindings(client.db, userId);
    const { activeIdentity, loginBindings } = await getCanonicalHumanIdentityProjection(
      client.db,
      userId,
    );
    const sessionId = crypto.randomUUID();
    await database.admin`
      insert into auth_sessions (id, user_id, token, expires_at, identity_id, identity_revision,
        auth_revision, login_binding_id, login_binding_revision)
      values (${sessionId}, ${userId}, ${sessionId}, now() + interval '1 hour',
        ${activeIdentity.id}, ${activeIdentity.identityRevision}, ${activeIdentity.authRevision},
        ${loginBindings[0]!.id}, ${loginBindings[0]!.revision})`;
    const deleted = await startAccountDeletion(client.db, {
      authUserId: userId,
      authSessionId: sessionId,
      operationId: crypto.randomUUID(),
    });
    if (!deleted.request) throw new Error(JSON.stringify(deleted));
  },
};

describe("a membership command does the same whether or not its owner bypasses row security", () => {
  for (const [label, command] of Object.entries(commands)) {
    test(
      label,
      async () => {
        const left: Partial<Record<OwnerPosture, AccountState>> = {};
        for (const posture of ownerPostures) {
          left[posture] = await underOwnerPosture(database, posture, async (client) => {
            const org = await organization(client);
            await command(client, org);
            return await readAccountState(database.admin, org.accountId, org.names);
          });
        }
        expect(stateDifference(left.bypassrls!, left.nobypassrls!)).toEqual({});
      },
      120_000,
    );
  }
});

// What docs/deployment.md tells an operator to do about people whose private
// chats a command before 2121 skipped.
describe("a member an earlier release suspended or offboarded without their private chats", () => {
  const claimGrant = { operation: "access_change", capability: "visibility:public.sessions" };
  const asBefore2121 = async (
    client: DbClient,
    org: Organization,
    kind: "suspend" | "offboard",
  ) => {
    const removed = await database.admin`
      delete from opengeni_private.maintenance_claim_grants
      where operation = ${claimGrant.operation} and capability = ${claimGrant.capability}
      returning 1`;
    expect(removed).toHaveLength(1);
    try {
      await transition(client, org, kind);
    } finally {
      await database.admin`
        insert into opengeni_private.maintenance_claim_grants ${database.admin(claimGrant)}`;
    }
  };
  const stillOpen = async (org: Organization) =>
    (await documentedCheck(database.admin, "People suspended or offboarded before 2121")).filter(
      (row) => row.account_id === org.accountId,
    );
  const skipped = (org: Organization, status: string) => ({
    account_id: org.accountId,
    membership_id: org.membership.id,
    status,
    still_open: { calls: 5, goals: 5, schedules: 2, turns: 11, updates: 5 },
  });
  /** Whether the next turn of a chat can start, without starting it. */
  const start = async (client: DbClient, chat: { id: string; workspaceId: string }) => {
    const undo = new Error("undo");
    let action = "";
    try {
      await client.db.transaction(async (tx) => {
        action = (
          await claimSessionWorkForAttempt(tx as never, chat.workspaceId, {
            sessionId: chat.id,
            workflowId: `session-${chat.id}`,
            workflowRunId: crypto.randomUUID(),
            attemptId: crypto.randomUUID(),
            dispatchId: crypto.randomUUID(),
            trigger: { kind: "next" },
          })
        ).action;
        throw undo;
      });
    } catch (error) {
      if (error === undo) return action;
      let cause = error as Error;
      while (cause.cause instanceof Error) cause = cause.cause;
      return cause.message;
    }
  };

  const refused = "initiating human lacks target-workspace membership";
  /** Everything a chat had waiting or running ended long ago; with `turns`, its messages too. */
  const ended = async (chat: { id: string; turnId: string }, turns: boolean) =>
    await database.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set status = 'cancelled', active_attempt_id = null,
          finished_at = now()
        where session_id = ${chat.id} and (id = ${chat.turnId} or ${turns})`;
      await tx`update session_turn_attempts set state = 'closed', outcome = 'cancelled',
        closed_at = now(), quiesced_at = now() where turn_id = ${chat.turnId}`;
      if (turns) await tx`delete from session_system_updates where session_id = ${chat.id}`;
      await tx`update sessions set status = ${turns ? "idle" : "queued"}, active_turn_id = null
        where id = ${chat.id}`;
    });
  type Chat = Organization["chats"]["queued"];
  /** A child chat this one started before ends now. */
  const childResult = async (client: DbClient, { accountId, workspaceId, id, turnId }: Chat) => {
    const childSessionId = crypto.randomUUID();
    const added = await addSessionSystemUpdate(client.db, {
      accountId,
      workspaceId,
      sessionId: id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child:${childSessionId}`,
      summary: "Child completed",
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: { parentSessionId: id, childSessionId, parentTurnId: turnId },
    });
    expect(added).toMatchObject({ added: true });
  };
  const goalContinues = async (client: DbClient, { accountId, workspaceId, id }: Chat) => {
    const continued = await materializeGoalContinuation(client.db, {
      accountId,
      workspaceId,
      sessionId: id,
      workflowId: `session-${id}`,
      budgetBlocked: null,
      policy: {
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        tools: [],
        sandboxBackend: "none",
      },
      prompt: () => "Continue",
    });
    expect(continued).toMatchObject({ action: "continue" });
  };

  // Whoever owns the database: an operator may change it at any time.
  for (const kind of ["suspend", "offboard"] as const)
    test(`${kind}: a message or goal that was skipped doesn't start, a result that comes later does`, async () => {
      const org = await underOwnerPosture(database, "nobypassrls", async (client) => {
        const created = await organization(client);
        await asBefore2121(client, created, kind);
        return created;
      });
      const { queued, appQueued, personalChat } = org.chats;
      const chats = [queued, appQueued, personalChat];
      const starts = async () => {
        const found: (string | undefined)[] = [];
        for (const posture of ownerPostures)
          for (const chat of chats)
            found.push(
              await underOwnerPosture(
                database,
                posture,
                async (client) => await start(client, chat),
              ),
            );
        return found;
      };
      const all = (outcome: string) => Array.from({ length: 6 }, () => outcome);
      await ended(personalChat, false);
      expect(await starts()).toEqual(all(refused));
      for (const chat of chats) await ended(chat, true);
      for (const chat of chats)
        await underOwnerPosture(database, "nobypassrls", async (client) => {
          await childResult(client, chat);
        });
      expect(await starts()).toEqual(all("claimed"));
      // A chat of theirs from an app counts as their own when it is shared too.
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        const shared = await tx`
          update sessions set visibility = 'workspace_shared'
          where id = ${appQueued.id} and site_access_root_id is not null returning 1`;
        expect(shared).toHaveLength(1);
        await tx`
          insert into session_goals (account_id, workspace_id, session_id, text)
          values (${org.accountId}, ${org.workspaceId}, ${appQueued.id}, 'goal')`;
      });
      for (const chat of chats) {
        await ended(chat, true);
        await underOwnerPosture(database, "nobypassrls", async (client) => {
          await goalContinues(client, chat);
        });
      }
      expect(await starts()).toEqual(all(refused));
      // A goal in a chat they shared goes on: it is the others' work too.
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set visibility = 'workspace_shared', site_access_root_id = null
          where id in ${tx(chats.map((chat) => chat.id))}`;
      });
      expect(await starts()).toEqual(all("claimed"));
    }, 240_000);

  test("a command leaves nothing the check counts", async () => {
    for (const posture of ownerPostures)
      for (const kind of ["suspend", "offboard"] as const)
        await underOwnerPosture(database, posture, async (client) => {
          const org = await organization(client);
          await transition(client, org, kind);
          expect(await stillOpen(org)).toEqual([]);
        });
  }, 180_000);

  test("reactivated and suspended again, or offboarded: nothing is left", async () => {
    for (const again of [["reactivate", "suspend"], ["offboard"]] as const)
      await underOwnerPosture(database, "nobypassrls", async (client) => {
        const org = await organization(client);
        await asBefore2121(client, org, "suspend");
        expect(await stillOpen(org)).toEqual([skipped(org, "suspended")]);
        for (const kind of again) await transition(client, org, kind);
        expect(await stillOpen(org)).toEqual([]);
      });
  }, 180_000);

  test("reactivated: only a turn in the Personal workspace could start", async () => {
    await underOwnerPosture(database, "nobypassrls", async (client) => {
      const org = await organization(client);
      const { queued, appQueued, personalChat } = org.chats;
      await ended(personalChat, false);
      await asBefore2121(client, org, "suspend");
      for (const chat of [queued, appQueued, personalChat])
        expect(await start(client, chat)).toBe(refused);
      await transition(client, org, "reactivate");
      for (const chat of [queued, appQueued]) expect(await start(client, chat)).toBe(refused);
      expect(await start(client, personalChat)).toBe("claimed");
      await transition(client, org, "suspend");
      expect(await stillOpen(org)).toEqual([]);
      expect(await start(client, personalChat)).not.toBe("claimed");
    });
  }, 120_000);

  test("offboarded: no membership command reaches the chats", async () => {
    await underOwnerPosture(database, "nobypassrls", async (client) => {
      const org = await organization(client);
      await asBefore2121(client, org, "offboard");
      for (const kind of ["suspend", "reactivate", "offboard"] as const)
        await expect(transition(client, org, kind)).rejects.toThrow();
      await removeWorkspaceMember(client.db, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        actorSubjectId: org.owner,
        targetSubjectId: org.member,
      });
      expect(await stillOpen(org)).toEqual([skipped(org, "revoked")]);
    });
  }, 120_000);
});
