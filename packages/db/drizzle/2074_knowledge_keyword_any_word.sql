-- deployment-mode: rolling
-- Keyword search finds its candidates through the GIN index and matches any
-- meaningful word of the query instead of every word.
--
-- Keyword mode kept an entry only when one of its keyword rows held every word
-- of the query (websearch_to_tsquery joins words with AND), and it tested that
-- with ts_rank_cd(...)>0 on every entry the reader can see, which no index
-- serves. A question ("how do I deduct business travel") rarely has all its
-- words in one passage: on BEIR FiQA keyword recall@10 was 1.7%. See
-- docs/design/knowledge-search-at-scale-2026-12.md.
--
-- Keyword mode with a query now:
-- - takes the words the query asks for (not the ones it excludes with -word),
--   leaving out one-character words when longer ones exist;
-- - counts, for each word, the entries the reader can see by scope that hold
--   it, stopping at 1,000. A word found in 1,000 or more is common: it does not
--   make an entry a candidate, but still counts in the score. (pg_stats cannot
--   serve here: it hides every row of a FORCE-RLS table from this function's
--   owner.) Only the 32 longest words are counted; the rest count as common;
-- - finds candidates with one GIN scan: rows holding any word that is not
--   common, or, when every word is common, rows holding all of them, and never
--   a row holding an excluded word;
-- - scores each authorized candidate by the share of the query's weight it
--   holds. A word weighs more the fewer of this search's authorized candidates
--   hold it (an inverse document frequency over what the reader can see);
--   repeated occurrences add a little (BM25 saturation over the index's own
--   title and text weights); a row that matches the query as written (every
--   word, or the quoted phrase) adds half the query's weight. Score is
--   lex/(1+lex), as before, and the order and cursor are unchanged;
-- - selects passages only for the entries that can make the page, and within
--   an entry puts the passage holding more, and rarer, words first.
--
-- Other modes run the same statements as before: hybrid and vector keep their
-- keyword rank, keyword match and passage order, and keyword mode without a
-- query lists as before. Access checks still run before any ranking, on every
-- row that can be returned. Old binaries call the same signature and get the
-- new keyword matching; a new binary on the old function gets the old one.
--
-- The block patches the routine's source. After each replacement it checks
-- that a piece of the new text occurs exactly once, so an anchor that drifted
-- (matching nowhere or more than once) stops the migration.
-- Keyword search now reads the GIN index on every query. With fast update,
-- new keyword rows wait in a pending list (up to gin_pending_list_limit, 4 MB
-- by default) that every index search scans in full until vacuum merges it:
-- at 100,000 chunks a 3 MB list made one keyword search take 790 ms instead of
-- 26 ms. Index writes now go straight into the index, which costs the indexer
-- a little per row; searches far outnumber them. The list already pending is
-- merged now. Only the index is locked, briefly, before anything else.
ALTER INDEX "knowledge_entry_search_vector_idx" SET (fastupdate = off);
SELECT gin_clean_pending_list('knowledge_entry_search_vector_idx'::regclass);


DO $knowledge_keyword_any_word$
DECLARE definition text;
  marker constant text := 'Keyword mode matches any meaningful word';
