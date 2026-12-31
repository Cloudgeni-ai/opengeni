import { isCodexBilledModel } from "@opengeni/codex";
import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  type ResourceRef,
  type Session,
  type SessionRemovedRepository,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  readTurnExecutionPolicyV1,
  resolveWorkspaceCodexCompactionDefault,
  withBundledSkillSelectionMetadata,
  withSessionUnattendedMetadata,
} from "@opengeni/contracts";
import { resolveSessionCodeSearchEnabled } from "@opengeni/contracts/code-search";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../schema";
import {
  agentRepositoriesToAttach,
  agentRepositoryAllowKey,
  withAgentRepositoryResources,
} from "../agent-session-repositories";
import { canonicalSecretPermissions } from "../canonical-secret-permissions";
import { codeSearchDeploymentPolicyForCreate } from "../code-search-policy";
import {
  type Database,
  type SessionActivityDatabase,
  currentSessionRlsActorInitiatingHumanSubjectId,
  rawRows,
  setSubjectRlsContext,
  withSessionActivityRlsContext,
  withSessionActivitySavepoint,
} from "../database";
import { scheduledTaskRunOwnerOnly } from "../event-triggers/occurrences";
import { allowedGitHubRepositoryIdsByInstallation } from "../github/installations";
import { withoutLapsedWorkspaceAccountBindings } from "../lapsed-workspace-account-bindings";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import { inheritedSessionOrgAgentInTransaction } from "../organization-agent-runtime";
import { assertActiveManagedHumanOrganizationMembership } from "../organization-membership-lifecycle";
import {
  MEETING_SUMMARY_POLICY_ROLE,
  MEETING_SUMMARY_RECORDING_METADATA_KEY,
  MEETING_SUMMARY_SUBJECT_ID,
  MEETING_SUMMARY_TOOLS,
} from "../recordings/meeting-summary";
import {
  bindScheduledTaskRunSessionInTransaction,
  getScheduledTaskRunAcceptedExecution,
} from "../scheduled-tasks/runs";
import { storeSessionSkills } from "../session-skill-sets";
import {
  closePrivateSessionCreateCapability,
  openPrivateChildSessionCreateCapability,
  openPrivateSessionCreateCapability,
} from "../session-tenancy";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { type FrozenTurnInitiator, creatorColumns } from "../turn-initiator";
import {
  ChannelNotFoundError,
  isSessionChannelFkViolation,
  translateSessionCreateError,
} from "./channels";
import { type SessionCreateInput, frozenSessionCreatorForInsert } from "./creation-input";
import {
  SessionCreateIdempotencyUnavailableError,
  SessionIdConflictError,
  assertSessionCreateReplayIdentity,
  existingSessionForCreateKey,
  lockSessionCreateIdempotencyKey,
  metadataWithAgentConfigCreateIdentity,
  metadataWithAgentLearningCreateIdentity,
  metadataWithSelectedInstalledSkillCreateIdentity,
} from "./creation-replay";
import { insertSessionMcpServers, sessionMcpServerMetadataForSessions } from "./mcp-servers";
import type { StoredSessionRowWithSkills } from "./row-types";
import {
  canonicalSessionRowsFromEventCursors,
  mapSessionWithControl,
  readSessionSkills,
  sessionRowWithSkillsColumns,
} from "./session-rows";
import {
  type SessionDepthPolicy,
  type SessionSpawnDenial,
  childSessionRemovedRepositories,
  existingSpawnDenialForKey,
  lockWorkspaceForSessionCreate,
  parentSessionCodeSearchEnabled,
  recordSessionSpawnDenial,
  resolveSessionDepthDecision,
} from "./spawn-depth";

/**
 * Whether accepted work runs under a credential restriction (for example
 * developer setup). Work continuing it may not borrow its connection
 * authority. Unreadable policy counts as restricted.
 */
export function carriesCredentialRestriction(
  initiatorContext: unknown,
  metadata: unknown,
): boolean {
  if (
    initiatorContext &&
    typeof initiatorContext === "object" &&
    Object.prototype.hasOwnProperty.call(initiatorContext, "credentialRestriction")
  ) {
    return true;
  }
  try {
    const policy = readTurnExecutionPolicyV1(metadata);
    return policy.kind === "valid" && policy.policy.credentialRestriction !== undefined;
  } catch {
    return true;
  }
}

export type DbSession = Session & SessionDepthPolicy;

export type SessionCreateSuccessResult = {
  denied: false;
  session: DbSession;
  created: boolean;
};

export type SessionCreateDeniedResult = {
  denied: true;
  created: false;
  denial: SessionSpawnDenial;
};

export type SessionCreateResult = SessionCreateSuccessResult | SessionCreateDeniedResult;

/** Thrown only after a denied create transaction has committed its evidence. */
export class SessionSpawnDeniedDbError extends Error {
  constructor(readonly denial: SessionSpawnDenial) {
    super(denial.code);
    this.name = "SessionSpawnDeniedDbError";
  }
}

/**
 * The built-in meeting summary's fence at creation. A session is one when it
 * carries the internal proof, or claims to be one by its creator, policy
 * role or metadata; then it must be exactly Opengeni's own chat for one
 * meeting: started by the meeting-summary service with no parent or shared
 * sandbox, no computer, resources, Skills or other servers, and only the
 * meeting_read and meeting_notes_save tools. Only me is for the owner of an
 * Only me meeting; a shared meeting gets a workspace chat.
 */
