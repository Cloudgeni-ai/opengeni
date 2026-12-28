-- deployment-mode: rolling
-- Linking a vault read its connection without locking it, so a link could
-- commit while the same connection was being disconnected and leave a vault on
-- a revoked connection. link_provider_vault now holds the connection row FOR
-- SHARE until it commits: a disconnect waits for the link and sees its vault,
-- and a link that waits for a disconnect finds the connection revoked. Links
-- on one connection still run side by side. The workspace row is taken first,
-- in the order a workspace deletion takes them.
--
-- The routine is recreated from its installed definition with exactly this
-- replacement, as 1936 did, so its owner, grants, settings, signature and the
-- install's schema names stay as they are, and the previous release keeps
-- working with it. Rerunning changes nothing.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $migration$
DECLARE
  routine regprocedure := pg_catalog.to_regprocedure(
    pg_catalog.quote_ident(pg_catalog.current_schema()) || '.link_provider_vault(jsonb,jsonb)'
  );
  definition text;
  select_before constant text := $s$    SELECT connection.id, connection.subject_id, connection.status, connection.metadata
    INTO connection_row$s$;
  workspace_lock constant text := $s$    PERFORM 1 FROM workspaces workspace
    WHERE workspace.id = (context ->> 'workspaceId')::uuid
    FOR KEY SHARE;
$s$;
  read_before constant text := $s$        END;
    IF connection_row.id IS NULL OR connection_row.status = 'revoked' THEN$s$;
  read_after constant text := $s$        END
    FOR SHARE;
    IF connection_row.id IS NULL OR connection_row.status = 'revoked' THEN$s$;
BEGIN
  IF routine IS NULL THEN
    RAISE EXCEPTION 'link_provider_vault(jsonb,jsonb) is missing';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  IF pg_catalog.strpos(definition, read_after) > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.strpos(definition, read_before) = 0
    OR pg_catalog.strpos(definition, select_before) = 0 THEN
    RAISE EXCEPTION 'link_provider_vault does not have the body this migration expects';
  END IF;
  EXECUTE pg_catalog.replace(
    pg_catalog.replace(definition, read_before, read_after),
    select_before, workspace_lock || select_before
  );
END
$migration$;
