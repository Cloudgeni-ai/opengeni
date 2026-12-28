-- deployment-mode: rolling
-- Storing a document's text needs a lease that is still running. A long file can
-- now be read for longer than the 15 minutes it had, so the lease outlasts the
-- longest read. A newer read still takes the lease over at once, and the previous
-- release keeps working: it calls the same routine.
DO $longer_lease$
DECLARE
  routine constant regprocedure := 'knowledge_document_prepare(uuid, uuid, uuid, jsonb)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
  old_lease constant text := $old$clock_timestamp()+interval '15 minutes'$old$;
  new_lease constant text := $new$clock_timestamp()+interval '45 minutes'$new$;
BEGIN
  IF pg_catalog.cardinality(pg_catalog.string_to_array(definition, old_lease)) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION '% does not have the text that 2251 replaces', routine;
  END IF;
  EXECUTE pg_catalog.replace(definition, old_lease, new_lease);
END;
$longer_lease$;
