-- deployment-mode: rolling
-- An earlier release can never read a file whose only read authority is a
-- chat.
--
-- files.read_through_session_id (2057) marks a recording excerpt's file. The
-- application refuses to read such a file by its id (file-read-authority.ts)
-- and 2071 adds the same predicate to the SQL routines that read files by id.
-- A release built before that rule knows neither: its API and workers list
-- and serve workspace files on workspace membership alone, so a member who
-- cannot read the chat could list the excerpt or fetch its audio or frames.
-- 2071's rolling note accepted that for the minutes of a rollout. It is not
-- limited to them: a rollback to the earlier release keeps it open until the
-- next release, and so does a self-hosted rolling upgrade. That note is
-- superseded here (2071 itself is immutable).
--
-- files_read_through_session is a restrictive SELECT policy, so the database
-- hides a marked row from every session that does not declare it applies the
-- rule. A session declares it with opengeni.file_read_through_session_v1 =
-- '1', set transaction-locally by the RLS scope statement of every release
-- from this one on (buildRlsScopeStatement in database.ts), next to the
-- tenant settings. An earlier binary never sets it, so its own queries and
-- the invoker routines it calls see no excerpt at all: not in lists, not by
-- id. Being transaction-local, the setting never outlives its transaction,
-- so a transaction-pooling proxy cannot hand it from a new pod's transaction
-- to an earlier pod's on the same server connection.
--
-- Two owner paths also pass, as they pass files_personal_owner: a
-- maintenance claim granted 'visibility:<schema>.files' (the retained-media
-- reaper's claim, which must expire and delete excerpts whichever release
-- runs it, and the expired-upload cleanup), and the account-deletion
-- inventory of a workspace's object keys. Both are owner-only (CURRENT_USER
-- must be the routines' owner) and hand object keys to deletion, never file
-- content to a person.
--
-- Coverage: the runtime logins (opengeni_app and the dedicated artifact
-- roles) are NOSUPERUSER NOBYPASSRLS, which runtime readiness refuses
-- otherwise in every release, and files is FORCE ROW LEVEL SECURITY, so the
-- policy also binds SECURITY DEFINER routines wherever the owner does not
-- bypass row security. Where it does, a definer sees every file whatever the
-- policy says; every definer the runtime may call that reads files either
-- applies read_through_session_id IS NULL itself (2071) or reaches a file
-- only through a link 2071 or the application already refuses for an excerpt
-- (a Knowledge source, a publication, a pin, an accepted attachment, a
-- document), so none of them serves one. Only a host's own role under the
-- scoped RLS strategy, which owns its isolation, can bypass the policy.
--
-- Rolling: the earlier release never writes the column, so every row it
-- knows has it null and passes; it reads, lists and changes exactly the rows
-- it did before. Its readiness accepts one more policy on a FORCE-RLS table.
-- During a rollout or after a rollback its pods answer 404 for an excerpt to
-- everyone, including the chat's own readers, and its workers replay one as
-- no longer kept; the current release serves it again. The excerpt writer
-- refuses to keep an excerpt while this policy is missing
-- (assertReadThroughFilesHiddenFromEarlierReleases), so no excerpt exists
-- before an earlier binary is barred from it. CREATE POLICY holds ACCESS
-- EXCLUSIVE on files for an instant; the runner bounds and retries the lock
-- wait. Rerunning finds the policy and changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'files'::regclass;
  relation_name text;
  owner_role name;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy existing
    WHERE existing.polrelid = target AND existing.polname = 'files_read_through_session'
  ) THEN
    RETURN;
  END IF;
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname) INTO STRICT relation_name
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  EXECUTE pg_catalog.format($policy$
    CREATE POLICY files_read_through_session ON %s AS RESTRICTIVE FOR SELECT USING (
      (CURRENT_USER = %L::name
        AND (SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))
      OR read_through_session_id IS NULL
      OR current_setting('opengeni.file_read_through_session_v1', true) = '1'
      OR (CURRENT_USER = %L::name
        AND workspace_id::text = current_setting('opengeni.account_deletion_file_inventory', true)))
  $policy$, target, owner_role, 'visibility:' || relation_name, owner_role);
  EXECUTE pg_catalog.format(
    'COMMENT ON POLICY files_read_through_session ON %s IS %L', target,
    'A file read only through its chat (read_through_session_id) is hidden from sessions that do not set opengeni.file_read_through_session_v1, so a release that predates that rule never lists or serves one.');
END
$migration$;
