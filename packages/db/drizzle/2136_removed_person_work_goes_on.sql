-- deployment-mode: rolling
-- A child's result and goal work go on after the person they were for was
-- suspended or removed from the organization, without that person's documents.
-- After a removal from only this workspace the claim refused them instead, so a
-- child's result stayed pending for good. They now go on the same way.
--
-- A person's own message is refused as before, and their scheduled run is
-- rejected before this function is reached.
--
-- Replaces one function with the same signature and result: no table is locked,
-- rewritten or scanned. The previous release calls it unchanged, and a turn it
-- could not claim before starts there too, without that person's documents.
--
-- Release order: a worker from before "whose private things a turn may read"
-- (packages/db/src/private-subject.ts) can still read that person's private
-- Skills and files in such a turn. Nothing here enforces it, so that release
-- must run on every worker before this migration is applied.
CREATE OR REPLACE FUNCTION prepare_session_attempt_personal_document_reads(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_attempt_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
    DECLARE
      session_row sessions%ROWTYPE;
      turn_row session_turns%ROWTYPE;
      attempt_row session_turn_attempts%ROWTYPE;
      member_row organization_memberships%ROWTYPE;
      document_row record;
      grant_row organization_user_resource_grants%ROWTYPE;
      existing_count integer;
      admitted_count integer := 0;
      initiating_subject text;
      affected integer;
    BEGIN
      INSERT INTO opengeni_private.personal_document_authority_capabilities (
        backend_pid, transaction_id, capability_kind
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'admit')
      ON CONFLICT DO NOTHING;

      SELECT attempt.* INTO STRICT attempt_row
      FROM session_turn_attempts attempt
      WHERE attempt.id = p_attempt_id
        AND attempt.account_id = p_account_id
        AND attempt.workspace_id = p_workspace_id
        AND attempt.session_id = p_session_id
      FOR UPDATE;
      SELECT session_value.* INTO STRICT session_row
      FROM sessions session_value
      WHERE session_value.id = attempt_row.session_id
        AND session_value.account_id = attempt_row.account_id
        AND session_value.workspace_id = attempt_row.workspace_id
      FOR SHARE;
      SELECT turn_value.* INTO STRICT turn_row
      FROM session_turns turn_value
      WHERE turn_value.id = attempt_row.turn_id
        AND turn_value.account_id = attempt_row.account_id
        AND turn_value.workspace_id = attempt_row.workspace_id
        AND turn_value.session_id = attempt_row.session_id
      FOR SHARE;

      IF attempt_row.execution_generation <= 0
        OR attempt_row.state NOT IN ('claimed', 'running')
        OR attempt_row.closed_at IS NOT NULL
        OR attempt_row.quiesced_at IS NOT NULL
        OR session_row.active_turn_id IS DISTINCT FROM attempt_row.turn_id
        OR turn_row.active_attempt_id IS DISTINCT FROM attempt_row.id
        OR turn_row.execution_generation IS DISTINCT FROM attempt_row.execution_generation
        OR turn_row.status <> 'running'
        OR NOT (attempt_row.authority_epoch BETWEEN session_row.execution_authority_epoch AND session_row.authority_epoch)
        OR EXISTS (
          SELECT 1 FROM session_attempt_interruptions interruption
          WHERE interruption.account_id = p_account_id
            AND interruption.workspace_id = p_workspace_id
            AND interruption.session_id = p_session_id
            AND interruption.attempt_id = p_attempt_id
            AND interruption.state IN ('pending', 'delivered', 'acknowledged')
        )
      THEN
        RAISE EXCEPTION 'personal document admission requires the exact current uninterrupted attempt'
          USING ERRCODE = '42501';
      END IF;

      initiating_subject := coalesce(
        nullif(btrim(turn_row.initiating_human_subject_id), ''),
        CASE WHEN turn_row.initiator_kind = 'subject'
          THEN nullif(btrim(turn_row.initiator_subject_id), '') END
      );
      IF initiating_subject IS NULL THEN
        DELETE FROM opengeni_private.personal_document_authority_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'admit';
        RETURN 0;
      END IF;

      SELECT membership.* INTO member_row
      FROM organization_memberships membership
      WHERE membership.account_id = p_account_id
        AND membership.subject_id = initiating_subject
        AND membership.status = 'active'
        AND membership.revoked_at IS NULL;

      IF NOT FOUND AND EXISTS (
        SELECT 1
        FROM organization_memberships membership
        WHERE membership.account_id = p_account_id
          AND membership.subject_id = initiating_subject
          AND membership.status = 'active'
          AND membership.revoked_at IS NULL
      ) THEN
        RAISE EXCEPTION 'personal document admission membership read was RLS-blinded'
          USING ERRCODE = '55000';
      END IF;
      IF NOT FOUND THEN
        DELETE FROM opengeni_private.personal_document_authority_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'admit';
        RETURN 0;
      END IF;
      IF member_row.personal_workspace_id IS DISTINCT FROM p_workspace_id THEN
        PERFORM 1 FROM workspace_memberships workspace_membership
        WHERE workspace_membership.account_id = p_account_id
          AND workspace_membership.workspace_id = p_workspace_id
          AND workspace_membership.subject_id = initiating_subject
        FOR KEY SHARE;
        IF NOT FOUND THEN
          -- Work that was left goes on without their documents. What a person
          -- or their schedule asks for waits until they have access again.
          IF turn_row.source IN ('goal', 'system', 'compaction') THEN
            DELETE FROM opengeni_private.personal_document_authority_capabilities
            WHERE backend_pid = pg_catalog.pg_backend_pid()
              AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
              AND capability_kind = 'admit';
            RETURN 0;
          END IF;
          RAISE EXCEPTION 'initiating human lacks target-workspace membership'
            USING ERRCODE = '42501';
        END IF;
      END IF;

      SELECT admission.document_count INTO existing_count
      FROM session_attempt_personal_document_admissions admission
      WHERE admission.attempt_id = p_attempt_id;
      IF FOUND THEN
        DELETE FROM opengeni_private.personal_document_authority_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'admit';
        RETURN existing_count;
      END IF;

      INSERT INTO session_attempt_personal_document_admissions (
        attempt_id, account_id, workspace_id, session_id, turn_id,
        execution_generation, initiating_human_subject_id,
        owner_organization_membership_id, membership_authorization_revision,
        session_visibility, session_authority_epoch, document_count
      ) VALUES (
        p_attempt_id, p_account_id, p_workspace_id, p_session_id, attempt_row.turn_id,
        attempt_row.execution_generation, initiating_subject, member_row.id,
        member_row.authorization_revision, session_row.visibility,
        session_row.authority_epoch, 0
      ) ON CONFLICT (attempt_id) DO NOTHING;
      IF NOT FOUND THEN
        SELECT admission.document_count INTO STRICT existing_count
        FROM session_attempt_personal_document_admissions admission
        WHERE admission.attempt_id = p_attempt_id;
        DELETE FROM opengeni_private.personal_document_authority_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'admit';
        RETURN existing_count;
      END IF;

      FOR document_row IN
        SELECT document_value.id, document_value.authority_id,
          authority.generation AS authority_generation
        FROM documents document_value
        JOIN organization_user_resource_authorities authority
          ON authority.id = document_value.authority_id
         AND authority.account_id = document_value.account_id
         AND authority.organization_membership_id
           = document_value.owner_organization_membership_id
         AND authority.resource_kind = 'document'
         AND authority.resource_id = document_value.id
         AND authority.status = 'active'
         AND authority.revoked_at IS NULL
        WHERE document_value.account_id = p_account_id
          AND document_value.authority_kind = 'personal'
          AND document_value.authority_workspace_id IS NULL
          AND document_value.authority_subject_id = initiating_subject
          AND document_value.owner_organization_membership_id = member_row.id
          AND document_value.status = 'ready'
          AND document_value.agent_access = true
        ORDER BY document_value.id
      LOOP
        SELECT grant_value.* INTO grant_row
        FROM organization_user_resource_grants grant_value
        WHERE grant_value.account_id = p_account_id
          AND grant_value.authority_id = document_row.authority_id
          AND grant_value.owner_organization_membership_id = member_row.id
          AND grant_value.workspace_id = p_workspace_id
          AND grant_value.action = 'document.read'
          AND (grant_value.context = session_row.visibility OR (
      grant_value.context = 'user_private' AND session_row.visibility = 'workspace_shared'
      AND grant_value.mode IN ('once','session') AND grant_value.session_id = session_row.id
      AND (grant_value.authority_epoch BETWEEN session_row.execution_authority_epoch AND session_row.authority_epoch)))
          AND grant_value.status = 'active'
          AND (grant_value.expires_at IS NULL OR grant_value.expires_at > clock_timestamp())
          AND (
            (
              grant_value.mode IN ('once', 'session')
              AND grant_value.session_id = p_session_id
              AND (grant_value.authority_epoch BETWEEN session_row.execution_authority_epoch AND session_row.authority_epoch)
            ) OR (
              grant_value.mode = 'always'
              AND grant_value.session_id IS NULL
              AND grant_value.authority_epoch IS NULL
            )
          )
        ORDER BY CASE grant_value.mode WHEN 'once' THEN 1 WHEN 'session' THEN 2 ELSE 3 END,
          grant_value.generation DESC, grant_value.id
        LIMIT 1
        FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;

        INSERT INTO session_attempt_personal_document_snapshots (
          attempt_id, document_id, account_id, workspace_id, session_id, turn_id,
          execution_generation, owner_organization_membership_id,
          membership_authorization_revision, authority_id, authority_generation,
          target_workspace_id, session_visibility, session_authority_epoch,
          grant_id, grant_generation, grant_mode, grant_context,
          grant_session_id, grant_authority_epoch
        ) VALUES (
          p_attempt_id, document_row.id, p_account_id, p_workspace_id, p_session_id,
          attempt_row.turn_id, attempt_row.execution_generation, member_row.id,
          member_row.authorization_revision, document_row.authority_id,
          document_row.authority_generation, p_workspace_id, session_row.visibility,
          session_row.authority_epoch, grant_row.id, grant_row.generation,
          grant_row.mode, grant_row.context, grant_row.session_id,
          grant_row.authority_epoch
        );

        IF grant_row.mode = 'once' THEN
          UPDATE organization_user_resource_grants
          SET status = 'consumed', updated_at = clock_timestamp()
          WHERE id = grant_row.id AND account_id = p_account_id
            AND generation = grant_row.generation AND status = 'active';
          GET DIAGNOSTICS affected = ROW_COUNT;
          IF affected <> 1 THEN
            RAISE EXCEPTION 'once document grant lost its first-use race'
              USING ERRCODE = '40001';
          END IF;
          INSERT INTO personal_document_once_consumption_receipts (
            grant_id, account_id, attempt_id, document_id, authority_id,
            authority_generation, grant_generation
          ) VALUES (
            grant_row.id, p_account_id, p_attempt_id, document_row.id,
            document_row.authority_id, document_row.authority_generation,
            grant_row.generation
          );
        END IF;
        admitted_count := admitted_count + 1;
      END LOOP;

      UPDATE session_attempt_personal_document_admissions
      SET document_count = admitted_count
      WHERE attempt_id = p_attempt_id;

      DELETE FROM opengeni_private.personal_document_authority_capabilities
      WHERE backend_pid = pg_catalog.pg_backend_pid()
        AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability_kind = 'admit';
      RETURN admitted_count;
    EXCEPTION WHEN OTHERS THEN
      DELETE FROM opengeni_private.personal_document_authority_capabilities
      WHERE backend_pid = pg_catalog.pg_backend_pid()
        AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability_kind = 'admit';
      RAISE;
    END
    $function$;
-- It runs as the database owner, so it reads the tables of the schema this
-- installation uses, and the caller's temporary schema comes last.
DO $path$
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION %1$I.prepare_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid) SET search_path = %1$I, pg_catalog, pg_temp',
    current_schema()
  );
END $path$;
