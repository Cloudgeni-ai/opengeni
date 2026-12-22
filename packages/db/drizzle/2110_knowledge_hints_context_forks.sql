-- deployment-mode: rolling
-- Discovery hints describe a source turn's tools and Knowledge matches. Admit
-- their marked developer rows in the message boundary check, but omit them
-- from both fork copies, including integral rows retained by compaction.
-- The previous worker writes no hints. Signatures and grants stay unchanged.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $knowledge_forks$
DECLARE
  at_message constant regprocedure :=
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)'::regprocedure;
  fractional constant text := 'history.position <> trunc(history.position)';
  source_filter constant text := 'AND source_item.session_id = p_source_session_id';
  -- Only the canonical DB writer shape qualifies, never a user quoting the marker.
  hint constant text := $q$(
          history.item ->> 'type' = 'message'
          AND history.item ->> 'role' = 'developer'
          AND jsonb_typeof(history.item -> 'content') = 'string'
          AND starts_with(history.item ->> 'content', E'<opengeni_knowledge_hints>\n')
          AND right(history.item ->> 'content', length(E'\n</opengeni_knowledge_hints>')) = E'\n</opengeni_knowledge_hints>'
        ) IS NOT TRUE$q$;
  target regprocedure;
  definition text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)'::regprocedure,
    at_message
  ] LOOP
    definition := pg_get_functiondef(target);
    IF target = at_message THEN
      IF array_length(string_to_array(definition, fractional), 1) <> 2 THEN
        RAISE EXCEPTION 'Unexpected fractional history check in %', target;
      END IF;
      definition := replace(definition, fractional, fractional || ' AND ' || hint);
    END IF;
    IF array_length(string_to_array(definition, source_filter), 1) <> 2 THEN
      RAISE EXCEPTION 'Unexpected fork history selection in %', target;
    END IF;
    definition := replace(definition, source_filter,
      source_filter || E'\n      AND ' || replace(hint, 'history.item', 'source_item.item'));
    EXECUTE definition;
  END LOOP;
END
$knowledge_forks$;
