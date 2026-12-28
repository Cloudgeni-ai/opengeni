import type {
  BillingOrigin,
  ClaudeProviderAccountAuthoritySnapshotV1,
  LatencyMode,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  ReasoningEffort,
  ResourceRef,
  SandboxBackend,
  SandboxOs,
  SessionTurn,
  SessionTurnSource,
  SessionTurnSurface,
  ToolRef,
  TurnInitiator,
  TurnInitiatorContext,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import {
  setRlsContext,
  setSubjectRlsContext,
  withSessionActivityRlsContext,
  type Database,
} from "./database";
import { sharedPoolSubscriptionAuthoritySnapshotsInTransaction } from "./accepted-subscription-authority";
import { mapSessionTurn } from "./session-turn-mapping";
import { parseAcceptedMcpAccountBindings } from "./mcp-account-bindings";
import { assertActiveManagedHumanOrganizationMembership } from "./organization-membership-lifecycle";
import * as schema from "./schema";
import { evaluateSessionControl } from "./session-control/effective-control";
import {
  insertSessionTurn,
  type SessionTurnRow,
  type SessionTurnRowValues,
} from "./session-turn-creation";
import {
  coreSubscriptionAuthorityV2ForAcceptanceInTransaction,
  subscriptionAuthorityV2OrEmpty,
} from "./subscription-core-acceptance-authority";

export type EnqueueSessionTurnForTestInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  triggerEventId: string;
  temporalWorkflowId: string;
  source: SessionTurnSource;
  /** Content-free product surface the request entered through. */
  surface?: SessionTurnSurface | null;
  /** Funding origin frozen on the turn; null inherits the session's latest. */
  billingOrigin?: BillingOrigin | null;
  prompt: string;
  modelContext?: string | null;
  resources: ResourceRef[];
  tools: ToolRef[];
  toolsProvided?: boolean;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode?: LatencyMode;
  sandboxBackend: SandboxBackend;
  sandboxOs?: SandboxOs | null;
  metadata: Record<string, unknown>;
  lineage?: Record<string, unknown>;
  initiator: TurnInitiator;
  initiatorContext?: TurnInitiatorContext;
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  xaiProviderAccountAuthoritySnapshot?: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  /** Steer inserts before all waiting prompts; Send appends after them. */
  placement?: "head" | "tail";
};

/**
 * Test and profiling fixture: queue a human/API turn with caller-chosen
 * execution fields, without the admission, event and routing work of a real
 * prompt. The row itself is created by `insertSessionTurn`, the same function
 * every production path uses, so the turn's origin and accepted authority
 * follow production's rules. Never call it from production code.
 */
