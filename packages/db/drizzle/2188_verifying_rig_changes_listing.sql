-- deployment-mode: rolling
-- Sandbox environment changes being verified, across workspaces.
--
-- A verification run whose worker died, or a start that was never delivered,
-- leaves its change `verifying` with nothing left to finish it. The control
-- worker lists these changes here, asks the workflow engine whether each run
-- is still open, and marks only those whose run ended as failed.
--
-- It reads the existing owner-side copy of the change status, which its own
-- partial index serves, and returns ids only.
--
-- Rolling: one new function; nothing the previous release reads or calls
-- changes. The new definer is withheld from the runtime for one release
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES), because the previous release refuses a
-- runtime grant on a definer it does not know. Until a later migration grants
-- it, the worker's sweep does nothing.
CREATE FUNCTION opengeni_private.list_verifying_rig_changes_v1(p_after uuid, p_limit integer)
  RETURNS TABLE (workspace_id uuid, change_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'pg_temp'
  AS $body$
  SELECT c.workspace_id, c.id
    FROM opengeni_private.maintenance_probe_rig_changes c
    WHERE c.status = 'verifying' AND (p_after IS NULL OR c.id > p_after)
    ORDER BY c.id
    LIMIT greatest(1, least(coalesce(p_limit, 200), 200))
$body$;
REVOKE ALL ON FUNCTION opengeni_private.list_verifying_rig_changes_v1(uuid, integer) FROM PUBLIC;
