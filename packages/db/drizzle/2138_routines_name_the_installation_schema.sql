-- deployment-mode: rolling
-- Two routines named the schema public instead of the schema that holds the
-- application's tables. On an installation with a schema of its own they failed:
--
--   * stamp_document_index_completion looked for its sequence in public, so no
--     document could finish indexing;
--   * organization_subscription_model_scope_visible read public.workspaces, so
--     reading an organization's own Claude subscription models failed.
--
-- Where the tables are in public, both definitions stay exactly as they were.
-- Owner and grants are kept.
SET LOCAL lock_timeout = '5s';

DO $installation_schema$
DECLARE
  data_schema text := pg_catalog.current_schema();
  routine regprocedure :=
    'opengeni_private.organization_subscription_model_scope_visible(uuid)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
  named text := 'FROM public.workspaces workspace';
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION opengeni_private.stamp_document_index_completion()
       SET search_path = pg_catalog, %I, pg_temp',
    data_schema
  );

  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, named), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% does not read the workspaces table where 2138 expects it', routine;
  END IF;
  EXECUTE pg_catalog.replace(
    definition,
    named,
    pg_catalog.format('FROM %I.workspaces workspace', data_schema)
  );
END;
$installation_schema$;
