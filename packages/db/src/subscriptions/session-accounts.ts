import {
  type SessionEvent,
  readTurnExecutionPolicyV1,
  readTurnServingPolicyV1,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { codexSelectionDiagnostics } from "../codex-selection-diagnostics";
import { type Database, rawRows } from "../database";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import {
  type AppendEventInput,
  appendSessionEventsForTurnAttempt,
  withWorkspaceSessionEventActivityRls,
} from "../sessions/event-append";
import { mapEvent } from "../sessions/event-rows";
import { sessionEventPayloadRecord } from "../sessions/turn-metadata";
import { CodexCredentialLeaseAttemptFencedError } from "./codex-credentials";

/** Lease-backed serving audit, written after placement in its own fenced
 * transaction. Proposals and claim-time provenance alone emit no transition.
 */
export async function recordSubscriptionCoreServingSelectionForTurnAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    provider: string;
    connectionId: string;
    modelId: string;
    reason: import("@opengeni/contracts").TurnServingPolicyV1["reason"];
  },
): Promise<{ events: SessionEvent[]; previousProvider: string | null }> {
  return withWorkspaceSessionEventActivityRls(db, input.workspaceId, true, async (tx) => {
    const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, sessionLock: "no_key_update" });
    if (!fence.allowed || !fence.session || fence.turn.accountId !== input.accountId)
      throw new Error("Subscription selection attempt fenced");
    const stored = readTurnServingPolicyV1(fence.turn.metadata);
    const revision = stored.kind === "valid" ? stored.revisions.at(-1) : undefined;
    if (
      !revision ||
      revision.executionGeneration !== input.executionGeneration ||
      revision.policy.productModelId !== input.modelId
    )
      throw new Error("Subscription selection requires this generation's serving revision");
    const key = `opengeni:subscription-selection:${input.attemptId}`;
    const prior = await tx
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          inArray(schema.sessionEvents.clientEventId, [key, `${key}:switch`]),
        ),
      )
      .orderBy(asc(schema.sessionEvents.sequence));
    if (prior.length) {
      const selected = prior.find((event) => event.type === "subscription.account.selected");
      if (!selected) throw new Error("Subscription selection receipt missing");
      const payload = sessionEventPayloadRecord(selected.payload, selected.payloadCodecVersion);
      if (
        payload.connectionId !== input.connectionId ||
        payload.provider !== input.provider ||
        payload.modelId !== input.modelId
      )
        throw new Error("An attempt cannot record conflicting subscription selections");
      return {
        events: prior.map(mapEvent),
        previousProvider:
          typeof payload.previousProvider === "string" ? payload.previousProvider : null,
      };
    }
    // Provenance is not dispatch permission. An event describes only a live,
    // committed placement of this exact generation, never a pending proposal.
    const [lease] = await rawRows<{ present: boolean }>(
      tx,
      sql`select exists (
      select 1 from subscription_leases where account_id=${input.accountId}::uuid
        and workspace_id=${input.workspaceId}::uuid and session_id=${input.sessionId}::uuid
        and turn_id=${input.turnId}::uuid and provider=${input.provider}
        and connection_id=${input.connectionId}::uuid and generation=${input.executionGeneration}
        and leased_until > clock_timestamp()
    ) as present`,
    );
    if (!lease?.present) throw new Error("Subscription selection requires its live placed lease");
    const [last] = await tx
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          eq(schema.sessionEvents.type, "subscription.account.selected"),
        ),
      )
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1);
    const previous = last
      ? sessionEventPayloadRecord(last.payload, last.payloadCodecVersion)
      : null;
    const previousProvider = typeof previous?.provider === "string" ? previous.provider : null;
    const fromAccountId = typeof previous?.connectionId === "string" ? previous.connectionId : null;
    const accepted = readTurnExecutionPolicyV1(fence.turn.metadata);
    const fromModelId =
      typeof previous?.modelId === "string"
        ? previous.modelId
        : accepted.kind === "valid"
          ? accepted.policy.productModelId
          : input.modelId;
    const common = {
      provider: input.provider,
      executionGeneration: input.executionGeneration,
      servingHistoryPosition: revision.historyPosition,
      reason: input.reason,
      preferredModelId: accepted.kind === "valid" ? accepted.policy.productModelId : input.modelId,
      reasoningEffort: revision.policy.reasoningEffort,
      latencyMode: revision.policy.latencyMode,
    };
    const events: AppendEventInput[] = [];
    if (
      (fromAccountId !== null && fromAccountId !== input.connectionId) ||
      fromModelId !== input.modelId
    )
      events.push({
        type: "subscription.account.switched",
        clientEventId: `${key}:switch`,
        payload: {
          ...common,
          fromProvider: previousProvider,
          fromAccountId,
          toAccountId: input.connectionId,
          fromModelId,
          toModelId: input.modelId,
        },
      });
    events.push({
      type: "subscription.account.selected",
      clientEventId: key,
      payload: {
        ...common,
        previousProvider,
        connectionId: input.connectionId,
        modelId: input.modelId,
      },
    });
    const appended = await appendSessionEventsForTurnAttempt(
      tx,
      input.workspaceId,
      input.sessionId,
      input.turnId,
      input.executionGeneration,
      input.attemptId,
      events,
    );
    if (!appended.accepted) throw new Error("Subscription selection attempt fenced");
    return { events: appended.events, previousProvider };
  });
}