export async function enqueueSessionTurnForTest(
  db: Database,
  input: EnqueueSessionTurnForTestInput,
): Promise<SessionTurn> {
  if (input.source !== "user" && input.source !== "api") {
    throw new Error("Only human prompts may enter the visible session queue");
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (transaction) => {
        const tx = transaction as unknown as Database;
        const effectiveControl = await evaluateSessionControl(
          tx,
          input.workspaceId,
          input.sessionId,
          { lock: "share" },
        );
        if (input.initiator.kind === "subject") {
          await setSubjectRlsContext(tx, input.initiator.subjectId);
          await assertActiveManagedHumanOrganizationMembership(tx, {
            accountId: input.accountId,
            subjectId: input.initiator.subjectId,
          });
        }
        const [lockedSession] = await tx
          .select()
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .for("no key update")
          .limit(1);
        if (!lockedSession) {
          throw new Error(`Session not found: ${input.sessionId}`);
        }
        const atHead = input.placement === "head";
        const position = atHead
          ? Number(lockedSession.queueHeadPosition) - 1
          : Number(lockedSession.queueTailPosition) + 1;
        const acceptedAt = new Date();
        const initiatingHumanSubjectId =
          input.initiator.kind === "subject" ? input.initiator.subjectId : null;
        // Callers that froze no pool resolve the organization or workspace
        // pool; a personal pool always requires an explicit frozen snapshot.
        const sharedTurnPool =
          input.xaiProviderAccountAuthoritySnapshot === undefined ||
          input.claudeProviderAccountAuthoritySnapshot === undefined
            ? await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(tx, input.workspaceId)
            : null;
        const row = await insertSessionTurn(tx, {
          turn: {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            triggerEventId: input.triggerEventId,
            temporalWorkflowId: input.temporalWorkflowId,
            status: "queued",
            promptRouting: "queued_for_execution",
            position,
            prompt: input.prompt,
            modelContext: input.modelContext ?? null,
            resources: input.resources,
            tools: input.tools,
            toolsProvided: input.toolsProvided ?? false,
            model: input.model,
            reasoningEffort: input.reasoningEffort,
            latencyMode: input.latencyMode ?? "standard",
            sandboxBackend: input.sandboxBackend,
            sandboxOs: input.sandboxOs ?? null,
            metadata: input.metadata,
            lineage: input.lineage ?? {},
            createdAt: acceptedAt,
            updatedAt: acceptedAt,
          },
          origin: {
            source: input.source,
            surface: input.surface ?? null,
            billingOrigin: input.billingOrigin ?? null,
          },
          authority: {
            initiator: { initiator: input.initiator, context: input.initiatorContext ?? {} },
            initiatingHumanSubjectId,
            personalConnectionDelegations: input.personalConnectionDelegations ?? [],
            mcpAccountBindings: parseAcceptedMcpAccountBindings(input.mcpAccountBindings),
            connectionAccountIntent: null,
            xaiProviderAccountAuthoritySnapshot:
              input.xaiProviderAccountAuthoritySnapshot ?? sharedTurnPool!.xai,
            claudeProviderAccountAuthoritySnapshot:
              input.claudeProviderAccountAuthoritySnapshot ?? sharedTurnPool!.claude,
            // The human prompt rule: the named human's own acceptance, or the
            // empty value for service and API work.
            subscriptionAuthority: subscriptionAuthorityV2OrEmpty(
              await coreSubscriptionAuthorityV2ForAcceptanceInTransaction(tx, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                acceptingSubjectId: initiatingHumanSubjectId,
              }),
            ),
            executionContextTurnId: null,
            scheduledTaskRunId: null,
          },
        });
        await tx
          .update(schema.sessions)
          .set({
            queueVersion: lockedSession.queueVersion + 1,
            ...(atHead ? { queueHeadPosition: position } : { queueTailPosition: position }),
            status:
              effectiveControl.state === "active" && lockedSession.activeTurnId === null
                ? "queued"
                : lockedSession.status,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        return mapSessionTurn(row);
      }),
  );
}

/**
 * Test fixture for hand-built rows: create one turn in the caller's own
 * transaction (for example a running turn whose attempt the test inserts
 * next, with guards the test turned off) through `insertSessionTurn`,
 * so it carries production's origin and accepted authority: the workspace's
 * shared provider pool and the initiating human's subscription acceptance, or
 * the empty value for service work. It sets the turn's tenant RLS scope for
 * the rest of the transaction. No session or queue bookkeeping.
 */
export async function insertSessionTurnRowForTest(
  db: Database,
  input: {
    turn: SessionTurnRowValues;
    source?: SessionTurnSource;
    initiator: TurnInitiator;
    initiatorContext?: TurnInitiatorContext;
    /** Defaults to the subject initiator; null for pure service work. */
    initiatingHumanSubjectId?: string | null;
    scheduledTaskRunId?: string | null;
  },
): Promise<SessionTurnRow> {
  const { turn } = input;
  const initiatingHumanSubjectId =
    input.initiatingHumanSubjectId !== undefined
      ? input.initiatingHumanSubjectId
      : input.initiator.kind === "subject"
        ? input.initiator.subjectId
        : null;
  // The turn's tenant scope, as every production caller holds it.
  await setRlsContext(db, { accountId: turn.accountId, workspaceId: turn.workspaceId });
  const pool = await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(db, turn.workspaceId);
  return await insertSessionTurn(db, {
    turn,
    origin: { source: input.source ?? "user", surface: null, billingOrigin: null },
    authority: {
      initiator: { initiator: input.initiator, context: input.initiatorContext ?? {} },
      initiatingHumanSubjectId,
      personalConnectionDelegations: [],
      mcpAccountBindings: null,
      connectionAccountIntent: null,
      xaiProviderAccountAuthoritySnapshot: pool.xai,
      claudeProviderAccountAuthoritySnapshot: pool.claude,
      subscriptionAuthority: subscriptionAuthorityV2OrEmpty(
        await coreSubscriptionAuthorityV2ForAcceptanceInTransaction(db, {
          accountId: turn.accountId,
          workspaceId: turn.workspaceId,
          sessionId: turn.sessionId,
          acceptingSubjectId: initiatingHumanSubjectId,
        }),
      ),
      executionContextTurnId: null,
      scheduledTaskRunId: input.scheduledTaskRunId ?? null,
    },
  });
}
