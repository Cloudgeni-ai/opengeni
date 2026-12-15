-- deployment-mode: rolling
-- A searched Knowledge entry can return more than one matching passage.
--
-- A search returned one excerpt per entry: the best-ranked index chunk. A long
-- source (a manual, a contract) often holds several passages that answer the
-- question, and the reader saw only the first, with no way to learn that the
-- others exist short of reading the whole text in pages.
--
-- A list request may now carry 'passages' (1 to 3; absent means 1). The read
-- then returns up to that many excerpts per entry, in the order the single
-- excerpt was already chosen by: keyword matches first unless the mode is
-- vector, then similarity, then position. Each excerpt must itself match the
-- keywords or reach the similarity floor (0.2), which for the first one is the
-- condition the single excerpt already had.
--
-- Nothing else changes: which entries match, their score and order, the cursor
-- and the access checks before ranking are the same statements as before. A
-- request without 'passages' returns exactly what it returned, so older
-- binaries are unaffected, and a newer binary on the old function gets one
-- excerpt.
--
-- The block patches the routine's source and checks that each anchor matches
-- exactly once before replacing it.
SET LOCAL lock_timeout = '5s';

DO $knowledge_search_passages$
DECLARE definition text; anchor text;
  marker constant text := 'Up to three matching passages per entry';
BEGIN
  definition := pg_get_functiondef(format(
    '%I.knowledge_entry_read(uuid,uuid,jsonb,jsonb)', current_schema())::regprocedure);
  IF strpos(definition, marker) <> 0 THEN
    RAISE EXCEPTION 'knowledge_entry_read already returns several passages';
  END IF;

  anchor := $a$      CASE WHEN semantic.keyword_match OR semantic.similarity>=0.2 THEN
        jsonb_build_array(jsonb_build_object('field',semantic.field,'start',semantic.start_offset,'end',semantic.end_offset,
          'text',semantic.text,'codecVersion',semantic.text_codec_version)) ELSE '[]'::jsonb END AS excerpts$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read excerpt anchor drifted';
  END IF;
  definition := replace(definition, anchor,
    $r$      coalesce(semantic.excerpts,'[]'::jsonb) AS excerpts$r$);

  anchor := $a$      SELECT v.field,v.start_offset,v.end_offset,v.text,v.text_codec_version,
        v.keyword_match,max(v.similarity) OVER () AS similarity FROM ($a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage select anchor drifted';
  END IF;
  definition := replace(definition, anchor,
    $r$      -- Up to three matching passages per entry, best first; one unless the
      -- request asks for more. The similarity is still the best of every chunk.
      SELECT max(v.best_similarity) AS similarity,
        jsonb_agg(jsonb_build_object('field',v.field,'start',v.start_offset,'end',v.end_offset,
          'text',v.text,'codecVersion',v.text_codec_version) ORDER BY v.passage_rank)
          FILTER (WHERE (v.keyword_match OR v.similarity>=0.2)
            AND v.passage_rank<=least(3,greatest(1,coalesce((p_request->>'passages')::integer,1)))) AS excerpts
      FROM (SELECT v.*,max(v.similarity) OVER () AS best_similarity,
        row_number() OVER (ORDER BY CASE WHEN p_request->>'mode'='vector' THEN false ELSE v.keyword_match END DESC,
          v.similarity DESC,v.chunk_index) AS passage_rank FROM ($r$);

  anchor := $a$      ) v ORDER BY CASE WHEN p_request->>'mode'='vector' THEN false ELSE v.keyword_match END DESC,v.similarity DESC,v.chunk_index LIMIT 1
    ) semantic ON true$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage order anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$      ) v) v
    ) semantic ON true$r$);

  EXECUTE definition;
END
$knowledge_search_passages$;
