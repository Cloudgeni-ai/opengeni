-- deployment-mode: rolling
-- The tables of the first Knowledge store (knowledge_claims, knowledge_sources,
-- knowledge_document_versions and 13 more) are no longer written. Eight routines
-- still read them. This removes those reads, so that a later migration can drop
-- the tables. Signatures, owners and grants stay as they are, and the previous
-- release keeps working: it calls the same routines.
--
-- Document versions imported by the removed Google Drive source sync decide who
-- may read a file. An installation that still has some must not lose that rule
-- silently, so the migration stops there.
ALTER TABLE knowledge_document_versions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_entries NO FORCE ROW LEVEL SECURITY;

DO $imported_documents$
DECLARE
  imported_files bigint := (
    SELECT count(*) FROM knowledge_document_versions WHERE file_id IS NOT NULL
  );
  imported_entries bigint := (
    SELECT count(*) FROM knowledge_entries WHERE legacy_document_version_id IS NOT NULL
  );
BEGIN
  IF imported_files + imported_entries > 0 THEN
    RAISE EXCEPTION
      'This installation still limits who may read % files and % Knowledge entries imported by the removed Google Drive source sync',
      imported_files, imported_entries
      USING HINT = 'See "Documents imported by the old Google Drive source sync" in docs/knowledge.md.';
  END IF;
END;
$imported_documents$;

ALTER TABLE knowledge_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_document_versions FORCE ROW LEVEL SECURITY;

-- An undo no longer writes a review row, so its receipt can't point at one.
ALTER TABLE governed_learning_activation_undo_receipts
  DROP CONSTRAINT governed_learning_activation__knowledge_revocation_review__fkey;

DO $stop_reading$
DECLARE
  change record;
  definition text;
  edit text[];
