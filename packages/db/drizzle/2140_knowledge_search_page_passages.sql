-- deployment-mode: rolling
-- Knowledge search reads passages only for the entries on the page.
--
-- Hybrid and vector search rank every entry the reader may see by its best
-- similarity, which needs one distance per chunk. The same lateral also parsed
-- every chunk's text into a tsvector and ranked the chunks, to choose the
-- excerpts of entries that the page then dropped: on 1,000 chunks that took
-- 183 ms against 29 ms for the distances.
--
-- Ranking now reads only the similarity, and the unchanged passage choice runs
-- once the page (at most limit + 1 entries) is known. Scores, order, paging
-- and excerpts are the same: a score never depended on the excerpts, and the
-- passages of an entry depend only on that entry and the request. Any-word
-- keyword search already read passages for its page alone (2079), through a
-- second copy of the page's order (keyword_page), which is no longer needed.
--
-- The block patches the routine's source. After each replacement it checks
-- that a piece of the new text occurs exactly once, so an anchor that drifted
-- (matching nowhere or more than once) stops the migration.
DO $knowledge_search_page_passages$
DECLARE definition text; passages text; opening integer; closing integer;
  marker constant text := 'Passages are read once the page is known';
  passages_open constant text := $a$    LEFT JOIN LATERAL (
      -- Up to three matching passages per entry, best first; one unless the
      -- request asks for more. The similarity is still the best of every chunk.
$a$;
  passages_close constant text := $a$           UNION ALL SELECT * FROM third_passage) p) AS excerpts
    ) semantic ON true
$a$;
BEGIN
  definition := pg_get_functiondef(format(
    '%I.knowledge_entry_read(uuid,uuid,jsonb,jsonb)', current_schema())::regprocedure);
  IF strpos(definition, marker) <> 0 THEN
    RAISE EXCEPTION 'knowledge_entry_read already reads passages for the page alone';
  END IF;

  -- Take the passage choice out of the ranking, as it stands.
  IF cardinality(string_to_array(definition, passages_open)) <> 2
      OR cardinality(string_to_array(definition, passages_close)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage anchor drifted';
  END IF;
  opening := strpos(definition, passages_open);
  closing := strpos(definition, passages_close) + length(passages_close);
  IF closing <= opening THEN
    RAISE EXCEPTION 'knowledge_entry_read passage anchors out of order';
  END IF;
  passages := substring(definition FROM opening FOR closing - opening);
  definition := left(definition, opening - 1)
    ||$r$    LEFT JOIN LATERAL (
      -- The best similarity of every chunk, which is all the score needs.
      SELECT max(CASE WHEN cache.dimensions=vector_dims(query_embedding)
          AND cache.model=p_request->>'embeddingModel' AND vector_norm(query_embedding)>0
          THEN greatest(0,least(1,1-(cache.embedding<=>query_embedding))) ELSE 0 END) AS similarity
      FROM knowledge_entry_vectors cache JOIN knowledge_index_jobs job ON job.account_id=cache.account_id
        AND job.revision_id=cache.revision_id AND job.completed_generation=cache.generation
      WHERE cache.account_id=p_account AND cache.entry_id=c.id AND cache.revision_id=c.revision_id
        AND query_embedding IS NOT NULL AND coalesce(p_request->>'query','')<>''
    ) semantic ON true
$r$||substring(definition FROM closing);

  definition := replace(definition, $a$ END AS score,
      coalesce(semantic.excerpts,'[]'::jsonb) AS excerpts
    FROM candidates c$a$, $r$ END AS score
    FROM candidates c$r$);
  IF strpos(definition, 'semantic.excerpts') <> 0 THEN
    RAISE EXCEPTION 'knowledge_entry_read score anchor drifted';
  END IF;

  -- The passage choice no longer reports the similarity or tests the page.
  passages := replace(passages, $a$      -- request asks for more. The similarity is still the best of every chunk.
$a$, $r$      -- request asks for more.
$r$);
  passages := replace(passages, $a$      SELECT (SELECT max(r.similarity) FROM ranked r) AS similarity,
        (SELECT jsonb_agg($a$, $r$      SELECT (SELECT jsonb_agg($r$);
  passages := replace(passages, $a$          AND coalesce(p_request->>'query','')<>''
          AND (NOT kw_any OR (c.id,c.revision_id) IN (SELECT p.id,p.revision_id FROM keyword_page p))
$a$, $r$          AND coalesce(p_request->>'query','')<>''
$r$);
  passages := replace(passages, $a$    ) semantic ON true
$a$, $r$    ) passage ON true
$r$);
  IF strpos(passages, 'max(r.similarity)') <> 0 OR strpos(passages, 'keyword_page') <> 0
      OR strpos(passages, 'semantic') <> 0 OR cardinality(string_to_array(passages, ') passage ON true')) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage choice drifted';
  END IF;

  -- The page itself is unchanged; its entries then get their passages.
  definition := replace(definition, $a$    ORDER BY s.score DESC,s.ordered_at DESC,s.id,s.number DESC LIMIT take+1
  ) SELECT coalesce($a$, $r$    ORDER BY s.score DESC,s.ordered_at DESC,s.id,s.number DESC LIMIT take+1
  ), page AS (
    -- Passages are read once the page is known.
    SELECT c.*,coalesce(passage.excerpts,'[]'::jsonb) AS excerpts
    FROM page_entries c
$r$||passages||$r$  ) SELECT coalesce($r$);
  definition := replace(definition, $a$  ), page AS (
    SELECT * FROM scored s WHERE $a$, $r$  ), page_entries AS MATERIALIZED (
    SELECT * FROM scored s WHERE $r$);
  IF cardinality(string_to_array(definition, marker)) <> 2
      OR cardinality(string_to_array(definition, '), page_entries AS MATERIALIZED (')) <> 2
      OR cardinality(string_to_array(definition, '), page AS (')) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read page anchor drifted';
  END IF;

  -- The second copy of the page's order has no reader left.
  opening := strpos(definition, '), keyword_page AS MATERIALIZED (');
  closing := strpos(definition, '), activity_start AS MATERIALIZED (');
  IF opening = 0 OR closing <= opening
      OR cardinality(string_to_array(definition, 'keyword_page')) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword page anchor drifted';
  END IF;
  definition := left(definition, opening - 1)||substring(definition FROM closing);

  EXECUTE definition;
END
$knowledge_search_page_passages$;
