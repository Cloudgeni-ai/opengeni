-- deployment-mode: rolling
-- "This workspace" event feeds are woken when a fact is written instead of
-- reading every 15 seconds. Each insert statement into the two fact tables
-- sends one hint per workspace when it commits; the API's listener wakes that
-- workspace's feeds. A hint is never required: feeds still read on a slow
-- safety timer. Older binaries ignore the channel.
CREATE OR REPLACE FUNCTION opengeni_private.notify_workspace_facts_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  BEGIN
    PERFORM pg_notify('opengeni_workspace_facts', json_build_object(
      'schema', TG_TABLE_SCHEMA, 'workspaceId', workspace_id)::text)
    FROM (SELECT DISTINCT workspace_id FROM inserted) AS facts;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'workspace fact notification skipped: %', SQLSTATE;
  END;
  RETURN NULL;
END $$;

ALTER FUNCTION opengeni_private.notify_workspace_facts_v1() SET search_path = pg_catalog, pg_temp;
REVOKE ALL ON FUNCTION opengeni_private.notify_workspace_facts_v1() FROM PUBLIC;

CREATE TRIGGER workspace_activity_events_notify_v1
  AFTER INSERT ON workspace_activity_events
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_workspace_facts_v1();

CREATE TRIGGER recording_events_notify_v1
  AFTER INSERT ON recording_events
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_workspace_facts_v1();
