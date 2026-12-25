import type postgres from "postgres";

const HASH = "a".repeat(64);

export type LearningActivationDestination = "preference" | "instruction_policy";

export type LearningActivationRows = {
  receiptId: string;
  claimId: string;
  approvalRevision: number;
  proposalId: string;
  evidenceId: string;
  destinationId: string;
  revisionId: string;
};

/** An automatic activation as the removed evaluator left it, without its foreign rows. */
export async function insertLearningActivation(
  admin: postgres.Sql,
  scope: { accountId: string; workspaceId: string },
  subjectId: string,
  destination: LearningActivationDestination,
): Promise<LearningActivationRows> {
  const { accountId, workspaceId } = scope;
  const sessionId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const proposalId = crypto.randomUUID();
  const claimId = crypto.randomUUID();
  const evidenceId = crypto.randomUUID();
  const decisionId = crypto.randomUUID();
  const receiptId = crypto.randomUUID();
  const destinationId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const firstReview = crypto.randomUUID();
  const approval = crypto.randomUUID();
  let approvalRevision = 0;
  const service = `service:governed-learning-activation:${HASH}`;
  const content = "Write short release notes.";
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const [{ hash }] = await tx<[{ hash: string }]>`
      select encode(sha256(convert_to(${content}, 'UTF8')), 'hex') as hash`;
    await tx`
      insert into sessions (id, account_id, workspace_id, status, initial_message, model, sandbox_backend,
        sandbox_group_id, tool_policy, root_session_id, nested_agent_depth,
        effective_max_nested_agent_depth, nested_agent_depth_policy_source, reasoning_effort,
        latency_mode)
      values (${sessionId}, ${accountId}, ${workspaceId}, 'idle', 'Remember this', 'test-model', 'none',
        ${sessionId}, ${tx.json({ mode: "workspace_default", inheritedFromSessionId: null })}, ${sessionId}, 0, 1,
        'default', 'low', 'standard')`;
    await tx`
      insert into knowledge_claims (id, account_id, scope_kind, scope_workspace_id, scope_key,
        fact_id, origin, confidence_bps, effective_at, extraction_method, operation_id, input_hash,
        actor_kind, actor_subject_id, initiating_human_subject_id)
      values (${claimId}, ${accountId}, 'workspace', ${workspaceId}, ${`workspace:${workspaceId}:-`},
        ${crypto.randomUUID()}, 'explicit', 9500, now(), 'task-note-promotion-v1', ${claimId},
        ${HASH}, 'human', ${subjectId}, ${subjectId})`;
    const revisions: string[] = [];
    for (const [id, state] of [
      [firstReview, "proposed"],
      [approval, "approved"],
    ] as const) {
      const [review] = await tx<[{ revision: string }]>`
        insert into knowledge_claim_reviews (id, account_id, scope_kind, scope_workspace_id,
          scope_key, claim_id, state, reason, operation_id, input_hash, actor_kind,
          actor_subject_id, initiating_human_subject_id)
        values (${id}, ${accountId}, 'workspace', ${workspaceId}, ${`workspace:${workspaceId}:-`},
          ${claimId}, ${state}, 'Automatic governed-learning activation.', ${id},
          ${HASH}, 'service', ${service}, ${subjectId})
        returning review_revision as revision`;
      revisions.push(review.revision);
    }
    approvalRevision = Number(revisions[1]);
    if (destination === "preference") {
      await tx`
        insert into preference_registry_preferences (id, account_id, stable_key, scope,
          scope_workspace_id, status, active_revision_id, active_revision, active_content_hash,
          activation_version, created_by_subject_id)
        values (${destinationId}, ${accountId}, ${`note-${destinationId.slice(0, 8)}`}, 'workspace',
          ${workspaceId}, 'active', ${revisionId}, 1, ${hash}, 1, ${service})`;
      await tx`
        insert into preference_registry_revisions (id, account_id, preference_id, revision, title,
          description, content, content_hash, conflict_strategy, provenance_source,
          provenance_source_id, trust, created_by_subject_id)
        values (${revisionId}, ${accountId}, ${destinationId}, 1, 'Release notes', 'Length',
          ${content}, ${hash}, 'override', 'knowledge_proposal', ${proposalId},
          'untrusted_proposal', ${service})`;
      await tx`
        insert into preference_registry_events (id, account_id, preference_id, type, version,
          new_revision_id, actor_subject_id, reason)
        values (${eventId}, ${accountId}, ${destinationId}, 'activated', 1, ${revisionId},
          ${service}, 'Automatic governed-learning activation.')`;
      await tx`
        insert into company_brain_preference_proposal_receipts (account_id, workspace_id,
          operation_id, input_hash, knowledge_proposal_id, preference_id, revision_id,
          creation_event_id, session_id, turn_id, attempt_id, execution_generation,
          actor_subject_id, initiating_human_subject_id)
        values (${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH}, ${proposalId},
          ${destinationId}, ${revisionId}, ${eventId}, ${sessionId}, ${turnId}, ${attemptId}, 1,
          ${service}, ${subjectId})`;
    } else {
      await tx`
        insert into workspace_instruction_policy_revisions (id, account_id, workspace_id, revision,
          kind, scope, content, content_hash, provenance_source, provenance_source_id,
          created_by_subject_id)
        values (${revisionId}, ${accountId}, ${workspaceId}, 1, 'policy', 'global', ${content},
          ${hash}, 'knowledge_proposal', ${proposalId}, ${service})`;
      await tx`
        insert into workspace_instruction_policy_onboarding_proposals (id, operation_id,
          request_fingerprint, account_id, workspace_id, kind, scope, source_id, source_version,
          confidence_bps, baseline_activation_version, draft_revision_id, draft_revision,
          draft_content_hash, created_by_subject_id)
        values (${destinationId}, ${crypto.randomUUID()}, ${HASH}, ${accountId}, ${workspaceId},
          'policy', 'global', ${proposalId}, ${hash}, 9500, 0, ${revisionId}, 1, ${hash},
          ${service})`;
      await tx`
        insert into workspace_instruction_policy_heads (account_id, workspace_id, kind, scope,
          revision_id, revision, content_hash, activation_version)
        values (${accountId}, ${workspaceId}, 'policy', 'global', ${revisionId}, 1, ${hash}, 1)`;
    }
    await tx`
      insert into governed_learning_decision_receipts (id, account_id, workspace_id, operation_id,
        input_hash, session_id, turn_id, attempt_id, execution_generation,
        initiating_human_subject_id, policy_snapshot_id, policy_snapshot_hash,
        policy_activation_version, source_kind, source_id, proposal_id, proposal_input_hash,
        proposal_content_hash, claim_id, claim_input_hash, evidence_id, evidence_input_hash,
        evidence_content_hash, evidence_authority_hash, review_revision, review_state,
        effective_mode, confidence_bps, conflict_count, outcome, reason_codes, automatic_eligible,
        confidence_floor_bps)
      values (${decisionId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH},
        ${sessionId}, ${turnId}, ${attemptId}, 1, ${subjectId}, ${crypto.randomUUID()}, ${HASH}, 1,
        'task-note', ${crypto.randomUUID()}, ${proposalId}, ${HASH}, ${HASH}, ${claimId}, ${HASH},
        ${evidenceId}, ${HASH}, ${HASH}, ${HASH}, 1, 'proposed', 'automatic', 9500, 0, 'automatic',
        '{policy_automatic}', true, 8500)`;
    await tx`
      insert into governed_learning_activation_receipts (id, account_id, workspace_id, operation_id,
        input_hash, decision_receipt_id, initiating_human_subject_id, service_actor_subject_id,
        policy_revision_id, policy_hash, policy_activation_version, source_kind, source_id,
        source_authority_hash, proposal_id, claim_id, evidence_id, knowledge_previous_review_id,
        knowledge_previous_review_revision, knowledge_approval_review_id,
        knowledge_approval_review_revision, knowledge_approval_input_hash, destination,
        destination_proposal_id, destination_revision_id, destination_old_version,
        destination_new_content_hash, destination_new_version, destination_event_id, effective_at)
      values (${receiptId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${HASH},
        ${decisionId}, ${subjectId}, ${service}, ${crypto.randomUUID()}, ${HASH}, 1, 'task-note',
        ${crypto.randomUUID()}, ${HASH}, ${proposalId}, ${claimId}, ${evidenceId}, ${firstReview},
        ${revisions[0]!}, ${approval}, ${revisions[1]!}, ${HASH}, ${destination}, ${destinationId}, ${revisionId}, 0, ${hash}, 1,
        ${eventId}, now())`;
  });
  return {
    receiptId,
    claimId,
    approvalRevision,
    proposalId,
    evidenceId,
    destinationId,
    revisionId,
  };
}
