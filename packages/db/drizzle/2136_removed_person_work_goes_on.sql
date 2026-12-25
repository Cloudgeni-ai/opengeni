-- deployment-mode: rolling
-- A child's result and goal work go on after the person they were for was
-- suspended or removed from the organization, without that person's documents.
-- After a removal from only this workspace the claim refused them instead, so a
-- child's result stayed pending for good. They now go on the same way.
--
-- A person's own message is refused as before, and their scheduled run is
-- rejected before this function is reached.
--
-- Edits one function in place, with the same signature and result: no table is
-- locked, rewritten or scanned. The previous release calls it unchanged, and a
-- turn it could not claim before starts there too, without that person's
-- documents. An edit keeps what other migrations changed in the function, also
-- when a later number was applied first. Owner, grants and search_path stay.
--
-- Release order: a worker from before "whose private things a turn may read"
-- (packages/db/src/private-subject.ts) can still read that person's private
-- Skills and files in such a turn. Nothing here enforces it, so that release
-- must run on every worker before this migration is applied.
SET LOCAL lock_timeout = '5s';

DO $work_goes_on$
DECLARE
  routine regprocedure :=
    'prepare_session_attempt_personal_document_reads(uuid,uuid,uuid,uuid)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
  old_text constant text := $old$        IF NOT FOUND THEN
          RAISE EXCEPTION 'initiating human lacks target-workspace membership'
$old$;
  new_text constant text := $new$        IF NOT FOUND THEN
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
$new$;
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, old_text), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% does not refuse a missing workspace membership where 2136 expects it', routine;
  END IF;
  EXECUTE pg_catalog.replace(definition, old_text, new_text);
END;
$work_goes_on$;