async function assertMeetingSummarySessionShape(
  tx: Database,
  input: SessionCreateInput,
  frozen: FrozenTurnInitiator,
): Promise<void> {
  const servicePrincipal =
    frozen.initiator.kind === "service" &&
    frozen.initiator.subjectId === MEETING_SUMMARY_SUBJECT_ID;
  const claimed =
    input.meetingSummary !== undefined ||
    servicePrincipal ||
    input.policyRole === MEETING_SUMMARY_POLICY_ROLE ||
    Object.hasOwn(input.metadata ?? {}, MEETING_SUMMARY_RECORDING_METADATA_KEY);
  if (!claimed) return;
  const proof = input.meetingSummary;
  const tools = new Set(input.firstPartyMcpTools ?? []);
  const exact =
    proof !== undefined &&
    servicePrincipal &&
    !input.createdByActor &&
    !input.parentSessionId &&
    !input.sandboxGroupId &&
    input.policyRole === MEETING_SUMMARY_POLICY_ROLE &&
    input.metadata?.[MEETING_SUMMARY_RECORDING_METADATA_KEY] === proof.recordingId &&
    input.createIdempotencyKey?.startsWith(`${MEETING_SUMMARY_SUBJECT_ID}:`) === true &&
    input.sandboxBackend === "none" &&
    input.resources.length === 0 &&
    (input.skills ?? []).length === 0 &&
    (input.bundledSkillIds ?? []).length === 0 &&
    (input.selectedInstalledSkillIds ?? []).length === 0 &&
    (input.mcpServers ?? []).length === 0 &&
    (input.personalConnectionDelegations ?? []).length === 0 &&
    !input.rigId &&
    (input.tools ?? []).every((tool) => tool.kind === "mcp" && tool.id === "opengeni") &&
    tools.size === MEETING_SUMMARY_TOOLS.length &&
    MEETING_SUMMARY_TOOLS.every((tool) => tools.has(tool));
  if (!exact) {
    throw new Error(
      "A meeting summary chat is Opengeni's own, for one meeting, with only its tools",
    );
  }
  const onlyMe = input.visibility === "user_private";
  if (onlyMe) await setSubjectRlsContext(tx, proof.ownerSubjectId);
  const [recording] = await tx
    .select({ id: schema.recordings.id })
    .from(schema.recordings)
    .where(
      and(
        eq(schema.recordings.workspaceId, input.workspaceId),
        eq(schema.recordings.id, proof.recordingId),
        eq(schema.recordings.purpose, "meeting"),
        eq(schema.recordings.visibility, onlyMe ? "user_private" : "workspace_shared"),
        ...(onlyMe ? [eq(schema.recordings.ownerSubjectId, proof.ownerSubjectId)] : []),
      ),
    )
    .limit(1);
  if (!recording) {
    throw new Error(
      onlyMe
        ? "An Only me meeting summary is for that meeting's owner"
        : "A workspace meeting summary is for a meeting shared with the workspace",
    );
  }
}

/**
 * Who an Only me meeting summary's first turn runs for: the meeting's owner.
 * The meeting-summary service starts that chat, and
 * assertMeetingSummarySessionShape proved at creation that its owner owns the
 * meeting, so the turn acts for them, like their own Only me automation (their
 * personal learning layer, their allowance). A shared meeting's workspace chat,
 * and every other session, gets no one from here.
 */
export function onlyMeMeetingSummaryOwner(session: {
  createdByKind: string;
  createdBySubjectId: string;
  policyRole: string | null;
  visibility: string;
  ownerSubjectId: string | null;
}): string | null {
  return session.createdByKind === "service" &&
    session.createdBySubjectId === MEETING_SUMMARY_SUBJECT_ID &&
    session.policyRole === MEETING_SUMMARY_POLICY_ROLE &&
    session.visibility === "user_private"
    ? session.ownerSubjectId
    : null;
}

async function lockAgentSessionCreate(tx: Database, input: SessionCreateInput): Promise<void> {
  const actorSessionId = input.createdByActor?.sessionId;
  if (!actorSessionId) return;
  // Agent-originated child creation first reads the parent under FOR SHARE,
  // then verifies the live attempt under FOR UPDATE. Serialize creates from
  // the same parent session so concurrent tool calls cannot deadlock while
  // upgrading that row lock. Unrelated sessions retain full concurrency.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`agent-session-create:${input.workspaceId}:${actorSessionId}`}, 0))`,
  );
}

/**
 * The human an agent-child create request claims: the verified initiating
 * human of an agent-attempt request (whose subject is a worker principal), or
 * the authenticated subject of a direct request. SQL compares the same claims
 * with the locked parent turn; this only decides whether to try the seam.
 */
function agentChildCreationRequestHuman(subjectId: string | null | undefined): string | null {
  const actorHuman = currentSessionRlsActorInitiatingHumanSubjectId();
  return actorHuman !== undefined ? actorHuman : (subjectId ?? null);
}

/**
 * Encode one sessions value as the ordinary Drizzle INSERT does. The atomic
 * seam receives JSON for jsonb_populate_record, so custom column encodings
 * (lossless text) must be applied here or NUL, lone surrogates and text that
 * resembles the codec escape would be rejected or decoded differently.
 * Plain text parameters reach the ordinary INSERT UTF-8 encoded, which turns
 * a lone surrogate into U+FFFD; JSON would carry it as an escape PostgreSQL
 * rejects, so non-JSON strings are made well-formed the same way.
 */
function agentChildCreationColumnValue(
  column: {
    name: string;
    columnType: string;
    getSQLType(): string;
    mapToDriverValue(value: unknown): unknown;
  },
  value: unknown,
): unknown {
  if (value === null) return value;
  const sqlType = column.getSQLType();
  if (column.columnType !== "PgCustomColumn") {
    return sqlType === "json" || sqlType === "jsonb" ? value : wellFormedDriverText(value);
  }
  const encoded = column.mapToDriverValue(value);
  if (sqlType === "json" || sqlType === "jsonb") {
    return typeof encoded === "string" ? JSON.parse(encoded) : encoded;
  }
  if (typeof encoded === "string") return wellFormedText(encoded);
  if (typeof encoded === "number" || typeof encoded === "boolean") return encoded;
  throw new Error(`Agent child creation cannot encode sessions.${column.name}`);
}

