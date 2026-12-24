-- deployment-mode: rolling
-- Before an agent opens or edits a document, spreadsheet or presentation,
-- authorize_editable_artifact_actor looks up its running turn. It compared the
-- IDs as text (`attempt.id::text = $5`), which no index holds, so each check
-- read every turn attempt the workspace ever had.
--
-- It now looks the chat, the turn and the attempt up by ID. Only text spelled
-- as PostgreSQL writes an ID is converted, so exactly the same IDs match as
-- before, and other text still matches nothing instead of failing.
--
-- One function only: no table is locked, rewritten or scanned. Owner, grants
-- and pinned search_path stay as they are, and the previous release calls it
-- the same way.
SET LOCAL lock_timeout = '5s';

DO $by_id$
DECLARE
  routine constant regprocedure := pg_catalog.to_regprocedure(
    'opengeni_private.authorize_editable_artifact_actor(uuid,uuid,text,text,text,text,text,text,integer,text,text,name)'
  );
  definition text;
  old_text text;
  new_text text;
  lookup record;
BEGIN
  IF routine IS NULL THEN
    RAISE EXCEPTION 'authorize_editable_artifact_actor() is missing' USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  -- Already changed: running this file again changes nothing.
  IF pg_catalog.strpos(definition, 'AND attempt.id = CASE') > 0 THEN RETURN; END IF;
  -- The chat and the turn are looked up twice: for the running turn, and for
  -- the owner of an Only me artifact.
  FOR lookup IN
    SELECT * FROM (VALUES ('session', '$3', 2), ('turn', '$4', 2), ('attempt', '$5', 1))
      AS expected(alias, parameter, times)
  LOOP
    old_text := pg_catalog.format('AND %s.id::text = %s', lookup.alias, lookup.parameter);
    new_text := pg_catalog.format(
      'AND %s.id = CASE WHEN %s ~ ''^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'' THEN %s::uuid END',
      lookup.alias, lookup.parameter, lookup.parameter
    );
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, old_text, ''))
      <> lookup.times * pg_catalog.length(old_text)
    THEN
      RAISE EXCEPTION 'authorize_editable_artifact_actor() is not the expected definition'
        USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.replace(definition, old_text, new_text);
  END LOOP;
  EXECUTE definition;
END
$by_id$;
