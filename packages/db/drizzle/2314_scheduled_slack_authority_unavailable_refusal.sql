-- deployment-mode: rolling
-- An automation whose Slack bot was revoked or needs to be reconnected is
-- refused at once with the reason scheduled_slack_authority_unavailable, instead
-- of being tried until dispatch gives up. The refusal guard now allows that
-- reason. The previous release never records it on a refusal.
--
-- The replacement must match the guard exactly once, so a guard that another
-- migration changed at the same place stops this one instead of losing that
-- change. Owner, grants and pinned search_path stay as they are.
SET LOCAL statement_timeout = '5min';

DO $scheduled_slack_authority_unavailable$
DECLARE
  routine regprocedure := pg_catalog.to_regprocedure(
    'opengeni_private.guard_scheduled_admission_refusal()'
  );
  old_text constant text := '''account_denied'', ''scheduled_target_chat_unavailable'')';
  new_text constant text :=
    '''account_denied'', ''scheduled_target_chat_unavailable'', ''scheduled_slack_authority_unavailable'')';
  definition text;
BEGIN
  IF routine IS NULL THEN
    RAISE EXCEPTION 'guard_scheduled_admission_refusal is missing' USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  -- Already changed: running this file again changes nothing.
  IF pg_catalog.strpos(definition, '''scheduled_slack_authority_unavailable''') > 0 THEN RETURN; END IF;
  IF pg_catalog.length(definition)
    - pg_catalog.length(pg_catalog.replace(definition, old_text, ''))
    <> pg_catalog.length(old_text)
  THEN
    RAISE EXCEPTION 'guard_scheduled_admission_refusal is not the expected definition'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.replace(definition, old_text, new_text);
END
$scheduled_slack_authority_unavailable$;