BEGIN
  FOR change IN
    SELECT * FROM (VALUES
      -- Only imported document versions could make a file unreadable here.
      ('google_drive_file_authorized(uuid, uuid, text, uuid)', ARRAY[
        [$old$    DECLARE protected boolean := false;
$old$,
        $new$$new$],
        [$old$        IF file_exists THEN
          -- Bytes a Google Drive source sync imported stay unreadable: their
          -- per-person Drive permission evidence came only from that sync.
          SELECT EXISTS (
            SELECT 1
            FROM knowledge_document_versions version_row
            JOIN knowledge_sources source_row ON source_row.id = version_row.source_id
            JOIN knowledge_providers provider_row ON provider_row.id = source_row.provider_id
            WHERE version_row.account_id = p_account_id
              AND version_row.file_id = p_file_id
              AND provider_row.provider_key = 'google-drive'
          ) INTO protected;
        END IF;
$old$,
        $new$$new$],
        [$old$        RETURN file_exists AND NOT protected;$old$,
        $new$        RETURN file_exists;$new$]]),
      -- A deletion after the retention period kept a file that somebody else's imported
      -- version used. No version names a file any more.
      ('opengeni_private.organization_retention_file_candidates(uuid, uuid)', ARRAY[
        [$old$      AND NOT EXISTS (SELECT 1 FROM knowledge_document_versions reference
        WHERE reference.file_id = file.id AND NOT (reference.scope_kind = 'personal'
          AND reference.scope_subject_id = member_subject))
$old$,
        $new$$new$]]),
      -- No entry comes from an imported document version.
      ('knowledge_index_retention_active(uuid, uuid, uuid, uuid)', ARRAY[
        [$old$    IF dep.legacy_document_version_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM knowledge_document_versions v
      JOIN knowledge_source_objects o ON o.account_id=v.account_id AND o.id=v.object_id AND o.lifecycle_state='active'
      JOIN knowledge_sources s ON s.account_id=v.account_id AND s.id=v.source_id AND s.lifecycle_state='active'
      JOIN knowledge_providers p ON p.account_id=s.account_id AND p.id=s.provider_id AND p.lifecycle_state='active'
      JOIN knowledge_source_acl_versions a ON a.account_id=s.account_id AND a.source_id=s.id AND a.generation=s.current_acl_generation
      WHERE v.account_id=p_account AND v.id=dep.legacy_document_version_id
    ) THEN allowed:=false; EXIT; END IF;
$old$,
        $new$$new$]]),
      -- The same rule for reading.
      ('knowledge_revisions_visible(uuid, uuid[], uuid[], boolean)', ARRAY[
        [$old$        AND (e.legacy_document_version_id IS NULL OR knowledge_legacy_version_visible(p_account,e.legacy_document_version_id))
$old$,
        $new$$new$]]),
      -- A document finds its entry by its own id.
      ('knowledge_document_prepare(uuid, uuid, uuid, jsonb)', ARRAY[
        [$old$WHERE e.account_id=p_account AND (e.legacy_document_id=p_document
    OR e.legacy_document_version_id IN (SELECT v.id FROM knowledge_document_versions v WHERE v.account_id=p_account AND v.document_id=p_document))
    ORDER BY (e.legacy_document_id=p_document) DESC NULLS LAST,e.created_at DESC LIMIT 1 FOR UPDATE;$old$,
        $new$WHERE e.account_id=p_account AND e.legacy_document_id=p_document
    ORDER BY e.created_at DESC LIMIT 1 FOR UPDATE;$new$]]),
      -- source_list and source_read served runs of the removed source sync. Nothing calls them.
      ('knowledge_entry_read(uuid, uuid, jsonb, jsonb)', ARRAY[
        [$old$  IF operation IN ('source_list','source_read') THEN
    IF actor->>'kind'<>'agent' OR actor#>>'{policy,scheduledTaskRunId}' IS NULL THEN
      RAISE EXCEPTION 'Source content requires its accepted agent run' USING ERRCODE='42501'; END IF;
    SELECT coalesce(jsonb_agg(value ORDER BY id),'[]'::jsonb) INTO result FROM (
      SELECT e.id,jsonb_build_object('entryId',e.id,'revisionId',r.id,'title',r.body->'title',
        'codecVersion',r.body_codec_version,'pending',r.id IS DISTINCT FROM e.published_revision_id)
        || CASE WHEN operation='source_read' THEN jsonb_build_object('content',r.body->'content') ELSE '{}'::jsonb END AS value
      FROM scheduled_task_runs run
      JOIN knowledge_document_versions v ON v.account_id=run.account_id
        AND v.source_id=(run.accepted_execution_snapshot#>>'{task,agentConfig,knowledgeSource,sourceId}')::uuid
      JOIN knowledge_entries e ON e.account_id=v.account_id AND e.legacy_document_version_id=v.id
      JOIN knowledge_entry_revisions r ON r.account_id=e.account_id AND r.entry_id=e.id
        AND r.id=coalesce(CASE WHEN EXISTS(SELECT 1 FROM knowledge_review_batches b
          JOIN knowledge_entry_revisions candidate ON candidate.account_id=b.account_id AND candidate.review_batch_id=b.id
          JOIN knowledge_entry_decisions d ON d.account_id=e.account_id AND d.entry_id=e.id
            AND d.revision_id=candidate.id AND d.version=e.version AND d.outcome='pending'
          WHERE b.account_id=e.account_id AND b.scheduled_task_run_id=run.id AND candidate.id=e.latest_revision_id)
          THEN e.latest_revision_id END,e.published_revision_id)
      WHERE run.account_id=p_account AND run.workspace_id=p_workspace
        AND run.id=(knowledge_entry_read.actor#>>'{policy,scheduledTaskRunId}')::uuid
        AND run.action_kind='agent_turn' AND NOT e.archived AND knowledge_scope_visible(e)
        AND (operation='source_read' OR (r.created_at>=run.created_at
          AND e.document_preparation->>'scheduledTaskRunId'=run.id::text))
        AND knowledge_revision_visible(p_account,e.id,r.id,true)
        AND (NOT(p_request ? 'afterId') OR e.id>(p_request->>'afterId')::uuid)
        AND (operation<>'source_read' OR e.id=(p_request->>'entryId')::uuid)
      ORDER BY e.id LIMIT CASE WHEN operation='source_read' THEN 1 ELSE take+1 END
    ) page;
    RETURN result;
  END IF;

$old$,
        $new$$new$]]),
      -- Drafts from a Knowledge proposal are no longer made, so only an onboarding draft is valid.
      ('workspace_instruction_policy_validate_onboarding_proposal()', ARRAY[
        [$old$        ) OR (
          revision.provenance_source = 'knowledge_proposal'
          AND revision.provenance_source_id = NEW.source_id
          AND NEW.source_version = NEW.draft_content_hash
          AND EXISTS (
            SELECT 1 FROM knowledge_change_proposals proposal
            WHERE proposal.id::text = NEW.source_id
              AND proposal.account_id = NEW.account_id
              AND proposal.scope_kind = 'workspace'
              AND proposal.scope_workspace_id = NEW.workspace_id
              AND proposal.scope_subject_id IS NULL
              AND proposal.target_kind = 'instruction_policy'
              AND proposal.target_scope = NEW.scope
              AND proposal.target_key IS NOT DISTINCT FROM CASE
                WHEN NEW.scope = 'role' THEN NEW.role_key
                ELSE NULL
              END
              AND proposal.content_hash = NEW.source_version
              AND proposal.actor_kind = 'service'
              AND proposal.actor_subject_id = NEW.created_by_subject_id
              AND proposal.initiating_human_subject_id = COALESCE(
                NULLIF(current_setting('opengeni.initiating_human_subject_id', true), ''),
                current_setting('opengeni.subject_id', true)
              )
              AND proposal.claim_id IS NOT NULL
              AND proposal.evidence_id IS NOT NULL
              AND proposal.status = 'proposed'
          )
$old$,
        $new$$new$]]),
      -- Undo keeps every check on the instruction or preference it restores. The receipt
      -- itself records the revocation, with the values a review row used to have.
      ('undo_governed_learning_activation(uuid, uuid, uuid, uuid)', ARRAY[
        [$old$  latest_review knowledge_claim_reviews%ROWTYPE;
  revocation_row knowledge_claim_reviews%ROWTYPE;
$old$,
        $new$$new$],
        [$old$  SELECT * INTO latest_review FROM knowledge_claim_reviews review
  WHERE review.account_id = p_account_id AND review.claim_id = activation_row.claim_id
  ORDER BY review.review_revision DESC LIMIT 1 FOR UPDATE;
  IF latest_review.id IS DISTINCT FROM activation_row.knowledge_approval_review_id
    OR latest_review.review_revision IS DISTINCT FROM activation_row.knowledge_approval_review_revision
    OR latest_review.state <> 'approved'
  THEN
    RAISE EXCEPTION 'automatic Knowledge activation was superseded' USING ERRCODE = '40001';
  END IF;
$old$,
        $new$$new$],
        [$old$  SELECT * INTO revocation_row FROM governed_learning_apply_knowledge_review(
    p_account_id, p_workspace_id, review_operation_id, activation_row.claim_id,
    latest_review.id, latest_review.review_revision, 'revoked', service_actor,
    caller_subject_id
  );
$old$,
        $new$$new$],
        [$old$    activation_row.knowledge_approval_review_id, revocation_row.id,
    revocation_row.review_revision, revocation_row.input_hash,$old$,
        $new$    activation_row.knowledge_approval_review_id, review_operation_id,
    activation_row.knowledge_approval_review_revision + 1, input_hash_value,$new$]])
    ) AS change_list(routine, edits)
  LOOP
    definition := pg_catalog.pg_get_functiondef(change.routine::pg_catalog.regprocedure);
    FOREACH edit SLICE 1 IN ARRAY change.edits LOOP
      IF pg_catalog.cardinality(pg_catalog.string_to_array(definition, edit[1])) IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION '% does not have the text that 2152 replaces', change.routine;
      END IF;
      definition := pg_catalog.replace(definition, edit[1], edit[2]);
    END LOOP;
    EXECUTE definition;
  END LOOP;
END;
$stop_reading$;