// String.prototype.toWellFormed: each lone surrogate code unit becomes U+FFFD.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function wellFormedText(value: string): string {
  return value.replace(LONE_SURROGATE, "\ufffd");
}

function wellFormedDriverText(value: unknown): unknown {
  if (typeof value === "string") return wellFormedText(value);
  return Array.isArray(value) ? value.map(wellFormedDriverText) : value;
}

/**
 * A new Site conversation is filed in the Site's project: the one someone moved
 * the Site to, else the project of the chat that created it (the tree of its
 * first version's session), so the Site's sidebar row and its conversations
 * sit together. Without a Site origin, or a creating chat, the session stays
 * unfiled. Callers pass "no project" as null or omit it, so both mean "file it
 * with its Site"; only a named project overrides that.
 */
async function siteHomeChannelId(
  tx: Database,
  workspaceId: string,
  metadata: Record<string, unknown>,
): Promise<string | null> {
  const origin = metadata._opengeniSiteOrigin;
  const siteId =
    origin && typeof origin === "object" ? (origin as { siteId?: unknown }).siteId : undefined;
  if (typeof siteId !== "string" || !z.string().uuid().safeParse(siteId).success) return null;
  const [home] = await rawRows<{ channelId: string | null }>(
    tx,
    sql`
      select "channelId" from (
        select 0 as rank, placement.channel_id::text as "channelId"
        from ${schema.siteProjectPlacements} placement
        where placement.workspace_id = ${workspaceId} and placement.site_id = ${siteId}::uuid
        union all
        select 1, root.channel_id::text
        from ${schema.workspaceArtifactVersions} version
        join ${schema.sessions} source
          on source.workspace_id = version.workspace_id and source.id = version.source_session_id
        join ${schema.sessions} root
          on root.workspace_id = source.workspace_id and root.id = source.root_session_id
        where version.workspace_id = ${workspaceId} and version.artifact_id = ${siteId}::uuid
          and version.revision = 1 and root.site_access_root_id is null
      ) homes
      order by rank
      limit 1`,
  );
  return home?.channelId ?? null;
}

/** The agent a new chat starts with is gone, or not one its creator can see. */
export class SessionAgentNotFoundError extends Error {
  readonly name = "SessionAgentNotFoundError";
  constructor(
    readonly agentId: string,
    readonly reason: "not_found" | "child_chat" | "requires_private_chat" = "not_found",
  ) {
    super(
      reason === "child_chat"
        ? "A chat started from another chat follows its parent; start the agent in a new chat."
        : reason === "requires_private_chat"
          ? "This agent is Only me, so its chats are Only me too. Start this chat as Only me."
          : "That agent is not available in this workspace.",
    );
  }
}

/**
 * The agent and revision a new chat binds to, read in the chat's workspace.
 * Only me agents count only for their owner, in their Only me chats. A child
 * session binds too: that is an agent delegating to another agent by name,
 * checked against the person the creating chat acts for (`subjectId`).
 */
async function sessionAgentBinding(
  tx: Database,
  input: Pick<SessionCreateInput, "workspaceId" | "parentSessionId" | "subjectId" | "visibility">,
  agentId: string,
  /** The Only me chat's owner, when it is one. */
  privateOwnerSubjectId: string | null = null,
): Promise<{ agentId: string; revision: number; repositories: unknown[] }> {
  const subjectId = input.subjectId ?? null;
  const [row] = await rawRows<{
    id: string;
    current_revision: number;
    visibility: string;
    repositories: unknown;
  }>(
    tx,
    sql`select a.id::text as id, a.current_revision, a.visibility, a.repositories
      from agents a
      where a.workspace_id = ${input.workspaceId}::uuid and a.id = ${agentId}::uuid
        and (a.visibility = 'workspace'
          ${subjectId ? sql`or a.owner_subject_id = ${subjectId}` : sql``})`,
  );
  if (!row) throw new SessionAgentNotFoundError(agentId);
  // Others in a shared chat would run on the owner's private Instructions.
  if (row.visibility !== "workspace" && input.visibility !== "user_private") {
    throw new SessionAgentNotFoundError(agentId, "requires_private_chat");
  }
  // An Only me agent runs only in its owner's own Only me chat, whoever's
  // access (`agent.subjectId`, such as an Only me automation's owner) found it.
  if (row.visibility !== "workspace" && privateOwnerSubjectId !== subjectId) {
    throw new SessionAgentNotFoundError(agentId);
  }
  return {
    agentId: row.id,
    revision: Number(row.current_revision),
    repositories: Array.isArray(row.repositories) ? row.repositories : [],
  };
}

/**
 * The chat's resources with its agent's repositories (agent-session-repositories.ts):
 * only those the workspace's GitHub allowlist offers now through the
 * installation saved with them.
 */
async function sessionResourcesWithAgentRepositories(
  tx: Database,
  workspaceId: string,
  resources: ResourceRef[],
  stored: readonly unknown[],
  removed: readonly SessionRemovedRepository[],
): Promise<ResourceRef[]> {
  const repositories = agentRepositoriesToAttach(stored);
  if (repositories.length === 0) return resources;
  const byInstallation = await allowedGitHubRepositoryIdsByInstallation(
    tx,
    workspaceId,
    [...new Set(repositories.map((repository) => repository.githubInstallationId))],
    repositories.map((repository) => repository.githubRepositoryId),
  );
  const allowed = new Set<string>();
  for (const [installationId, repositoryIds] of byInstallation) {
    for (const repositoryId of repositoryIds) {
      allowed.add(
        agentRepositoryAllowKey({
          githubInstallationId: installationId,
          githubRepositoryId: repositoryId,
        }),
      );
    }
  }
  return withAgentRepositoryResources(resources, repositories, allowed, removed);
}

