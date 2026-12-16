-- deployment-mode: rolling
-- A searched Knowledge entry can return more than one matching passage.
--
-- A search returned one excerpt per entry: the best-ranked index chunk. A long
-- source (a manual, a contract) often holds several passages that answer the
-- question, and the reader saw only the first, with no way to learn that the
-- others exist short of reading the whole text in pages.
--
-- A list request may now carry 'passages' (1 to 3; absent means 1). With one,
-- the read returns what it always did: the best-ranked chunk, if it matches the
-- keywords or reaches the similarity floor (0.2). With more, it returns up to
-- that many content passages, chosen in the same rank order (keyword matches
-- first unless the mode is vector, then similarity, then position), each of
-- which must itself match the keywords or reach the floor.
--
-- Neighbouring index chunks share text (1,200 characters with 160 of overlap),
-- so a chunk that overlaps a passage already chosen is skipped rather than
-- counted: otherwise the two neighbours of the best chunk fill the list and a
-- distinct passage elsewhere in the source is never reported. The title chunk
-- is not a passage of the text; with several passages asked for it is returned
-- only when no content passage matches, which is the single-excerpt result.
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
      WITH ranked AS (
        SELECT v.field,v.start_offset,v.end_offset,v.text,v.text_codec_version,v.keyword_match,v.similarity,
          least(3,greatest(1,coalesce((p_request->>'passages')::integer,1))) AS wanted,
          row_number() OVER (ORDER BY CASE WHEN p_request->>'mode'='vector' THEN false ELSE v.keyword_match END DESC,
            v.similarity DESC,v.chunk_index) AS passage_rank FROM ($r$);

  anchor := $a$      ) v ORDER BY CASE WHEN p_request->>'mode'='vector' THEN false ELSE v.keyword_match END DESC,v.similarity DESC,v.chunk_index LIMIT 1
    ) semantic ON true$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage order anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$      ) v
      ), first_passage AS (
        -- One passage: the best chunk, as before. Several: the best content
        -- chunk, else the best chunk.
        SELECT r.* FROM ranked r WHERE (r.keyword_match OR r.similarity>=0.2)
          AND (r.passage_rank=1 OR (r.wanted>1 AND r.field='content'))
        ORDER BY (r.wanted>1 AND r.field='content') DESC,r.passage_rank LIMIT 1
      ), second_passage AS (
        -- The next content chunk in rank order that shares no text with the first.
        SELECT r.* FROM ranked r JOIN first_passage f ON f.field='content' AND r.passage_rank>f.passage_rank
        WHERE r.wanted>=2 AND r.field='content' AND (r.keyword_match OR r.similarity>=0.2)
          AND NOT (r.start_offset<f.end_offset AND f.start_offset<r.end_offset)
        ORDER BY r.passage_rank LIMIT 1
      ), third_passage AS (
        SELECT r.* FROM ranked r JOIN first_passage f ON true JOIN second_passage s ON r.passage_rank>s.passage_rank
        WHERE r.wanted>=3 AND r.field='content' AND (r.keyword_match OR r.similarity>=0.2)
          AND NOT (r.start_offset<f.end_offset AND f.start_offset<r.end_offset)
          AND NOT (r.start_offset<s.end_offset AND s.start_offset<r.end_offset)
        ORDER BY r.passage_rank LIMIT 1
      )
      SELECT (SELECT max(r.similarity) FROM ranked r) AS similarity,
        (SELECT jsonb_agg(jsonb_build_object('field',p.field,'start',p.start_offset,'end',p.end_offset,
          'text',p.text,'codecVersion',p.text_codec_version) ORDER BY p.passage_rank)
         FROM (SELECT * FROM first_passage UNION ALL SELECT * FROM second_passage
           UNION ALL SELECT * FROM third_passage) p) AS excerpts
    ) semantic ON true$r$);

  EXECUTE definition;
END
$knowledge_search_passages$;
