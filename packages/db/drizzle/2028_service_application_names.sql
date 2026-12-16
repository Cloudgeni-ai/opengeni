-- deployment-mode: rolling
-- Database connections are named after the service that opened them (api,
-- worker-turn, worker-control, ...) instead of one fixed protocol marker, so
-- pg_stat_activity, server logs and pooler statistics tell them apart, and a
-- deployment's PGAPPNAME is honoured (packages/db/src/application-name.ts).
--
-- The fixed name was also the connection-level writer receipt: the one
-- startup parameter transaction poolers track per client, which tells the
-- database a connection speaks the current content protocols outside the
-- transaction-local receipts scoped transactions set. Three routines read it:
--
--   fence_legacy_lossless_content_update  clears a codec version that a
--                                         writer without a receipt left
--                                         unchanged beside new content
--   session_variable_set_attachments_     the sessions protocol policy;
--     protocol_v1_active                  raises without a receipt
--   stamp_credit_spend_source             reads the debit's session only
--                                         under a receipt (or without RLS)
--
-- The receipt now travels as a suffix of the name: ' [opengeni-writer-v2]'.
-- Each routine also accepts a name ending in it, right after its
-- transaction-local receipt check. Everything else stays as it was: the exact
-- names earlier releases set are still accepted (so the release still serving
-- keeps working through the rollout), and a connection with neither receipt
-- is treated exactly as before. A later release may stop accepting the exact
-- legacy name once no binary that sets it can run.
--
-- Rolling: CREATE OR REPLACE of three invoker routines from their own
-- installed definitions (owner, grants, SET clauses, comments and the rest of
-- each body unchanged); it only widens what they accept. A routine in the
-- shared opengeni_private schema already carrying the new check (a second
-- data schema on the same cluster) is left alone. Any other shape fails the
-- migration instead of guessing.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

DO $migration$
DECLARE
  receipt constant text :=
    $receipt$OR pg_catalog.current_setting('application_name', true) LIKE '% [opengeni-writer-v2]'$receipt$;
  target record;
  definition text;
  occurrences integer;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('opengeni_private.fence_legacy_lossless_content_update()',
        $anchor$current_setting('opengeni.lossless_content_writer', true) = '1'$anchor$),
      ('opengeni_private.session_variable_set_attachments_protocol_v1_active()',
        $anchor$current_setting('opengeni.session_variable_set_attachments_v1', true) = '1'$anchor$),
      (pg_catalog.format('%I.stamp_credit_spend_source()', pg_catalog.current_schema()),
        $anchor$pg_catalog.current_setting('opengeni.session_variable_set_attachments_v1', true) = '1'$anchor$)
    ) AS routines(signature, anchor)
  LOOP
    definition := pg_catalog.pg_get_functiondef(target.signature::regprocedure);
    CONTINUE WHEN pg_catalog.strpos(definition, receipt) > 0;
    occurrences := (pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, target.anchor, '')))
      / pg_catalog.length(target.anchor);
    IF occurrences <> 1 THEN
      RAISE EXCEPTION '% checks its transaction-local receipt % times, expected once',
        target.signature, occurrences
        USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, target.anchor,
      target.anchor || E'\n      ' || receipt);
  END LOOP;
END
$migration$;