BEGIN
  definition := pg_get_functiondef(format(
    '%I.knowledge_entry_read(uuid,uuid,jsonb,jsonb)', current_schema())::regprocedure);
  IF strpos(definition, marker) <> 0 THEN
    RAISE EXCEPTION 'knowledge_entry_read already matches any keyword';
  END IF;

  definition := replace(definition, $a$  query_embedding vector:=CASE WHEN jsonb_typeof(p_request->'embedding')='array' THEN (p_request->'embedding')::text::vector END;
BEGIN$a$,
    $r$  query_embedding vector:=CASE WHEN jsonb_typeof(p_request->'embedding')='array' THEN (p_request->'embedding')::text::vector END;
  -- Keyword mode with a query only (NULL otherwise): the query as written, the
  -- words it asks for, one query per word, which words are common, and the
  -- retrieval query the GIN index serves.
  kw_full tsquery; kw_terms text[]; kw_excluded text[]; kw_term_queries tsquery[];
  kw_common boolean[]; kw_retrieve tsquery;
  kw_common_entries constant integer:=1000; kw_counted_terms constant integer:=32;
BEGIN$r$);
  IF cardinality(string_to_array(definition, $c$kw_counted_terms constant integer:=32;$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read declaration anchor drifted';
  END IF;

  definition := replace(definition, $a$  -- Match keyword candidates, then materialize access-filtered records before ranking or pagination.
  WITH candidate_rows AS MATERIALIZED ($a$,
    $r$  -- Keyword mode matches any meaningful word of the query (2074).
  IF coalesce(p_request->>'mode','hybrid')='keyword' AND coalesce(p_request->>'query','')<>'' THEN
    kw_full:=websearch_to_tsquery('simple',p_request->>'query');
    -- The lexemes of the query's text form ('it''s', 'a\\b'), unescaped. Those
    -- of querytree() are the ones it asks for; querytree() drops negations.
    kw_terms:=ARRAY(SELECT DISTINCT regexp_replace(replace(x[1],'''''',''''),'\\(.)','\1','g')
      FROM regexp_matches(querytree(kw_full),'''((?:[^''\\]|''''|\\.)*)''','g') x);
    kw_excluded:=ARRAY(SELECT DISTINCT regexp_replace(replace(x[1],'''''',''''),'\\(.)','\1','g') AS t
      FROM regexp_matches(kw_full::text,'''((?:[^''\\]|''''|\\.)*)''','g') x
      EXCEPT SELECT unnest(kw_terms));
    -- One-character words locate nothing when the query has a longer one.
    -- Longest first: the words counted below are the longest.
    kw_terms:=ARRAY(SELECT t FROM unnest(kw_terms) t
      WHERE length(t)>1 OR NOT EXISTS(SELECT 1 FROM unnest(kw_terms) l WHERE length(l)>1)
      ORDER BY length(t) DESC,t);
    -- One query per word, built from the lexeme itself so that it is never
    -- parsed into other words.
    kw_term_queries:=ARRAY(SELECT (''''||replace(replace(u.t,'\','\\'),'''','''''')||'''')::tsquery
      FROM unnest(kw_terms) WITH ORDINALITY u(t,i) ORDER BY u.i);
    -- Common: at least 1,000 entries the reader can see by scope hold the word.
    -- The count stops there, so a common word costs at most that many checks.
    kw_common:=ARRAY(SELECT u.i>kw_counted_terms OR (SELECT count(*) FROM (
        SELECT 1 FROM knowledge_entry_search s
        JOIN knowledge_entries e ON e.account_id=s.account_id AND e.id=s.entry_id
          AND s.revision_id IN (e.published_revision_id,e.latest_revision_id)
        WHERE u.i<=kw_counted_terms AND s.account_id=p_account AND s.search_vector@@u.q
          AND NOT e.archived AND knowledge_scope_visible(e)
        LIMIT kw_common_entries) seen)>=kw_common_entries
      FROM unnest(kw_term_queries) WITH ORDINALITY u(q,i) ORDER BY u.i);
    -- Any word that is not common; when every word is, all of them. Never a
    -- row that holds a word the query excludes.
    SELECT CASE WHEN bool_or(NOT u.common) THEN
        string_agg(''''||replace(replace(u.t,'\','\\'),'''','''''')||'''',' | ') FILTER (WHERE NOT u.common)
      ELSE string_agg(''''||replace(replace(u.t,'\','\\'),'''','''''')||'''',' & ') END::tsquery
      INTO kw_retrieve FROM unnest(kw_terms,kw_common) u(t,common);
    IF kw_retrieve IS NOT NULL AND cardinality(kw_excluded)>0 THEN
      kw_retrieve:=kw_retrieve && !!(SELECT string_agg(''''||replace(replace(t,'\','\\'),'''','''''')||'''',' | ')
        FROM unnest(kw_excluded) t)::tsquery;
    END IF;
  END IF;
  -- Match keyword candidates, then materialize access-filtered records before ranking or pagination.
  WITH keyword_hits AS MATERIALIZED (
    -- Keyword mode: the GIN index finds the matching keyword rows first. Every
    -- check below still runs on each of them.
    SELECT DISTINCT s.entry_id,s.revision_id FROM knowledge_entry_search s
    WHERE kw_retrieve IS NOT NULL AND s.account_id=p_account AND s.search_vector@@kw_retrieve
  ), candidate_rows AS MATERIALIZED ($r$);
  IF cardinality(string_to_array(definition, $c$  ), candidate_rows AS MATERIALIZED ($c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read candidate anchor drifted';
  END IF;

  definition := replace(definition, $a$      -- Keyword ranks are per revision, not normalized across the population.
      -- This is the same positive-rank condition as page, before any LIMIT.
      -- Vector/hybrid eligibility is deliberately left unchanged.
      AND (coalesce(p_request->>'mode','hybrid')<>'keyword'
        OR coalesce(p_request->>'query','')=''
        OR EXISTS(SELECT 1 FROM knowledge_entry_search search
          WHERE search.account_id=p_account AND search.entry_id=e.id AND search.revision_id=r.id
            AND ts_rank_cd(search.search_vector,websearch_to_tsquery('simple',p_request->>'query'))>0))$a$,
    $r$      -- Keyword mode: only revisions the GIN scan found, before any LIMIT. The
      -- entry test alone is cheap enough to run before the scope check.
      -- Vector/hybrid eligibility is deliberately left unchanged.
      AND (coalesce(p_request->>'mode','hybrid')<>'keyword'
        OR coalesce(p_request->>'query','')=''
        OR (e.id IN (SELECT h.entry_id FROM keyword_hits h)
          AND (e.id,r.id) IN (SELECT h.entry_id,h.revision_id FROM keyword_hits h)))$r$);
  IF cardinality(string_to_array(definition, $c$OR (e.id IN (SELECT h.entry_id FROM keyword_hits h)$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword predicate anchor drifted';
  END IF;

  definition := replace(definition, $a$  ), activity_start AS MATERIALIZED ($a$,
    $r$  ), keyword_ranks AS MATERIALIZED (
    -- Keyword mode: for each authorized candidate, each word's best
    -- cover-density rank over the entry's keyword rows (0 when absent), and
    -- whether a row matches the query as written. Each row is read once.
    SELECT c.id,c.revision_id,m.ranks,m.whole FROM candidates c
    CROSS JOIN LATERAL (
      SELECT array_agg(t.rank ORDER BY t.i) AS ranks,bool_or(t.whole) AS whole FROM (
        SELECT q.i,max(ts_rank_cd(d.sv,q.query)) AS rank,bool_or(d.whole) AS whole
        FROM (SELECT x.sv,x.sv@@kw_full AS whole FROM (
            SELECT s.search_vector||''::tsvector AS sv FROM knowledge_entry_search s
            WHERE s.account_id=p_account AND s.entry_id=c.id AND s.revision_id=c.revision_id OFFSET 0) x
          OFFSET 0) d
        CROSS JOIN unnest(kw_term_queries) WITH ORDINALITY q(query,i)
        GROUP BY q.i) t
    ) m
    WHERE kw_terms IS NOT NULL
  ), keyword_weights AS MATERIALIZED (
    -- A word's weight: an inverse document frequency over this search's
    -- authorized candidates, which hold every entry the reader can see with a
    -- word that is not common. A common word has the lowest weight.
    SELECT q.i,q.query,CASE WHEN kw_common[q.i::integer] THEN ln(2::double precision)
      ELSE greatest(ln(2::double precision),
        ln(1+(2*kw_common_entries-df.n+0.5)/(df.n+0.5))) END AS weight
    FROM unnest(kw_term_queries) WITH ORDINALITY q(query,i)
    CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE r.ranks[q.i::integer]>0) AS n FROM keyword_ranks r) df
    WHERE kw_terms IS NOT NULL
  ), keyword_scores AS MATERIALIZED (
    -- The share of the query's weight a candidate holds, each word saturated
    -- like BM25 (one occurrence in the text counts 1, a title more), plus half
    -- the query's weight when a row matches the query as written.
    SELECT r.id,r.revision_id,
      (sum(w.weight*2.2*coalesce(r.ranks[w.i::integer],0)/(coalesce(r.ranks[w.i::integer],0)+0.48))
        +CASE WHEN r.whole THEN 0.5*sum(w.weight) ELSE 0 END)/sum(w.weight) AS lex
    FROM keyword_ranks r CROSS JOIN keyword_weights w GROUP BY r.id,r.revision_id,r.whole
  ), keyword_page AS MATERIALIZED (
    -- Passages are selected only for candidates that can make this page: at
    -- or above the score of the entry after the page, ties included.
    WITH after AS (SELECT k.id,k.revision_id,k.lex/(1+k.lex) AS score FROM keyword_scores k
      WHERE NOT(p_request ? 'afterId') OR k.lex/(1+k.lex)<=(p_request->>'afterScore')::double precision)
    SELECT a.id,a.revision_id FROM after a
    WHERE a.score>=coalesce((SELECT b.score FROM after b ORDER BY b.score DESC OFFSET take LIMIT 1),0)
  ), activity_start AS MATERIALIZED ($r$);
  IF cardinality(string_to_array(definition, $c$  ), keyword_ranks AS MATERIALIZED ($c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read activity anchor drifted';
  END IF;

  definition := replace(definition, $a$      coalesce(lex.score,0) AS keyword_score,$a$,
    $r$      coalesce(kscore.lex,lex.score,0) AS keyword_score,$r$);
  IF cardinality(string_to_array(definition, $c$coalesce(kscore.lex,lex.score,0) AS keyword_score,$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword score anchor drifted';
  END IF;

  definition := replace(definition, $a$        WHEN coalesce(p_request->>'mode','hybrid')='keyword' THEN coalesce(lex.score/(1+lex.score),0)$a$,
    $r$        WHEN coalesce(p_request->>'mode','hybrid')='keyword' THEN coalesce(kscore.lex/(1+kscore.lex),0)$r$);
  IF cardinality(string_to_array(definition, $c$THEN coalesce(kscore.lex/(1+kscore.lex),0)$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword mode score anchor drifted';
  END IF;

  definition := replace(definition, $a$    LEFT JOIN group_activity activity ON activity.group_id=c.id$a$,
    $r$    LEFT JOIN group_activity activity ON activity.group_id=c.id
    LEFT JOIN keyword_scores kscore ON kscore.id=c.id AND kscore.revision_id=c.revision_id$r$);
  IF cardinality(string_to_array(definition, $c$LEFT JOIN keyword_scores kscore ON kscore.id=c.id AND kscore.revision_id=c.revision_id$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read group activity anchor drifted';
  END IF;

  definition := replace(definition, $a$      FROM knowledge_entry_search s WHERE s.account_id=p_account AND s.entry_id=c.id AND s.revision_id=c.revision_id
        AND coalesce(p_request->>'query','')<>''
    ) lex ON true$a$,
    $r$      FROM knowledge_entry_search s WHERE s.account_id=p_account AND s.entry_id=c.id AND s.revision_id=c.revision_id
        AND coalesce(p_request->>'query','')<>'' AND kw_terms IS NULL
    ) lex ON true$r$);
  IF cardinality(string_to_array(definition, $c$AND kw_terms IS NULL$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword rank anchor drifted';
  END IF;

  definition := replace(definition, $a$          row_number() OVER (ORDER BY CASE WHEN p_request->>'mode'='vector' THEN false ELSE v.keyword_match END DESC,
            v.similarity DESC,v.chunk_index) AS passage_rank FROM ($a$,
    $r$          row_number() OVER (ORDER BY CASE WHEN p_request->>'mode'='vector' THEN false ELSE v.keyword_match END DESC,
            v.keyword_rank DESC,v.similarity DESC,v.chunk_index) AS passage_rank FROM ($r$);
  IF cardinality(string_to_array(definition, $c$v.keyword_rank DESC,v.similarity DESC$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage order anchor drifted';
  END IF;

  definition := replace(definition, $a$          to_tsvector('simple',cache.text)@@websearch_to_tsquery('simple',p_request->>'query') AS keyword_match,$a$,
    $r$          CASE WHEN kw_terms IS NULL THEN to_tsvector('simple',cache.text)@@websearch_to_tsquery('simple',p_request->>'query')
            ELSE chunk.cv@@kw_retrieve END AS keyword_match,
          -- Keyword mode: the weight of the words the passage holds, plus half
          -- the query's when it matches the query as written. 0 otherwise.
          CASE WHEN kw_terms IS NULL THEN 0 ELSE
            (SELECT coalesce(sum(w.weight) FILTER (WHERE chunk.cv@@w.query),0)
              +CASE WHEN chunk.cv@@kw_full THEN 0.5*coalesce(sum(w.weight),0) ELSE 0 END
             FROM keyword_weights w) END AS keyword_rank,$r$);
  IF cardinality(string_to_array(definition, $c$ELSE chunk.cv@@kw_retrieve END AS keyword_match,$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage match anchor drifted';
  END IF;

  definition := replace(definition, $a$          AND job.revision_id=cache.revision_id AND job.completed_generation=cache.generation
        WHERE cache.account_id=p_account AND cache.entry_id=c.id AND cache.revision_id=c.revision_id
          AND coalesce(p_request->>'query','')<>''
      ) v$a$,
    $r$          AND job.revision_id=cache.revision_id AND job.completed_generation=cache.generation
        LEFT JOIN LATERAL (SELECT to_tsvector('simple',cache.text) AS cv WHERE kw_terms IS NOT NULL OFFSET 0) chunk ON true
        WHERE cache.account_id=p_account AND cache.entry_id=c.id AND cache.revision_id=c.revision_id
          AND coalesce(p_request->>'query','')<>''
          AND (kw_terms IS NULL OR (c.id,c.revision_id) IN (SELECT p.id,p.revision_id FROM keyword_page p))
      ) v$r$);
  IF cardinality(string_to_array(definition, $c$IN (SELECT p.id,p.revision_id FROM keyword_page p)$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage source anchor drifted';
  END IF;

  EXECUTE definition;
END
$knowledge_keyword_any_word$;
