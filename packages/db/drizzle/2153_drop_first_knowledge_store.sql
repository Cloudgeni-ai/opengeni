-- deployment-mode: rolling
-- contract-step: migration 2152 and its release ("Stop reading the tables of the first Knowledge store", #9508) removed the last reads and writes of these tables; since that release no binary uses them
-- online-safety-exception: explicit-lock: dropping the tables and their foreign keys takes ACCESS EXCLUSIVE on workspaces and managed_accounts anyway; taking every lock first means it never waits for a stronger lock on a table it already holds, and the runner retries with short lock timeouts
-- Drops the 16 tables of the first Knowledge store, the foreign keys that point
-- at them and the routines that only served them. Knowledge entries, Skills and
-- instructions replaced it. The receipts of learning activations stay, with the
-- identifiers they always had.
--
-- No CASCADE on the tables: an unexpected dependency must stop the whole file.

LOCK TABLE
  workspaces,
  managed_accounts,
  scheduled_task_runs,
  company_brain_preference_proposal_receipts,
  governed_learning_activation_receipts,
  governed_learning_activation_undo_receipts,
  governed_learning_decision_receipts,
  knowledge_entries,
  preference_registry_revisions,
  skill_write_receipts,
  workspace_instruction_policy_revisions,
  knowledge_change_proposals,
  knowledge_claim_evidence,
  knowledge_claim_relations,
  knowledge_claim_reviews,
  knowledge_claims,
  knowledge_document_versions,
  knowledge_entities,
  knowledge_entity_aliases,
  knowledge_facts,
  knowledge_lifecycle_events,
  knowledge_operation_receipts,
  knowledge_providers,
  knowledge_source_acl_versions,
  knowledge_source_objects,
  knowledge_sources,
  knowledge_sync_runs
IN ACCESS EXCLUSIVE MODE;

ALTER TABLE governed_learning_activation_receipts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_entries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_registry_revisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_write_receipts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE workspace_instruction_policy_revisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_claims NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_claim_reviews NO FORCE ROW LEVEL SECURITY;

DO $nothing_is_lost$
DECLARE
  -- Both count only claims whose latest review still approves them: a person who
  -- decides that a claim isn't wanted adds a review that revokes it.
  -- Applied to a Skill or an instruction that is neither there nor removed on purpose.
  lost_applied bigint := (
    SELECT count(DISTINCT applied.claim_id)
    FROM governed_learning_activation_receipts applied
    WHERE (
        SELECT review.state FROM knowledge_claim_reviews review
        WHERE review.account_id = applied.account_id AND review.claim_id = applied.claim_id
        ORDER BY review.review_revision DESC LIMIT 1
      ) = 'approved'
      AND NOT EXISTS (
        SELECT 1 FROM preference_registry_revisions revision
        WHERE revision.id = applied.destination_revision_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_instruction_policy_revisions revision
        WHERE revision.id = applied.destination_revision_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM skill_write_receipts removal
        WHERE removal.account_id = applied.account_id
          AND removal.receipt ->> 'removed' = 'true'
          AND removal.receipt ->> 'skillId' = applied.destination_proposal_id::text
      )
  );
  -- Approved, but neither applied nor moved to a Knowledge entry.
  lost_approved bigint := (
    SELECT count(*)
    FROM knowledge_claims claim
    WHERE (
        SELECT review.state FROM knowledge_claim_reviews review
        WHERE review.account_id = claim.account_id AND review.claim_id = claim.id
        ORDER BY review.review_revision DESC LIMIT 1
      ) = 'approved'
      AND NOT EXISTS (
        SELECT 1 FROM knowledge_entries entry
        WHERE entry.account_id = claim.account_id AND entry.legacy_claim_id = claim.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM governed_learning_activation_receipts applied
        WHERE applied.account_id = claim.account_id AND applied.claim_id = claim.id
      )
  );
BEGIN
  IF lost_applied + lost_approved > 0 THEN
    RAISE EXCEPTION
      'The first Knowledge store still holds % applied and % approved claims that exist nowhere else',
      lost_applied, lost_approved
      USING HINT = 'See "Claims that exist nowhere else" in docs/knowledge.md.';
  END IF;
END;
$nothing_is_lost$;

ALTER TABLE workspace_instruction_policy_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_write_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_registry_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE governed_learning_activation_receipts FORCE ROW LEVEL SECURITY;

ALTER TABLE scheduled_task_runs
  DROP CONSTRAINT scheduled_task_runs_knowledge_sync_fk;
ALTER TABLE company_brain_preference_proposal_receipts
  DROP CONSTRAINT company_brain_preference_proposal_re_knowledge_proposal_id_fkey;
ALTER TABLE governed_learning_decision_receipts
  DROP CONSTRAINT governed_learning_decision_receipts_proposal_fk,
  DROP CONSTRAINT governed_learning_decision_receipts_claim_fk,
  DROP CONSTRAINT governed_learning_decision_receipts_evidence_fk;
ALTER TABLE governed_learning_activation_receipts
  DROP CONSTRAINT governed_learning_activation__knowledge_approval_review_id_fkey,
  DROP CONSTRAINT governed_learning_activation__knowledge_previous_review_id_fkey,
  DROP CONSTRAINT governed_learning_activation_receipts_claim_id_fkey,
  DROP CONSTRAINT governed_learning_activation_receipts_evidence_id_fkey,
  DROP CONSTRAINT governed_learning_activation_receipts_proposal_id_fkey;
ALTER TABLE governed_learning_activation_undo_receipts
  DROP CONSTRAINT governed_learning_activation_knowledge_approval_review_id_fkey1;

-- These two receipts could also go when their old claim went. Now only their
-- workspace, chat, turn, attempt or policy snapshot can take them along.
CREATE OR REPLACE FUNCTION reject_governed_learning_decision_receipt_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE'
    AND pg_catalog.pg_trigger_depth() > 1
    AND (
      NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id)
      OR NOT EXISTS (
        SELECT 1 FROM sessions
        WHERE workspace_id = OLD.workspace_id AND id = OLD.session_id
      )
      OR NOT EXISTS (
        SELECT 1 FROM session_turns
        WHERE workspace_id = OLD.workspace_id AND id = OLD.turn_id
      )
      OR NOT EXISTS (
        SELECT 1 FROM session_turn_attempts
        WHERE workspace_id = OLD.workspace_id AND id = OLD.attempt_id
      )
      OR NOT EXISTS (
        SELECT 1 FROM workspace_learning_policy_snapshots WHERE id = OLD.policy_snapshot_id
      )
    )
  THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Governed-learning decision receipts are immutable'
    USING ERRCODE = '55000';
