-- deployment-mode: rolling
-- Discovery for the session content collector also lists a session whose last
-- complete pass (2117) is a week old and from before its last capture. That
-- pass leaves nothing behind, so a session that stays quiet is not listed
-- again. The rest of the function stays as it is; it keeps its signature,
-- owner and grants, so the previous release uses it unchanged.

DO $session_content_garbage_candidates_weekly_pass$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(
    'opengeni_private.session_content_garbage_candidates_v1(integer)'::regprocedure);
  recent constant text := $condition$
          AND collection.collected_before < pg_catalog.now() - interval '20 minutes')$condition$;
  weekly constant text := $condition$
        OR (changed.last_capture > collection.complete_at
          AND collection.complete_at < pg_catalog.now() - interval '7 days')$condition$;
BEGIN
  IF strpos(definition, weekly) > 0 THEN
    RETURN;
  END IF;
  IF (length(definition) - length(replace(definition, recent, ''))) <> length(recent) THEN
    RAISE EXCEPTION 'session_content_garbage_candidates_v1 is not the expected definition';
  END IF;
  EXECUTE replace(definition, recent, recent || weekly);
END
$session_content_garbage_candidates_weekly_pass$;
