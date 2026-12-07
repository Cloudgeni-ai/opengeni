-- deployment-mode: rolling
-- 1852 and 1870 put quote_ident(current_schema()) inside a search_path
-- string literal. PostgreSQL then treated those quotes as part of the
-- schema name; 1866 left the malformed paths intact. Repair the installed
-- definitions without restoring earlier bodies, changing privileges, or
-- moving any path element (especially pg_temp). Lowercase installs are
-- already correct and are left alone.
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  quoted_schema constant text := pg_catalog.quote_ident(data_schema);
  broken_entry constant text := pg_catalog.quote_ident(quoted_schema);
  broken_paths constant text[] := ARRAY[
    pg_catalog.format('search_path=%s, pg_catalog, pg_temp', broken_entry),
    pg_catalog.format('search_path=pg_catalog, %s, pg_temp', broken_entry),
    pg_catalog.format('search_path=pg_catalog, %s, opengeni_private, pg_temp', broken_entry)
  ];
  fixed_paths constant text[] := ARRAY[
    pg_catalog.format('%I, pg_catalog, pg_temp', data_schema),
    pg_catalog.format('pg_catalog, %I, pg_temp', data_schema),
    pg_catalog.format('pg_catalog, %I, opengeni_private, pg_temp', data_schema)
  ];
  scoped_routines constant text[] := ARRAY[
    'opengeni_private.resolve_slack_interaction_tenancy(uuid,text)',
    'opengeni_private.resolve_slack_interaction_tenancy(uuid,uuid,text)',
    'opengeni_private.list_idle_interaction_leases(integer,bigint)',
    'opengeni_private.resolve_device_enrollment_request(text)',
    'opengeni_private.resolve_pending_device_enrollment_by_user_code(text)',
    'opengeni_private.session_archive_candidates(bigint,integer,uuid)',
    'opengeni_private.session_archive_unfinished(bigint,integer)',
    'opengeni_private.list_meterable_warm_leases()',
    'opengeni_private.claim_expired_file_upload_cleanup(bigint,bigint,integer)',
    'opengeni_private.session_content_compaction_candidates(text,uuid,integer)',
    'opengeni_private.session_content_garbage_candidates_v1(integer)',
    'opengeni_private.claim_video_generation_operations(text,integer,integer)',
    'opengeni_private.claim_session_title_workflows(integer)',
    'opengeni_private.count_queued_turns()',
    'opengeni_private.summarize_session_recovery_backlog()',
    'opengeni_private.count_session_recovery_backlog()',
    'opengeni_private.credit_balance_by_account()',
    'opengeni_private.cold_sandboxes_of_archived_chats_v1(integer,uuid,uuid,integer)',
    'opengeni_private.list_agent_held_browser_sessions(integer,bigint)'
  ];
  signature text;
  routine oid;
  setting text;
  path_index integer;
  definition text;
  broken_comparison constant text := 'collection.data_schema = ' || pg_catalog.quote_literal(quoted_schema);
  fixed_comparison constant text := 'collection.data_schema = ' || pg_catalog.quote_literal(data_schema);
BEGIN
  IF broken_entry = quoted_schema THEN RETURN; END IF;

  FOREACH signature IN ARRAY scoped_routines LOOP
    routine := pg_catalog.to_regprocedure(signature);
    SELECT configured INTO setting
    FROM pg_catalog.pg_proc p, pg_catalog.unnest(p.proconfig) configured
    WHERE p.oid = routine AND p.prosecdef AND configured = ANY(broken_paths);
    path_index := pg_catalog.array_position(broken_paths, setting);
    IF path_index IS NULL THEN CONTINUE; END IF;

    EXECUTE pg_catalog.format('ALTER ROUTINE %s SET search_path TO %s', signature, fixed_paths[path_index]);

    -- The same 1852 template also used the identifier as a text value in
    -- this one routine. Collection receipts store the actual schema name.
    IF signature = 'opengeni_private.session_content_garbage_candidates_v1(integer)' THEN
      definition := pg_catalog.pg_get_functiondef(routine);
      IF pg_catalog.strpos(definition, broken_comparison) > 0 THEN
        EXECUTE pg_catalog.replace(definition, broken_comparison, fixed_comparison);
      END IF;
    END IF;
  END LOOP;
END
$migration$;
