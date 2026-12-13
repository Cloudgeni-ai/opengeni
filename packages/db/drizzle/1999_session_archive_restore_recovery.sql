-- deployment-mode: rolling
-- An earlier database snapshot still names both objects after an ordinary
-- restore. Only that transition earns a recovery window. Existing queue rows
-- have no reliable reason: like abandoned writes and scrub replacements they
-- stay due immediately. Keep the claim protocol usable by older workers.

-- Take the sessions writer lock before locking the queue, like a restore.
-- A deleted chat can have earlier copies even without a current manifest.
CREATE OR REPLACE TRIGGER sessions_archive_object_deletion AFTER DELETE ON sessions
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.enqueue_session_archive_object_deletion();

-- A scrub touches the manifest column under the ordinary session writer lock
-- even when it only finds text in history. The row, not a caller-supplied key,
-- scopes cleanup. A manifest replacement also uses this marker (1091).
CREATE TRIGGER sessions_archive_recovery_scrub AFTER UPDATE OF content_archive ON sessions
  FOR EACH ROW WHEN (current_setting('opengeni.session_secret_redaction', true) = 'v1'
    AND OLD.content_archive_state IS NOT DISTINCT FROM NEW.content_archive_state)
  EXECUTE FUNCTION opengeni_private.enqueue_session_archive_object_deletion();

ALTER TABLE opengeni_private.session_archive_object_deletions
  ADD COLUMN delete_after timestamptz NOT NULL DEFAULT statement_timestamp();

-- Preserve the owner-table check installed by 1968 around the updated body.
CREATE OR REPLACE FUNCTION opengeni_private.enqueue_session_archive_object_deletion()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE
  queued_at timestamptz := clock_timestamp();
  due_at timestamptz := queued_at;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.content_archive_state = 'archived'
    AND NEW.content_archive_state IS NULL THEN
    -- Exactly 35 elapsed days, independent of the connection's time zone.
    due_at := queued_at + interval '840 hours';
  ELSE
    -- Erasure or scrub takes precedence over every prior restore. Never
    -- reset a worker's outstanding claim, retry count or enqueue timestamp.
    UPDATE opengeni_private.session_archive_object_deletions
    SET delete_after = queued_at
    WHERE workspace_id = OLD.workspace_id AND session_id = OLD.id
      AND account_id = OLD.account_id AND delete_after > queued_at;
    -- The scrub writer itself queues just the keys it replaced. Never
    -- enqueue unchanged objects still named by the current manifest.
    IF TG_OP = 'UPDATE' THEN RETURN OLD; END IF;
  END IF;

  INSERT INTO opengeni_private.session_archive_object_deletions
    (object_key, account_id, workspace_id, session_id, enqueued_at, delete_after)
  SELECT k, OLD.account_id, OLD.workspace_id, OLD.id, queued_at, due_at
  FROM jsonb_array_elements_text(OLD.content_archive->'objectKeys') AS keys(k)
  ON CONFLICT (object_key) DO NOTHING;
  RETURN OLD;
END;
END
$$;

CREATE OR REPLACE FUNCTION opengeni_private.claim_session_archive_object_deletions(
  p_claim_timeout_seconds integer, p_limit integer)
RETURNS TABLE(object_key text, workspace_id uuid, session_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH candidates AS (
    SELECT D.object_key FROM opengeni_private.session_archive_object_deletions D
    WHERE D.delete_after <= statement_timestamp()
      AND (D.claimed_at IS NULL OR D.claimed_at < statement_timestamp()
        - make_interval(secs => greatest(p_claim_timeout_seconds, 60)))
    ORDER BY D.delete_after, D.enqueued_at, D.object_key
    LIMIT least(greatest(p_limit, 0), 1000)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE opengeni_private.session_archive_object_deletions D
  SET claimed_at = clock_timestamp(), attempts = D.attempts + 1
  FROM candidates C WHERE D.object_key = C.object_key
  RETURNING D.object_key, D.workspace_id, D.session_id;
$$;

-- An early acknowledgement must not orphan a recovery copy by dropping
-- the only record of its key before it could be claimed.
CREATE OR REPLACE FUNCTION opengeni_private.complete_session_archive_object_deletion(p_object_key text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH deleted AS (
    DELETE FROM opengeni_private.session_archive_object_deletions
    WHERE object_key = p_object_key AND delete_after <= statement_timestamp() RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM deleted);
$$;
