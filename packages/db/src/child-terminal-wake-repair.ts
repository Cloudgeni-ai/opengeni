import { SessionSystemUpdatePayload } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";
import { fromPostgresLosslessJson } from "./lossless-json";
import {
  sessionAttemptPendingWritersSql,
  sessionPendingWriterAttemptIdsSql,
} from "./session-attempt-writers";

type Candidate = { accountId: string; workspaceId: string; sessionId: string };

/** Verify the exact accepted child receipt under the caller's session fence.
 * A child's terminal result can wake a parent with no goal; a deferred or
 * mismatched notice cannot supply that authority. */
export async function hasAcceptedChildTerminalWakeInput(
  tx: Database,
  candidate: Candidate,
  holdSequence: number | null,
): Promise<boolean> {
  const [blocked] = await rawRows<{ pending: boolean }>(
    tx,
    sql`
        select exists (
          select 1 from session_turns turn
          where turn.workspace_id = ${candidate.workspaceId} and turn.session_id = ${candidate.sessionId}
            and turn.status in ('queued', 'running', 'requires_action', 'waiting_capacity')
        ) or exists (
          select 1 from session_turn_attempts attempt
          where attempt.account_id = ${candidate.accountId}
            and attempt.workspace_id = ${candidate.workspaceId} and attempt.session_id = ${candidate.sessionId}
            and (attempt.state <> 'closed'
              or (attempt.quiesced_at is null and (
                attempt.outcome = 'interrupted_recoverable'
                or exists (select 1 from session_attempt_interruptions interruption
                  where interruption.workspace_id = attempt.workspace_id
                    and interruption.session_id = attempt.session_id
                    and interruption.attempt_id = attempt.id
                    and interruption.state in ('pending', 'delivered', 'acknowledged', 'settled', 'rejected_stale'))
              ))
              or (attempt.id in ${sessionPendingWriterAttemptIdsSql(candidate)}
                and (${sessionAttemptPendingWritersSql(sql`attempt`, "physical")}
                  or ${sessionAttemptPendingWritersSql(sql`attempt`, "inference")})))
        ) as pending`,
  );
  if (blocked?.pending) return false;
  // A terminal compaction failure holds the input that was already pending;
  // re-registering a wake for it would only re-signal a workflow with
  // nothing admissible. Newer results still repair normally.
  const pending = await rawRows<{
    source_id: string;
    child_id: string;
    payload: unknown;
    payload_codec_version: number | null;
  }>(
    tx,
    sql`
        select input.source_id, child.id as child_id, input.payload, input.payload_codec_version
        from session_system_updates input
        join session_system_update_outbox producer
          on producer.account_id = input.account_id and producer.workspace_id = input.workspace_id
          and producer.target_session_id = input.session_id and producer.dedupe_key = input.dedupe_key
          and producer.source_id = input.source_id and producer.kind = 'child_terminal_result'
          and producer.status = 'delivered'
          and (producer.update_id is null or producer.update_id = input.id)
          and producer.personal_connection_delegations = input.personal_connection_delegations
          and producer.mcp_account_bindings is not distinct from input.mcp_account_bindings
          and producer.xai_provider_account_authority_snapshot = input.xai_provider_account_authority_snapshot
          and producer.claude_provider_account_authority_snapshot = input.claude_provider_account_authority_snapshot
        join sessions child on child.id = producer.source_session_id
          and child.account_id = input.account_id and child.workspace_id = input.workspace_id
          and child.parent_session_id = input.session_id and child.id::text = input.source_id
        where input.account_id = ${candidate.accountId} and input.workspace_id = ${candidate.workspaceId}
          and input.session_id = ${candidate.sessionId} and input.state = 'pending'
          and input.kind = 'child_terminal_result'
          and input.payload ->> 'childSessionId' = input.source_id
          and input.lineage ->> 'parentSessionId' = input.session_id::text
          and (${holdSequence}::bigint is null or exists (
            select 1 from session_events pending_event
            where pending_event.workspace_id = input.workspace_id
              and pending_event.session_id = input.session_id
              and pending_event.type = 'system.update.pending'
              and pending_event.sequence > ${holdSequence}::bigint
              and pending_event.payload ->> 'updateId' = input.id::text
          ))
        limit 100`,
  );
  return pending.some((input) => {
    const payload = SessionSystemUpdatePayload.safeParse(
      fromPostgresLosslessJson(input.payload, input.payload_codec_version),
    );
    return (
      payload.success &&
      payload.data.type === "child_terminal_result" &&
      payload.data.childSessionId === input.child_id &&
      input.source_id === input.child_id
    );
  });
}