END;
$function$;

CREATE OR REPLACE FUNCTION reject_remember_knowledge_confirmation_receipt_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND pg_catalog.pg_trigger_depth() > 1 AND (
    NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id)
    OR NOT EXISTS (SELECT 1 FROM sessions WHERE workspace_id = OLD.workspace_id AND id = OLD.session_id)
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'remember Knowledge confirmation receipts are immutable' USING ERRCODE = '55000';
END;
$function$;

DO $receipt_trigger_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION %1$I.reject_governed_learning_decision_receipt_mutation() SET search_path = pg_catalog, %1$I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION %1$I.reject_remember_knowledge_confirmation_receipt_mutation() SET search_path = pg_catalog, %1$I, pg_temp', current_schema());
END;
$receipt_trigger_search_path$;

-- These return rows of the tables, so they go first.
DROP FUNCTION governed_learning_apply_knowledge_review(uuid, uuid, uuid, uuid, uuid, bigint, text, text, text);
DROP FUNCTION governed_learning_apply_knowledge_review(uuid, uuid, uuid, uuid, uuid, bigint, text, text, text, text);
DROP FUNCTION scoped_knowledge_complete_sync(uuid, uuid, text, text, timestamp with time zone, jsonb, text, text, text);

-- One closed group: every foreign key between these tables goes with them.
DROP TABLE
  knowledge_change_proposals,
  knowledge_claim_evidence,
  knowledge_claim_relations,
  knowledge_claim_reviews,
  knowledge_claims,
  knowledge_document_versions,
  knowledge_entities,
  knowledge_entity_aliases,
  knowledge_facts,
  knowledge_lifecycle_events,
  knowledge_operation_receipts,
  knowledge_providers,
  knowledge_source_acl_versions,
  knowledge_source_objects,
  knowledge_sources,
  knowledge_sync_runs
RESTRICT;

DROP SEQUENCE knowledge_claim_review_revision_seq;

DROP FUNCTION activate_governed_learning_decision(uuid, uuid, uuid, uuid);
DROP FUNCTION activate_human_confirmed_learning_decision(uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION confirm_remember_knowledge_claim(uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid);
DROP FUNCTION evaluate_governed_learning_proposal(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION governed_learning_guard_service_review();
DROP FUNCTION knowledge_entry_confirm_legacy(uuid, uuid, jsonb, jsonb);
DROP FUNCTION knowledge_instruction_confirm_legacy(uuid, uuid, jsonb, jsonb);
DROP FUNCTION knowledge_legacy_version_visible(uuid, uuid);
DROP FUNCTION knowledge_source_sync_lock_authority(uuid, uuid, uuid);
DROP FUNCTION materialize_remember_knowledge_memory(uuid, uuid, uuid);
DROP FUNCTION validate_task_note_knowledge_evidence();
DROP FUNCTION scoped_knowledge_advance_object_version(uuid, uuid, bigint, bigint, uuid, text, text, text, text, text, text);
DROP FUNCTION scoped_knowledge_advance_source_acl(uuid, uuid, bigint, bigint, uuid, text, text, text, text, text, text);
DROP FUNCTION scoped_knowledge_apply_lifecycle(uuid, text, uuid, text, bigint, text, text, text, text, text, text);
DROP FUNCTION scoped_knowledge_guard_acl_insert();
DROP FUNCTION scoped_knowledge_guard_head_insert();
DROP FUNCTION scoped_knowledge_guard_object_mutation();
DROP FUNCTION scoped_knowledge_guard_provider_mutation();
DROP FUNCTION scoped_knowledge_guard_source_mutation();
DROP FUNCTION scoped_knowledge_guard_sync_insert();
DROP FUNCTION scoped_knowledge_guard_sync_mutation();
DROP FUNCTION scoped_knowledge_guard_version_insert();
DROP FUNCTION scoped_knowledge_reject_immutable_mutation();
DROP FUNCTION scoped_knowledge_validate_bridge();
DROP FUNCTION scoped_knowledge_validate_claim_relation();
DROP FUNCTION opengeni_private.scoped_knowledge_actor_authorized(text, text, text);
DROP FUNCTION opengeni_private.scoped_knowledge_actor_valid(text, text, text);
DROP FUNCTION opengeni_private.scoped_knowledge_scope_key(text, uuid, text);
DROP FUNCTION opengeni_private.scoped_knowledge_scope_valid(text, uuid, text);
-- opengeni_private.scoped_knowledge_scope_visible stays: it decides who sees
-- documents and document_chunks.