/** Legacy Codex audit/alias, projected from core placement without writing
 * the old session credential pointer. Idempotent under the same attempt fence.
 */
export async function recordSubscriptionCoreCodexSelectionForTurnAttempt(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    credentialId: string;
    previousCredentialId: string | null;
    strategy: string;
    reusedLease: boolean;
    pinnedCredentialId: string | null;
    eligibleCount: number;
    connectedCount: number;
  },
): Promise<{ events: SessionEvent[]; diagnostics: ReturnType<typeof codexSelectionDiagnostics> }> {
  return await withWorkspaceSessionEventActivityRls(db, input.workspaceId, true, async (tx) => {
    const fence = await lockTurnAttemptWriteFenceTx(tx, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      executionGeneration: input.executionGeneration,
      attemptId: input.attemptId,
      sessionLock: "no_key_update",
    });
    if (!fence.allowed || !fence.session) throw new CodexCredentialLeaseAttemptFencedError();
    const key = `opengeni:codex-selection:${input.attemptId}`;
    const prior = await tx
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          inArray(schema.sessionEvents.clientEventId, [key, `${key}:switch`]),
        ),
      )
      .orderBy(asc(schema.sessionEvents.sequence));
    if (prior.length) {
      const receipt = prior.find((event) => event.type === "codex.credential.selected");
      if (!receipt) throw new Error("Codex selection receipt missing");
      const payload = sessionEventPayloadRecord(receipt.payload, receipt.payloadCodecVersion);
      if (payload.credentialId !== input.credentialId)
        throw new Error("An attempt cannot record two different Codex selections");
      return {
        events: prior.map(mapEvent),
        diagnostics: {
          transition: payload.transition,
          source: payload.source,
          reason: payload.reason,
        } as ReturnType<typeof codexSelectionDiagnostics>,
      };
    }
    const previousCredentialId = input.previousCredentialId;
    const diagnostics = codexSelectionDiagnostics({
      ...input,
      pinSource: input.pinnedCredentialId ? "manual" : null,
    });
    const events: AppendEventInput[] = [];
    if (previousCredentialId !== null && previousCredentialId !== input.credentialId) {
      events.push({
        type: "codex.account.switched",
        clientEventId: `${key}:switch`,
        payload: {
          fromAccountId: previousCredentialId,
          toAccountId: input.credentialId,
          reason: diagnostics.source === "manual_pin" ? "manual" : "rotation",
        },
      });
    }
    events.push({
      type: "codex.credential.selected",
      clientEventId: key,
      payload: {
        credentialId: input.credentialId,
        strategy: input.strategy,
        ...diagnostics,
        previousCredentialId,
        eligibleCount: input.eligibleCount,
        connectedCount: input.connectedCount,
        reused: input.reusedLease,
      },
    });
    const appended = await appendSessionEventsForTurnAttempt(
      tx,
      input.workspaceId,
      input.sessionId,
      input.turnId,
      input.executionGeneration,
      input.attemptId,
      events,
    );
    if (!appended.accepted) throw new CodexCredentialLeaseAttemptFencedError();
    return { events: appended.events, diagnostics };
  });
}