async function createSessionInTransaction(
  tx: SessionActivityDatabase,
  input: SessionCreateInput,
  id: string,
): Promise<SessionCreateResult> {
  const selectedInstalledSkillIds = input.selectedInstalledSkillIds ?? [];
  const sessionMetadata = withSessionUnattendedMetadata(
    metadataWithSelectedInstalledSkillCreateIdentity(
      withBundledSkillSelectionMetadata(
        metadataWithAgentConfigCreateIdentity(
          metadataWithAgentLearningCreateIdentity(input.metadata, input.initialAgentLearning),
          input.agentConfig,
        ),
        input.bundledSkillIds,
      ),
      selectedInstalledSkillIds,
    ),
    input.unattended === true,
  );
  const createIdempotencyKey = input.createIdempotencyKey ?? null;
  const createRequestedVisibility = input.visibility ?? "workspace_shared";
  if (input.organizationMembershipFence === "exclusive") {
    // Reauthorization in beforeCreateCommit takes this lock exclusively; take
    // it that way first, ahead of every workspace and session lock.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
    );
  } else if (
    input.organizationMembershipFence === "shared" ||
    createRequestedVisibility === "user_private" ||
    sessionMetadata._opengeniSiteOrigin
  ) {
    // Private creation later proves the owner's live organization membership
    // and, for a fresh top-level organization session, reads the mutable
    // owner/admin enablement setting. Serialize both checks with organization
    // settings changes and suspend/offboard before taking any workspace or
    // parent row lock, so the canonical membership -> session lifecycle cannot
    // form a lock cycle. A committed keyed replay is still resolved below
    // before the mutable enablement check opens a fresh-create capability.
    // Shared: those writers hold the key exclusively, while creates and other
    // readers (external request authentication) must not queue behind each
    // other. Nothing later in this transaction asks for it exclusively (1874);
    // a create whose callback reauthorizes exclusively says so above.
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
    );
  }
  const { workspace, deploymentPolicy } = await lockWorkspaceForSessionCreate(
    tx,
    input.workspaceId,
    input.accountId,
  );
  if (
    input.createdBy?.kind === "subject" &&
    input.subjectId !== null &&
    input.subjectId !== undefined
  ) {
    if (input.subjectId !== input.createdBy.subjectId) {
      throw new Error("Managed-human session creator does not match authenticated subject");
    }
    await setSubjectRlsContext(tx, input.createdBy.subjectId);
    await assertActiveManagedHumanOrganizationMembership(tx, {
      accountId: input.accountId,
      subjectId: input.createdBy.subjectId,
    });
  }
  if (createIdempotencyKey !== null) {
    // Keyed admission retains the control -> advisory order used by old
    // binaries during the rolling migration. The database depth trigger takes
    // the same advisory lock after its control-row prefix, so an old writer
    // holding control cannot deadlock a new writer holding the advisory lock.
    await lockSessionCreateIdempotencyKey(tx, input.workspaceId, createIdempotencyKey);
    // A committed success always wins over a denial on a later retry.
    const existing = await existingSessionForCreateKey(tx, input.workspaceId, createIdempotencyKey);
    if (existing) {
      // A keyed replay is allowed to return the original session only when a
      // caller-provided identity agrees with the winning request. Check this
      // before any first-turn repair so a retry cannot hide a requested-ID
      // conflict behind an apparently successful replay.
      assertSessionCreateReplayIdentity(existing, {
        initialAgentLearning: input.initialAgentLearning,
        bundledSkillIds: input.bundledSkillIds,
        ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
        visibility: createRequestedVisibility,
        selectedInstalledSkillIds: input.selectedInstalledSkillIds ?? [],

        initialPersonalResourceAttachmentIntent:
          input.initialPersonalResourceAttachmentIntent ?? null,
        ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
        ...(input.scopeSubjectId !== undefined ? { scopeSubjectId: input.scopeSubjectId } : {}),
        ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
        ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
        ...(input.unattended ? { unattended: true } : {}),
      });
      const grouped = await sessionMcpServerMetadataForSessions(tx, input.workspaceId, [
        existing.id,
      ]);
      const [canonicalExisting] = await canonicalSessionRowsFromEventCursors(
        tx,
        input.workspaceId,
        [existing],
      );
      // The original session can be deleted during this replay. Then the key has no
      // session any more, exactly as for a retry that starts after the deletion.
      if (canonicalExisting) {
        if (input.scheduledSourceRunId)
          await bindScheduledTaskRunSessionInTransaction(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            runId: input.scheduledSourceRunId,
            sessionId: existing.id,
          });
        await input.beforeCreateCommit?.(tx, existing.id, { created: false });
        return {
          session: await mapSessionWithControl(
            tx,
            canonicalExisting,
            grouped.get(existing.id) ?? [],
          ),
          created: false,
          denied: false,
        };
      }
    }
    const existingDenial = await existingSpawnDenialForKey(
      tx,
      input.workspaceId,
      createIdempotencyKey,
    );
    if (existingDenial) {
      return {
        created: false,
        denied: true,
        denial: existingDenial,
      };
    }
  }

  await lockAgentSessionCreate(tx, input);

  const decision = await resolveSessionDepthDecision(tx, input, id, workspace, deploymentPolicy);
  if (decision.denied) {
    return {
      created: false,
      denied: true,
      denial: await recordSessionSpawnDenial(tx, input, decision),
    };
  }

  // Do not run mutable creator validation before keyed denial replay above.
  const frozenCreator = await frozenSessionCreatorForInsert(tx, input);
  await assertMeetingSummarySessionShape(tx, input, frozenCreator);
  // A subject creator resolves their own current pool. A creator that is not a
  // subject (service, organization API key, bridge) has no exact human, so it
  // resolves the organization or workspace pool and never a personal pool.
  const subjectCreatorId =
    frozenCreator.initiator.kind === "subject" && input.subjectId ? input.subjectId : null;
  // SuperGrok's v1 value is never computed from live state after its cutover:
  // new work writes the column default and a child copies its parent's value
  // (design 5.3, "v1 columns after a provider's cutover").
  const initialXaiProviderAccountAuthoritySnapshot =
    input.initialXaiProviderAccountAuthoritySnapshot ??
    WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1;
  // The creator's subject RLS context, which the SuperGrok acceptance
  // resolver used to set as a side effect when the caller supplied no
  // accepted snapshot (a fresh session, not a copy of a parent's). The
  // session insert below relies on it, so whoever retires this v1 input must
  // keep setting the context for that same case.
  if (input.initialXaiProviderAccountAuthoritySnapshot === undefined && subjectCreatorId)
    await setSubjectRlsContext(tx, subjectCreatorId);
  const initialClaudeProviderAccountAuthoritySnapshot =
    input.initialClaudeProviderAccountAuthoritySnapshot ??
    WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1;
  const parentTurnId = input.parentSessionId
    ? input.createdByActor?.sessionId === input.parentSessionId
      ? input.createdByActor.turnId
      : null
    : null;
  // Frozen once (migration 0520). A child keeps its parent's decision, so one
  // session tree stays in one experiment arm; a root session decides its own.
  const codeSearchEnabled = input.parentSessionId
    ? await parentSessionCodeSearchEnabled(tx, input.workspaceId, input.parentSessionId)
    : resolveSessionCodeSearchEnabled(
        workspace.settings,
        input.codeSearchDeploymentPolicy ?? codeSearchDeploymentPolicyForCreate(),
        id,
      );
  let insertedRows: StoredSessionRowWithSkills[];
  let privateCreateCapabilityId: string | null = null;
  let privateCreateOwnerMembershipId: string | null = null;
  let privateCreateOwnerSubjectId: string | null = null;
  if (createRequestedVisibility === "user_private") {
    if (input.parentSessionId) {
      if (!input.createdByActor || input.createdByActor.sessionId !== input.parentSessionId) {
        throw new Error("Private child session creation requires its exact parent attempt");
      }
      // Internal-update turns retain service audit attribution. The capability
      // below derives the distinct causal human from the locked parent turn
      // and verifies that human owns the private parent, alongside the live
      // attempt/generation and interruption fences. Do not confuse attribution
      // with authority or rewrite the child's service creator as a human.
      const capability = await openPrivateChildSessionCreateCapability(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: id,
        parentSessionId: input.parentSessionId,
        actorTurnId: input.createdByActor.turnId,
        actorAttemptId: input.createdByActor.attemptId,
        actorExecutionGeneration: input.createdByActor.executionGeneration,
      });
      privateCreateCapabilityId = capability.capabilityId;
      privateCreateOwnerMembershipId = capability.ownerMembershipId;
      privateCreateOwnerSubjectId = capability.ownerSubjectId;
    } else {
      let owner = input.subjectId;
      if (input.scheduledSourceRunId) {
        const accepted = await getScheduledTaskRunAcceptedExecution(tx, {
          workspaceId: input.workspaceId,
          runId: input.scheduledSourceRunId,
        });
        // The run must be this exact accepted scheduler occurrence, creating
        // the chat its generated-session binding names.
        const acceptedRun =
          accepted &&
          accepted.task.accountId === input.accountId &&
          accepted.generatedSessionBinding?.createIdempotencyKey === input.createIdempotencyKey &&
          frozenCreator.initiator.kind === "service" &&
          frozenCreator.initiator.subjectId === "scheduler" &&
          !input.sandboxGroupId
            ? accepted
            : null;
        let scheduledOwner: string | null = null;
        if (acceptedRun) {
          // An Only me schedule's chats belong to its owner, the human its
          // accepted run was admitted for. The capability below re-proves that
          // person may still create Only me chats here.
          const taskOwner = acceptedRun.task.ownerSubjectId;
          // So does a new chat for an event only the owner may see (their
          // private meeting or chat), whatever the automation's visibility.
          const onlyMeTask =
            acceptedRun.task.visibility === "private" &&
            (acceptedRun.task.runMode === "new_session_per_run" ||
              acceptedRun.task.runMode === "reusable_session");
          const ownerOnlyEventRun =
            !onlyMeTask &&
            acceptedRun.task.runMode === "new_session_per_run" &&
            (await scheduledTaskRunOwnerOnly(tx, input.workspaceId, input.scheduledSourceRunId));
          if (
            (onlyMeTask || ownerOnlyEventRun) &&
            taskOwner &&
            acceptedRun.causalHumanSubjectId === taskOwner &&
            acceptedRun.causalHumanAuthority?.subjectId === taskOwner
          )
            scheduledOwner = taskOwner;
        }
        if (!scheduledOwner) {
          throw new Error("Private source session requires its accepted owning-human run");
        }
        owner = scheduledOwner;
        await setSubjectRlsContext(tx, owner);
      } else if (input.meetingSummary) {
        // A meeting summary is Only me for the meeting's owner;
        // assertMeetingSummarySessionShape proved it is their Only me meeting.
        owner = input.meetingSummary.ownerSubjectId;
        await setSubjectRlsContext(tx, owner);
      } else if (frozenCreator.initiator.kind !== "subject" || !owner) {
        throw new Error("Private session creation requires a top-level managed human");
      } else if (input.sandboxGroupId) {
        // An Only-me session may share an existing sandbox: who can read the
        // conversation and who can use the box are separate. The creator must
        // already see a session on that box, so a group id alone grants nothing.
        await setSubjectRlsContext(tx, owner);
        const [visibleMember] = await tx
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.accountId, input.accountId),
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.sandboxGroupId, input.sandboxGroupId),
            ),
          )
          .limit(1);
        if (!visibleMember) {
          throw new Error("Private session sandbox group is not visible to its creator");
        }
      }
      if (!owner) throw new Error("Private session owner is unavailable");
      const capability = await openPrivateSessionCreateCapability(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: id,
        actorSubjectId: owner,
      });
      privateCreateCapabilityId = capability.capabilityId;
      privateCreateOwnerMembershipId = capability.ownerMembershipId;
      privateCreateOwnerSubjectId = owner;
    }
  }
  // Agent-created work copies its parent turn's accounts, which can name a
  // shared account disconnected or reconnected since. The new session runs
  // without that connector, as the parent's own turn already does, instead of
  // the account fence refusing the whole create. Same narrowing as an accepted
  // prompt: nothing is added or replaced, and the fence still checks the rest.
  const { bindings: acceptedMcpAccountBindings } = await withoutLapsedWorkspaceAccountBindings(
    tx as unknown as Database,
    input.workspaceId,
    parseAcceptedMcpAccountBindings(input.mcpAccountBindings),
  );
  const channelId =
    input.channelId == null && !input.parentSessionId
      ? await siteHomeChannelId(tx as unknown as Database, input.workspaceId, sessionMetadata)
      : (input.channelId ?? null);
  const removedRepositories = input.parentSessionId
    ? await childSessionRemovedRepositories(tx as unknown as Database, input, input.parentSessionId)
    : [];
  const agentBinding = input.agent
    ? await sessionAgentBinding(
        tx as unknown as Database,
        input.agent.subjectId ? { ...input, subjectId: input.agent.subjectId } : input,
        input.agent.id,
        privateCreateOwnerSubjectId,
      )
    : null;
  if (agentBinding && input.orgAgent) {
    throw new Error("A chat runs a workspace agent or an organization agent, not both");
  }
  // Every chat of an agent opens the agent's repositories (docs/agents.md, "Repositories").
  const resources = agentBinding
    ? await sessionResourcesWithAgentRepositories(
        tx as unknown as Database,
        input.workspaceId,
        input.resources,
        agentBinding.repositories,
        removedRepositories,
      )
    : input.resources;
  // An organization agent chat: named on create, or inherited by a worker chat.
  const orgAgentBinding = input.orgAgent
    ? input.orgAgent
    : input.parentSessionId && !agentBinding
      ? await inheritedSessionOrgAgentInTransaction(tx as unknown as Database, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          parentSessionId: input.parentSessionId,
        })
      : null;
  try {
    const insertValues: typeof schema.sessions.$inferInsert = withLosslessContentWriteVersion(
      {
        id,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ...(agentBinding
          ? { agentId: agentBinding.agentId, agentPromptRevision: agentBinding.revision }
          : {}),
        ...(orgAgentBinding
          ? {
              agentId: orgAgentBinding.agentId,
              agentVersion: orgAgentBinding.version,
              agentPromptVersion: orgAgentBinding.promptVersion,
              agentOverrides: orgAgentBinding.overrides,
            }
          : {}),
        initialMessage: input.initialMessage,
        initialModelContext: input.initialModelContext ?? null,
        title: AUTOMATIC_SESSION_TITLE_FALLBACK,
        titleSource: "agent",
        resources,
        removedRepositories,
        tools: input.tools ?? [],
        toolPolicy: input.toolPolicy ?? {
          mode: "explicit",
          inheritedFromSessionId: input.parentSessionId ?? null,
        },
        metadata: sessionMetadata,
        mcpApprovalPolicies: input.mcpApprovalPolicies ?? {},
        ...creatorColumns(frozenCreator),
        ...(privateCreateOwnerMembershipId
          ? {
              ownerOrganizationMembershipId: privateCreateOwnerMembershipId,
              ownerSubjectId: privateCreateOwnerSubjectId,
            }
          : {}),
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        latencyMode: input.latencyMode,
        sandboxBackend: input.sandboxBackend,
        sandboxOs: input.sandboxOs ?? "linux",
        // Only a large session names the column, so a standard session's
        // values (and the agent-child creation seam's allow-list) are as before.
        ...(input.sandboxSize === "large" ? { sandboxSize: "large" as const } : {}),
        sandboxGroupId: input.sandboxGroupId ?? id,
        rigId: input.rigId ?? null,
        rigVersionId: input.rigVersionId ?? null,
        channelId,
        firstPartyMcpPermissions: input.firstPartyMcpPermissions
          ? canonicalSecretPermissions(input.firstPartyMcpPermissions)
          : null,
        firstPartyMcpTools: input.firstPartyMcpTools ?? [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
        initialPersonalConnectionDelegations: input.personalConnectionDelegations ?? [],
        initialMcpAccountBindings: acceptedMcpAccountBindings,
        initialConnectionAccountIntent: parseConnectionAccountIntent(input.connectionAccountIntent),
        initialPersonalResourceAttachmentIntent:
          input.initialPersonalResourceAttachmentIntent ?? null,
        visibility: createRequestedVisibility,
        createRequestedVisibility,
        initialXaiProviderAccountAuthoritySnapshot,
        initialClaudeProviderAccountAuthoritySnapshot,
        instructions: input.instructions ?? null,
        ...(input.vaultPolicy !== undefined ? { vaultPolicy: input.vaultPolicy } : {}),
        policyRole: input.policyRole ?? null,
        agentAccess: input.agentAccess ?? "workspace",
        scopeSubjectId:
          input.scopeSubjectId !== undefined
            ? input.scopeSubjectId
            : frozenCreator.initiator.kind === "subject" &&
                /^(?:user:|external_user:)/u.test(frozenCreator.initiator.subjectId)
              ? frozenCreator.initiator.subjectId
              : null,
        // Retained columns are historical only. Canonical scope is derived
        // from the creator resolved under the admission locks above.
        endUserSource: null,
        endUserId: null,
        memoryScope: input.memoryScope ?? "workspace",
        parentSessionId: input.parentSessionId ?? null,
        parentTurnId,
        createIdempotencyKey,
        rootSessionId: decision.rootSessionId,
        nestedAgentDepth: decision.nestedAgentDepth,
        maxNestedAgentDepthOverride: decision.maxNestedAgentDepthOverride,
        effectiveMaxNestedAgentDepth: decision.effectiveMaxNestedAgentDepth,
        nestedAgentDepthPolicySource: decision.nestedAgentDepthPolicySource,
        nestedAgentDepthPolicySessionId: decision.nestedAgentDepthPolicySessionId,
        // Freeze once at create from the effective create model + workspace
        // default. Later workspace setting changes never move existing sessions.
        codexCompactionMode:
          input.frozenCodexCompactionMode ??
          (isCodexBilledModel(input.model)
            ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
            : "portable"),
        codeSearchEnabled,
        agentConfig: input.agentConfig ?? null,
        ...(input.unattendedSetting ? { unattendedSetting: input.unattendedSetting } : {}),
        // Frozen: the chat starts unattended through its setting. The
        // instructions and tools follow this, never the setting's later value.
        ...(input.unattendedSetting === "unattended" ||
        input.unattendedSetting === "unattended_by_default"
          ? { startedUnattended: true }
          : {}),
        // Creation reserves identity, not runnable work. The atomic start
        // transaction installs queued status together with its turn/wake.
        status: "idle",
      },
      "initialMessage",
      "initialMessageCodecVersion",
    );
    // Skill folders are written through `storeSessionSkills` after the row,
    // never as part of the `sessions` row model (see `sessionSkillColumns`).
    const skills = input.skills ?? [];
    if (
      input.createdByActor &&
      parentTurnId &&
      frozenCreator.initiatingHumanSubjectId &&
      agentChildCreationRequestHuman(input.subjectId)
    ) {
      // The SQL creation seam inserts the row and immutable witness together.
      // It never upgrades a direct INSERT or an existing session's provenance.
      // The covered human is the parent turn's recorded initiating human, so
      // the owner's service-initiated turns (internal updates and goal
      // continuations) are included. SQL rechecks it against the locked turn
      // and the request's verified claims; another person never matches.
      const columns = getTableColumns(schema.sessions);
      // The creation seam's column allow-list predates removal records; the
      // inherited records are written right after, in this transaction.
      const valuesByColumn = Object.fromEntries([
        ...Object.entries(insertValues)
          .filter(([key, value]) => value !== undefined && key !== "removedRepositories")
          .map(([key, value]) => {
            const column = columns[key as keyof typeof columns];
            return [column.name, agentChildCreationColumnValue(column, value)] as const;
          }),
      ]);
      const actor = input.createdByActor;
      const created = await tx.execute<{
        id: string;
      }>(sql`select id from create_agent_child_session(
        ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${actor.sessionId}::uuid,
        ${actor.turnId}::uuid, ${actor.attemptId}::uuid, ${actor.executionGeneration}::integer,
        ${JSON.stringify(valuesByColumn)}::jsonb
      )`);
      // The private child capability is INSERT-only. End it before persisting
      // inherited state under ordinary session UPDATE policies, still atomically.
      if (privateCreateCapabilityId) {
        await closePrivateSessionCreateCapability(tx, privateCreateCapabilityId);
      }
      if (created.length && removedRepositories.length > 0) {
        await tx
          .update(schema.sessions)
          .set({ removedRepositories })
          .where(eq(schema.sessions.id, created[0]!.id));
      }
      if (created.length && skills.length > 0) {
        await storeSessionSkills(tx as unknown as Database, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: created[0]!.id,
          skills,
        });
      }
      insertedRows = !created.length
        ? []
        : await tx
            .select(sessionRowWithSkillsColumns)
            .from(schema.sessions)
            .where(eq(schema.sessions.id, created[0]!.id));
    } else {
      // Non-agent creates, unscoped legacy creates and turns with no initiating
      // human retain their original path. Never infer the request subject from
      // readable parent IDs: these creates gain no machine-tree witness.
      const [insertedRow] = await tx
        .insert(schema.sessions)
        .values(insertValues)
        .onConflictDoNothing()
        .returning();
      if (privateCreateCapabilityId) {
        await closePrivateSessionCreateCapability(tx, privateCreateCapabilityId);
      }
      insertedRows = !insertedRow
        ? []
        : skills.length === 0
          ? [{ ...insertedRow, skills: [] }]
          : await storeSessionSkills(tx as unknown as Database, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: insertedRow.id,
              skills,
            }).then(async () => [
              {
                ...insertedRow,
                skills: (
                  await readSessionSkills(tx as unknown as Database, input.workspaceId, [
                    insertedRow.id,
                  ])
                ).get(insertedRow.id)!,
              },
            ]);
    }
  } catch (error) {
    // The caller validated the channel workspace-scoped, but a concurrent
    // channel delete can still race the insert; keep the typed 422 path.
    if (input.channelId && isSessionChannelFkViolation(error)) {
      throw new ChannelNotFoundError(input.channelId);
    }
    throw error;
  }
  const [inserted] = insertedRows;
  if (inserted && !input.archivedImport) {
    await copySubscriptionAuthorityCompatInTransaction(tx, [
      { kind: "session_initial", workspaceId: input.workspaceId, id: inserted.id },
    ]);
  }
  if (!inserted) {
    if (createIdempotencyKey) {
      const existing = await existingSessionForCreateKey(
        tx,
        input.workspaceId,
        createIdempotencyKey,
      );
      if (existing) {
        assertSessionCreateReplayIdentity(existing, {
          initialAgentLearning: input.initialAgentLearning,
          bundledSkillIds: input.bundledSkillIds,
          ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
          visibility: createRequestedVisibility,
          selectedInstalledSkillIds: input.selectedInstalledSkillIds ?? [],

          initialPersonalResourceAttachmentIntent:
            input.initialPersonalResourceAttachmentIntent ?? null,
          ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
          ...(input.scopeSubjectId !== undefined ? { scopeSubjectId: input.scopeSubjectId } : {}),
          ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
          ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
          ...(input.unattended ? { unattended: true } : {}),
        });
        const grouped = await sessionMcpServerMetadataForSessions(tx, input.workspaceId, [
          existing.id,
        ]);
        const [canonicalExisting] = await canonicalSessionRowsFromEventCursors(
          tx,
          input.workspaceId,
          [existing],
        );
        // Deleted during this replay: report the failed insert below.
        if (canonicalExisting) {
          if (input.scheduledSourceRunId)
            await bindScheduledTaskRunSessionInTransaction(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              runId: input.scheduledSourceRunId,
              sessionId: existing.id,
            });
          await input.beforeCreateCommit?.(tx, existing.id, { created: false });
          return {
            session: await mapSessionWithControl(
              tx,
              canonicalExisting,
              grouped.get(existing.id) ?? [],
            ),
            created: false,
            denied: false,
          };
        }
      }
      // A BEFORE guard trigger suppresses a losing source row instead of
      // aborting the transaction with 23505. The durable cross-outcome ledger
      // may therefore have selected a denial; replay it just as the initial
      // admission check does, rather than reporting a phantom create failure.
      const existingDenial = await existingSpawnDenialForKey(
        tx,
        input.workspaceId,
        createIdempotencyKey,
      );
      if (existingDenial) {
        return {
          created: false,
          denied: true,
          denial: existingDenial,
        };
      }
      if (input.requestedSessionId) throw new SessionIdConflictError(input.requestedSessionId);
      throw new SessionCreateIdempotencyUnavailableError();
    }
    if (input.requestedSessionId) throw new SessionIdConflictError(input.requestedSessionId);
    throw new Error("Failed to create session");
  }
  const mcpServers = await insertSessionMcpServers(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: inserted.id,
    servers: input.mcpServers ?? [],
  });
  if (input.scheduledSourceRunId)
    await bindScheduledTaskRunSessionInTransaction(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      runId: input.scheduledSourceRunId,
      sessionId: inserted.id,
    });
  await input.beforeCreateCommit?.(tx, inserted.id, { created: true });
  const [cursor] = await tx
    .select({ lastSequence: schema.sessionEventCursors.lastSequence })
    .from(schema.sessionEventCursors)
    .where(
      and(
        eq(schema.sessionEventCursors.workspaceId, input.workspaceId),
        eq(schema.sessionEventCursors.sessionId, inserted.id),
      ),
    );
  if (!cursor) throw new Error(`Session event cursor is missing for session ${inserted.id}`);
  return {
    session: await mapSessionWithControl(
      tx,
      { ...inserted, lastSequence: cursor.lastSequence },
      mcpServers,
    ),
    created: true,
    denied: false,
  };
}

