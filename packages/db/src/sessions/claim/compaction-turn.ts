import * as schema from "../../schema";
import {
  type ConnectionAccountIntent,
  type LatencyMode,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type ReasoningEffort,
  latencyModeForMetadata,
  reasoningEffortForMetadata,
  sessionTurnSurfaceOrNull,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { sharedPoolSubscriptionAuthoritySnapshotsInTransaction } from "../../accepted-subscription-authority";
import type { Database } from "../../database";
import { withLosslessContentWriteVersion } from "../../lossless-json";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../../mcp-account-bindings";
import { lacksPersonalGitHubForResources } from "../../personal-github-delegation-projection";
import { serializeEffectiveSessionControl } from "../../session-control/discovery-control";
import { withEffectiveSessionPolicy } from "../../session-execution-policy";
import { SessionTurnAuthorityCopyError, insertSessionTurn } from "../../session-turn-creation";
import { parsedPersonalConnectionDelegations } from "../../session-turn-mapping";
import { subscriptionAuthorityV2OrEmpty } from "../../subscription-core-acceptance-authority";
import { type FrozenTurnInitiator, contextWithLimitedCredential } from "../../turn-initiator";
import { namedSubjectLeftWorkspace } from "../../workspaces/authority";
import {
  CompactionConnectionAccountRefusal,
  unresolvedConnectionAccountsRecord,
} from "../context-compaction";
import { carriesCredentialRestriction } from "../creation";
import { sessionMcpServerMetadataForSessions } from "../mcp-servers";
import { mapSessionWithoutSkills } from "../session-rows";
import { metadataWithTurnDispatchAttempt } from "../turn-metadata";
import { latestStartedSessionTurnRow, mapSessionTurnForExecution } from "../turns";
import type { ClaimScope } from "./scope";
import type { ClaimSessionWorkForAttemptResult } from "./contract";
import { registerAttempt } from "./register-attempt";

/** Creates and claims the turn that compacts an otherwise idle session. */
export async function claimCompactionTurn(
  scope: ClaimScope,
): Promise<ClaimSessionWorkForAttemptResult> {
  const { tx, workspaceId, input, session, effectiveControl } = scope;
  const { sessionId, workflowId } = input;
  const now = new Date();
  const turnId = crypto.randomUUID();
  const triggerEventId = crypto.randomUUID();
  const dispatchGeneration = 1;
  const [{ position } = { position: 1 }] = await tx
    .select({
      position: sql<number>`coalesce(max(${schema.sessionTurns.position}), 0) + 1`,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
      ),
    );
  const latestStarted = await latestStartedSessionTurnRow(tx, workspaceId, sessionId);
  const compactionInitiator: FrozenTurnInitiator = {
    initiator: {
      kind: "service",
      subjectId: "compaction",
      label: "Opengeni compaction",
    },
    // Work that continues after the compaction keeps the limit of the turn
    // it compacts.
    context: contextWithLimitedCredential({}, [latestStarted?.initiatorContext]),
  };
  const [effectivePolicy] = await withEffectiveSessionPolicy(tx, workspaceId, [session]);
  const compactionInitiatingHumanSubjectId =
    latestStarted?.initiatingHumanSubjectId ??
    (latestStarted?.initiatorKind === "subject" ? latestStarted.initiatorSubjectId : null);
  // Compaction continues the turn it compacts after, so it runs with
  // that person's current connection accounts, resolved like an
  // internal update continuing the same turn. The request then
  // carries the same connector and personal tools as the turn before
  // it and reuses its cached prompt prefix. A carried principal that
  // is not the turn's person, or not a private session's owner, never
  // lends personal accounts. A compaction turn cannot carry an
  // external link's permission ceiling or a credential restriction
  // forward, so a turn with either gives it no connection accounts
  // and no intent at all.
  let compactionPersonalConnectionDelegations: McpPersonalConnectionDelegation[] = [];
  let compactionMcpAccountBindings: McpConnectionAccountBinding[] = [];
  let compactionConnectionAccountMetadata: Record<string, unknown> = {};
  // A stored intent the current schema no longer reads lends nothing
  // and is not carried forward; it never fails the claim.
  let compactionConnectionAccountIntent: ConnectionAccountIntent | null = null;
  try {
    compactionConnectionAccountIntent = latestStarted
      ? parseConnectionAccountIntent(latestStarted.connectionAccountIntent)
      : null;
  } catch (error) {
    compactionConnectionAccountMetadata = {
      connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(error),
    };
  }
  // In a savepoint, so a failed read lends nothing instead of
  // failing the claim.
  const compactedTurnHasNoExternalLink = async (compactedTurnId: string) => {
    try {
      const rows = await tx.transaction(
        async (savepoint) =>
          await savepoint.execute<{ present: number }>(sql`
                      select 1 as present from external_link_turn_authorities
                      where account_id = ${session.accountId}
                        and workspace_id = ${workspaceId}
                        and turn_id = ${compactedTurnId}
                      limit 1
                    `),
      );
      return rows.length === 0;
    } catch (error) {
      compactionConnectionAccountMetadata = {
        connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(error),
      };
      return false;
    }
  };
  const compactionAuthorityBorrowable =
    latestStarted !== null &&
    compactionConnectionAccountIntent !== null &&
    !carriesCredentialRestriction(latestStarted.initiatorContext, latestStarted.metadata) &&
    !carriesCredentialRestriction(null, session.metadata) &&
    (await compactedTurnHasNoExternalLink(latestStarted.id));
  if (
    compactionAuthorityBorrowable &&
    compactionConnectionAccountIntent &&
    input.resolveContinuedConnectionAccounts
  ) {
    const resolveContinuedConnectionAccounts = input.resolveContinuedConnectionAccounts;
    const claimedSession = session;
    const principal = compactionConnectionAccountIntent.principal;
    const principalMayLend =
      principal.kind === "subject" &&
      principal.subjectId === compactionInitiatingHumanSubjectId &&
      (claimedSession.visibility !== "user_private" ||
        principal.subjectId === claimedSession.ownerSubjectId?.trim()) &&
      // The resolution refuses the repositories of a person who has left as a
      // whole, which would leave out the shared accounts too.
      !(
        lacksPersonalGitHubForResources([], claimedSession.resources) &&
        (await namedSubjectLeftWorkspace(tx, {
          accountId: claimedSession.accountId,
          workspaceId,
          subjectId: principal.subjectId,
        }))
      );
    const intent: ConnectionAccountIntent =
      principal.kind === "subject" && !principalMayLend
        ? { ...compactionConnectionAccountIntent, principal: { kind: "none" } }
        : compactionConnectionAccountIntent;
    const lendingSubjectId =
      intent.principal.kind === "subject" ? intent.principal.subjectId : null;
    try {
      // A savepoint, so a failed resolution leaves the claim usable.
      // Maintenance is never blocked by connection accounts: without
      // them it runs as before, with only the session's shared tools.
      const resolved = await tx.transaction(async (savepoint) => {
        const connectorMetadata = await sessionMcpServerMetadataForSessions(
          savepoint as unknown as Database,
          workspaceId,
          [sessionId],
        );
        const result = await resolveContinuedConnectionAccounts(savepoint as unknown as Database, {
          sessionId,
          session: mapSessionWithoutSkills(
            claimedSession,
            serializeEffectiveSessionControl(effectiveControl),
            connectorMetadata.get(sessionId) ?? [],
          ),
          intent,
        });
        const delegations = parsedPersonalConnectionDelegations(
          result.personalConnectionDelegations,
          `session_turns:${workspaceId}:${sessionId}:${turnId}:compaction`,
        );
        const bindings = parseAcceptedMcpAccountBindings(result.mcpAccountBindings) ?? [];
        if (
          delegations.some((delegation) => delegation.ownerSubjectId !== lendingSubjectId) ||
          bindings.some(
            (binding) =>
              binding.subjectScope === "subject" && binding.ownerSubjectId !== lendingSubjectId,
          )
        ) {
          throw new CompactionConnectionAccountRefusal();
        }
        return { delegations, bindings, gaps: (result.gaps ?? []).slice(0, 32) };
      });
      compactionPersonalConnectionDelegations = resolved.delegations;
      compactionMcpAccountBindings = resolved.bindings;
      if (resolved.gaps.length > 0) {
        compactionConnectionAccountMetadata = { connectionAccountGaps: resolved.gaps };
      }
    } catch (error) {
      // A lost connection fails the turn insert below instead. The
      // worker reports this record; it never carries the message.
      compactionConnectionAccountMetadata = {
        connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(error),
      };
    }
  }
  await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
  const sharedCompactionPool = latestStarted
    ? null
    : await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(tx, workspaceId);
  const compactionIntent = compactionAuthorityBorrowable ? compactionConnectionAccountIntent : null;
  type CompactionAccounts = {
    delegations: McpPersonalConnectionDelegation[];
    bindings: McpConnectionAccountBinding[];
    metadata: Record<string, unknown>;
  };
  const insertCompactionTurn = async (writer: typeof tx, accounts: CompactionAccounts) =>
    await insertSessionTurn(writer as unknown as Database, {
      turn: {
        id: turnId,
        accountId: session.accountId,
        workspaceId,
        sessionId,
        triggerEventId,
        temporalWorkflowId: workflowId,
        status: "running",
        executionGeneration: 1,
        activeAttemptId: input.attemptId,
        position: Number(position),
        prompt: "",
        resources: [],
        tools: [],
        model: effectivePolicy!.model,
        reasoningEffort: reasoningEffortForMetadata(
          { reasoningEffort: effectivePolicy!.reasoningEffort },
          session.reasoningEffort as ReasoningEffort,
        ),
        latencyMode: latencyModeForMetadata(
          { latencyMode: effectivePolicy!.latencyMode },
          session.latencyMode as LatencyMode,
        ),
        sandboxBackend: latestStarted?.sandboxBackend ?? session.sandboxBackend,
        sandboxOs: latestStarted?.sandboxOs ?? session.sandboxOs,
        metadata: metadataWithTurnDispatchAttempt(
          {
            executionKind: "context_compaction",
            ...accounts.metadata,
          },
          {
            id: input.dispatchId,
            generation: dispatchGeneration,
            triggerEventId,
          },
        ),
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      origin: {
        source: "compaction",
        // Maintenance continues the session's work; keep the
        // surface of the turn it compacts after.
        surface: sessionTurnSurfaceOrNull(latestStarted?.surface),
        // Inherited by the database from the session's latest turn.
        billingOrigin: null,
      },
      authority: {
        initiator: compactionInitiator,
        initiatingHumanSubjectId: compactionInitiatingHumanSubjectId,
        personalConnectionDelegations: accounts.delegations,
        mcpAccountBindings: accounts.bindings,
        // Only a borrowable turn's intent is carried, so later
        // work continuing this compaction never resolves accounts
        // the compacted turn could not lend.
        connectionAccountIntent: compactionIntent,
        xaiProviderAccountAuthoritySnapshot:
          latestStarted?.xaiProviderAccountAuthoritySnapshot ?? sharedCompactionPool!.xai,
        claudeProviderAccountAuthoritySnapshot:
          latestStarted?.claudeProviderAccountAuthoritySnapshot ?? sharedCompactionPool!.claude,
        // The immutable v2 accepted authority of the turn this
        // compacts after. A session with no started turn, or one
        // whose turn predates v2 authority, has none: the empty
        // value, shared capacity only.
        subscriptionAuthority: subscriptionAuthorityV2OrEmpty(latestStarted?.subscriptionAuthority),
        executionContextTurnId: null,
        scheduledTaskRunId: null,
      },
      distinguishAuthorityCopyFailure: true,
    });
  let compactionTurn: Awaited<ReturnType<typeof insertCompactionTurn>> | undefined;
  if (
    compactionPersonalConnectionDelegations.length > 0 ||
    compactionMcpAccountBindings.length > 0
  ) {
    try {
      // Acceptance re-checks live authority in the turn's triggers.
      // A refusal falls back to no accounts instead of failing the
      // claim, so the pending request can still run.
      // The causal-human binding the insert sets is savepoint-local:
      // it stays set for the rest of the claim once released (as on
      // the internal-update path) and is rolled back on refusal.
      compactionTurn = await tx.transaction(
        async (savepoint) =>
          await insertCompactionTurn(savepoint as unknown as typeof tx, {
            delegations: compactionPersonalConnectionDelegations,
            bindings: compactionMcpAccountBindings,
            metadata: compactionConnectionAccountMetadata,
          }),
      );
    } catch (error) {
      // Only the acceptance triggers' refusal falls back. A failed
      // authority copy fails the claim, as it did when the copy ran
      // after the savepoint.
      if (error instanceof SessionTurnAuthorityCopyError) throw error.cause;
      compactionTurn = undefined;
      compactionConnectionAccountMetadata = {
        connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(
          error,
          "acceptance_refused",
        ),
      };
    }
  }
  compactionTurn ??= await insertCompactionTurn(tx, {
    delegations: [],
    bindings: [],
    metadata: compactionConnectionAccountMetadata,
  });
  await registerAttempt(scope, compactionTurn);
  const [requestedEvent] = await tx
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          id: triggerEventId,
          accountId: session.accountId,
          workspaceId,
          sessionId,
          turnId,
          turnGeneration: compactionTurn.executionGeneration,
          turnAttemptId: input.attemptId,
          turnAssociation: "current",
          sequence: session.lastSequence + 1,
          type: "session.context.compaction.requested",
          payload: {
            // A worker-requested idle checkpoint is labeled
            // proactive; /compact and older unlabeled requests
            // remain operator.
            trigger: session.compactRequestTrigger ?? "operator",
            initiator: compactionInitiator.initiator,
          },
          occurredAt: now,
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  if (!requestedEvent) {
    throw new Error("Failed to create context compaction trigger event");
  }
  await tx
    .update(schema.sessions)
    .set({
      status: "running",
      activeTurnId: turnId,
      updatedAt: now,
    })
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)));
  return {
    action: "claimed",
    turn: mapSessionTurnForExecution(compactionTurn),
  };
}