export async function createSession(db: Database, input: SessionCreateInput): Promise<DbSession> {
  // Generate the id up front so the same uuid can seed sandbox_group_id for a
  // singleton group (sandbox_group_id cannot SQL-default to id).
  const id = input.requestedSessionId ?? crypto.randomUUID();
  let result: SessionCreateResult;
  try {
    result = await withSessionActivityRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await withSessionActivitySavepoint(
          scopedDb,
          async (tx) => await createSessionInTransaction(tx, input, id),
        ),
    );
  } catch (error) {
    return translateSessionCreateError(error, input.requestedSessionId);
  }
  if (result.denied) {
    // Throw only after withRlsContext's outer transaction commits the denial.
    throw new SessionSpawnDeniedDbError(result.denial);
  }
  return result.session;
}

/**
 * Inserts a session under a workspace-scoped CREATE idempotency key, collapsing
 * a concurrent race on the same key to a single row. A losing source insert
 * is either handled by `onConflictDoNothing` on the partial unique index or
 * suppressed by the database BEFORE guard, and the durable winner is fetched
 * and returned. Two near-simultaneous creates with the same key therefore
 * yield ONE session and both callers see the same id. `created` distinguishes
 * the winner (true: this call inserted and must run the rest of the start flow)
 * from the loser/dup (false: the row already existed and must be returned as-is).
 */
export async function createSessionWithIdempotencyKeyResult(
  db: Database,
  input: SessionCreateInput & { createIdempotencyKey: string },
): Promise<SessionCreateResult> {
  // Generate the id up front so the same uuid can seed sandbox_group_id for a
  // singleton group (sandbox_group_id cannot SQL-default to id).
  const id = input.requestedSessionId ?? crypto.randomUUID();
  try {
    return await withSessionActivityRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await withSessionActivitySavepoint(
          scopedDb,
          async (tx) => await createSessionInTransaction(tx, input, id),
        ),
    );
  } catch (error) {
    return translateSessionCreateError(error, input.requestedSessionId);
  }
}

/**
 * Backward-compatible keyed create API. Denials are committed by the
 * admission transaction and then surfaced as SessionSpawnDeniedDbError;
 * callers that need a structured result use createSessionWithIdempotencyKeyResult.
 */
export async function createSessionWithIdempotencyKey(
  db: Database,
  input: SessionCreateInput & { createIdempotencyKey: string },
): Promise<SessionCreateSuccessResult> {
  const result = await createSessionWithIdempotencyKeyResult(db, input);
  if (result.denied) {
    throw new SessionSpawnDeniedDbError(result.denial);
  }
  return result;
}
