-- deployment-mode: rolling
-- Keyword search can find its candidates through the GIN index and match any
-- meaningful word of the query instead of every word.
--
-- Keyword mode kept an entry only when one of its keyword rows held every word
-- of the query (websearch_to_tsquery joins words with AND), and it tested that
-- with ts_rank_cd(...)>0 on every entry the reader can see, which no index
-- serves. A question ("how do I deduct business travel") rarely has all its
-- words in one passage: on BEIR FiQA keyword recall@10 was 1.7%. See
-- docs/design/knowledge-search-at-scale-2026-12.md.
--
-- The new matching is opt-in per request: a keyword request with a query and
-- "keywordRanking": 2 gets it. Binaries from before this change do not send
-- the field and keep the old matching and scores, so a cursor one of them
-- issued keeps meaning what it meant; new binaries send it and version their
-- keyword cursors, so a cursor from the old ranking asks for a refresh instead
-- of skipping results. Every other request runs the same statements as before.
--
-- With "keywordRanking": 2 keyword mode:
-- - takes the words the query asks for, leaving out one-character words when
--   longer ones exist. Negations keep their meaning: a matching keyword row
--   must satisfy the query as written with every positive word and phrase
--   taken as held, so a negated term or phrase excludes exactly what it names,
--   in its own place in the query;
-- - finds, through the GIN index, the keyword rows holding each word, then
--   runs every access and view check on the entries they belong to;
-- - counts, per word, the entries this reader may read that hold it, after
--   all of those checks. A word that 1,000 or more of them hold is common: it
--   still counts in the score, but an entry holding only common words is not
--   a match unless every word of the query is common and it holds them all.
--   Entries the reader cannot read never change this count (nor does pg_stats,
--   which hides every row of a FORCE-RLS table from this function's owner);
-- - scores in two bands that never overlap: a candidate with a keyword row
--   matching the query as written (every word, or the quoted phrase) scores in
--   [0.5, 1), any other in [0, 0.5). Within a band, a word weighs more the
--   fewer readable entries hold it (an inverse document frequency), and
--   repeated occurrences add a little (BM25 saturation over the index's own
--   title and text weights);
-- - reads passages only for the candidates on the requested page, chosen with
--   the same score, order key and id as the page itself, and within an entry
--   puts the passage holding more, and rarer, words first.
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
  -- Any-word keyword search (2074): whether the request asked for it, the
  -- query as written, the words it asks for and one query per word, and what a
  -- keyword row must still satisfy (its negations). The rest parse the query.
  kw_any boolean:=false; kw_full tsquery; kw_terms text[]:='{}'; kw_term_queries tsquery[]:='{}';
  kw_constraint tsquery; kw_tokens text[]; kw_ops text[]; kw_orig text[]; kw_need text[];
  kw_token text; kw_op text; kw_n integer;
  kw_common_entries constant integer:=1000;
BEGIN$r$);
  IF cardinality(string_to_array(definition, $c$kw_common_entries constant integer:=1000;$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read declaration anchor drifted';
  END IF;

  definition := replace(definition, $a$  -- Match keyword candidates, then materialize access-filtered records before ranking or pagination.
  WITH candidate_rows AS MATERIALIZED ($a$,
    $r$  -- Keyword mode matches any meaningful word of the query (2074), when asked.
  IF p_request->>'keywordRanking'='2' AND coalesce(p_request->>'mode','hybrid')='keyword'
      AND coalesce(p_request->>'query','')<>'' THEN
    kw_any:=true;
    kw_full:=websearch_to_tsquery('simple',p_request->>'query');
    -- The parsed query is read with tsquery's own precedence (! then <-> then
    -- & then |). It gives the words the query asks for: every lexeme outside
    -- a negation. And what a matching keyword row must still satisfy: the
    -- query as written with every positive word and phrase taken as held, so
    -- only its negations remain, in their own place ('release -"staging
    -- environment"' keeps !('staging' <-> 'environment'); 'release -release'
    -- keeps !'release'; an OR with a positive side asks nothing). NULL: nothing.
    kw_tokens:=ARRAY['(']||ARRAY(SELECT m.x[1] FROM regexp_matches(kw_full::text,
        '(''(?:[^''\\]|''''|\\.)*''(?::\*?[A-D]*)?|<->|<[0-9]+>|[!&|()])','g') WITH ORDINALITY m(x,n)
        ORDER BY m.n)||ARRAY[')'];
    kw_ops:='{}'; kw_orig:='{}'; kw_need:='{}';
    FOREACH kw_token IN ARRAY kw_tokens LOOP
      IF left(kw_token,1)='''' THEN
        kw_orig:=kw_orig||kw_token; kw_need:=kw_need||NULL::text;
        -- A '!' still stacked applies to the operand holding this lexeme.
        -- The lexeme itself, unescaped ('it''s', 'a\\b').
        IF NOT '!'=ANY(kw_ops) THEN
          kw_terms:=kw_terms||regexp_replace(replace(substring(kw_token FROM
            '^''((?:[^''\\]|''''|\\.)*)'''),'''''',''''),'\\(.)','\1','g');
        END IF;
      ELSIF kw_token IN ('(','!') THEN
        kw_ops:=kw_ops||kw_token;
      ELSE
        -- A closing parenthesis or a binary operator: apply the stacked
        -- operators that bind at least as tightly.
        LOOP
          EXIT WHEN cardinality(kw_ops)=0;
          kw_op:=kw_ops[cardinality(kw_ops)];
          EXIT WHEN kw_op='(' OR (kw_token<>')' AND CASE kw_op WHEN '!' THEN 4 WHEN '&' THEN 2 WHEN '|' THEN 1 ELSE 3 END
            <CASE kw_token WHEN '&' THEN 2 WHEN '|' THEN 1 ELSE 3 END);
          kw_ops:=kw_ops[1:cardinality(kw_ops)-1];
          kw_n:=cardinality(kw_orig);
          IF kw_op='!' THEN
            kw_orig[kw_n]:='!('||kw_orig[kw_n]||')'; kw_need[kw_n]:=kw_orig[kw_n];
          ELSE
            kw_need[kw_n-1]:=CASE
              WHEN kw_op='&' AND kw_need[kw_n-1] IS NULL THEN kw_need[kw_n]
              WHEN kw_op='&' AND kw_need[kw_n] IS NULL THEN kw_need[kw_n-1]
              WHEN kw_op='&' THEN '('||kw_need[kw_n-1]||' & '||kw_need[kw_n]||')'
              WHEN kw_op='|' AND kw_need[kw_n-1] IS NOT NULL AND kw_need[kw_n] IS NOT NULL
                THEN '('||kw_need[kw_n-1]||' | '||kw_need[kw_n]||')' END;
            kw_orig[kw_n-1]:='('||kw_orig[kw_n-1]||' '||kw_op||' '||kw_orig[kw_n]||')';
            kw_orig:=kw_orig[1:kw_n-1]; kw_need:=kw_need[1:kw_n-1];
          END IF;
        END LOOP;
        IF kw_token=')' THEN kw_ops:=kw_ops[1:cardinality(kw_ops)-1]; ELSE kw_ops:=kw_ops||kw_token; END IF;
      END IF;
    END LOOP;
    kw_constraint:=kw_need[1]::tsquery;
    -- One-character words locate nothing when the query has a longer one.
    kw_terms:=ARRAY(SELECT DISTINCT t FROM unnest(kw_terms) t
      WHERE length(t)>1 OR NOT EXISTS(SELECT 1 FROM unnest(kw_terms) l WHERE length(l)>1));
    kw_terms:=ARRAY(SELECT t FROM unnest(kw_terms) t ORDER BY length(t) DESC,t);
    -- One query per word, built from the lexeme itself so that it is never
    -- parsed into other words.
    kw_term_queries:=ARRAY(SELECT (''''||replace(replace(u.t,'\','\\'),'''','''''')||'''')::tsquery
      FROM unnest(kw_terms) WITH ORDINALITY u(t,i) ORDER BY u.i);
  END IF;
  -- Match keyword candidates, then materialize access-filtered records before ranking or pagination.
  WITH keyword_term_hits AS MATERIALIZED (
    -- Any-word keyword search: for each word, the keyword rows holding it,
    -- from the GIN index, that also satisfy the query's negations. Every
    -- access and view check below still runs on their entries.
    SELECT DISTINCT h.entry_id,h.revision_id,h.chunk_index,u.i::integer AS i
    FROM unnest(kw_term_queries) WITH ORDINALITY u(q,i)
    CROSS JOIN LATERAL (SELECT s.entry_id,s.revision_id,s.chunk_index FROM knowledge_entry_search s
      WHERE s.account_id=p_account AND s.search_vector@@u.q
        AND (kw_constraint IS NULL OR s.search_vector@@kw_constraint) OFFSET 0) h
    WHERE kw_any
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
    $r$      -- Keyword ranks are per revision, not normalized across the population.
      -- This is the same positive-rank condition as page, before any LIMIT.
      -- Vector/hybrid eligibility is deliberately left unchanged. Any-word
      -- keyword search takes only revisions the GIN scan found; the entry test
      -- alone is cheap enough to run before the scope check.
      AND (coalesce(p_request->>'mode','hybrid')<>'keyword'
        OR coalesce(p_request->>'query','')=''
        OR (NOT kw_any AND EXISTS(SELECT 1 FROM knowledge_entry_search search
          WHERE search.account_id=p_account AND search.entry_id=e.id AND search.revision_id=r.id
            AND ts_rank_cd(search.search_vector,websearch_to_tsquery('simple',p_request->>'query'))>0))
        OR (kw_any AND e.id IN (SELECT h.entry_id FROM keyword_term_hits h)
          AND (e.id,r.id) IN (SELECT h.entry_id,h.revision_id FROM keyword_term_hits h)))$r$);
  IF cardinality(string_to_array(definition, $c$OR (kw_any AND e.id IN (SELECT h.entry_id FROM keyword_term_hits h)$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword predicate anchor drifted';
  END IF;

  definition := replace(definition, $a$  ), activity_start AS MATERIALIZED ($a$,
    $r$  ), keyword_df AS MATERIALIZED (
    -- For each word, the entries this reader may read that hold it: counted
    -- after every access and view check, so nothing the reader cannot read
    -- changes which words are common.
    SELECT h.i,count(DISTINCT c.id) AS n FROM candidates c
    JOIN keyword_term_hits h ON h.entry_id=c.id AND h.revision_id=c.revision_id
    WHERE kw_any GROUP BY h.i
  ), keyword_selected AS MATERIALIZED (
    -- The candidates the words select: holding a word that fewer than 1,000
    -- readable entries hold or, when every word of the query is that common,
    -- holding all of them. A common word still counts in the score.
    SELECT c.id,c.revision_id FROM candidates c
    JOIN keyword_term_hits h ON h.entry_id=c.id AND h.revision_id=c.revision_id
    JOIN keyword_df d ON d.i=h.i
    WHERE kw_any
    GROUP BY c.id,c.revision_id
    HAVING bool_or(d.n<kw_common_entries)
      OR (count(DISTINCT h.i)=cardinality(kw_terms)
        AND NOT EXISTS(SELECT 1 FROM keyword_df x WHERE x.n<kw_common_entries))
  ), keyword_ranks AS MATERIALIZED (
    -- For each selected candidate, each word's best cover-density rank over
    -- the entry's matching keyword rows (0 when absent), and whether one of
    -- them matches the query as written. Each row is read once.
    SELECT k.id,k.revision_id,m.ranks,m.whole FROM keyword_selected k
    CROSS JOIN LATERAL (
      SELECT array_agg(t.rank ORDER BY t.i) AS ranks,bool_or(t.whole) AS whole FROM (
        SELECT q.i,max(ts_rank_cd(d.sv,q.query)) AS rank,bool_or(d.whole) AS whole
        FROM (SELECT x.sv,x.sv@@kw_full AS whole FROM (
            SELECT s.search_vector||''::tsvector AS sv FROM knowledge_entry_search s
            WHERE s.account_id=p_account AND s.entry_id=k.id AND s.revision_id=k.revision_id
              AND s.chunk_index IN (SELECT h.chunk_index FROM keyword_term_hits h
                WHERE h.entry_id=k.id AND h.revision_id=k.revision_id) OFFSET 0) x
          OFFSET 0) d
        CROSS JOIN unnest(kw_term_queries) WITH ORDINALITY q(query,i)
        GROUP BY q.i) t
    ) m
  ), keyword_weights AS MATERIALIZED (
    -- A word's weight: an inverse document frequency over the entries this
    -- reader may read. A common word has the lowest weight.
    SELECT q.i::integer AS i,q.query,CASE WHEN coalesce(df.n,0)>=kw_common_entries THEN ln(2::double precision)
      ELSE greatest(ln(2::double precision),
        ln(1+(2*kw_common_entries-coalesce(df.n,0)+0.5)/(coalesce(df.n,0)+0.5))) END AS weight
    FROM unnest(kw_term_queries) WITH ORDINALITY q(query,i)
    LEFT JOIN keyword_df df ON df.i=q.i
    WHERE kw_any
  ), keyword_scores AS MATERIALIZED (
    -- Two bands that never overlap: a keyword row matching the query as
    -- written puts the candidate in [0.5, 1), anything else scores in
    -- [0, 0.5). Within a band, the share of the query's weight it holds, each
    -- word saturated like BM25 (one occurrence in the text counts 1, a title
    -- more), as s/(1+s).
    SELECT r.id,r.revision_id,
      CASE WHEN r.whole THEN 0.5 ELSE 0 END+0.5*(t.s/(1+t.s)) AS score
    FROM keyword_ranks r
    CROSS JOIN LATERAL (SELECT sum(w.weight*2.2*coalesce(r.ranks[w.i],0)/(coalesce(r.ranks[w.i],0)+0.48))
      /sum(w.weight) AS s FROM keyword_weights w) t
  ), keyword_page AS MATERIALIZED (
    -- The candidates on the requested page and the one after it, chosen as
    -- page below chooses them: score, then order key, then id, after the
    -- cursor. Passages are read only for these. With a query there is no
    -- collection activity, so the order key is the entry's own.
    SELECT k.id,k.revision_id FROM keyword_scores k
    JOIN candidates c ON c.id=k.id AND c.revision_id=k.revision_id
    CROSS JOIN LATERAL (SELECT CASE p_request->>'order' WHEN 'created' THEN c.created_at
      WHEN 'updated' THEN coalesce(c.decided_at,c.revision_created_at) END AS ordered_at) o
    WHERE NOT(p_request ? 'afterId') OR k.score<(p_request->>'afterScore')::double precision
      OR (k.score=(p_request->>'afterScore')::double precision
        AND (o.ordered_at<(p_request->>'afterOrderedAt')::timestamptz
          OR (o.ordered_at IS NOT DISTINCT FROM (p_request->>'afterOrderedAt')::timestamptz
            AND k.id>(p_request->>'afterId')::uuid)))
    ORDER BY k.score DESC,o.ordered_at DESC,k.id,c.number DESC LIMIT take+1
  ), activity_start AS MATERIALIZED ($r$);
  IF cardinality(string_to_array(definition, $c$  ), keyword_df AS MATERIALIZED ($c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read activity anchor drifted';
  END IF;

  definition := replace(definition, $a$      coalesce(lex.score,0) AS keyword_score,$a$,
    $r$      coalesce(kscore.score,lex.score,0) AS keyword_score,$r$);
  IF cardinality(string_to_array(definition, $c$coalesce(kscore.score,lex.score,0) AS keyword_score,$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword score anchor drifted';
  END IF;

  definition := replace(definition, $a$        WHEN coalesce(p_request->>'mode','hybrid')='keyword' THEN coalesce(lex.score/(1+lex.score),0)$a$,
    $r$        WHEN coalesce(p_request->>'mode','hybrid')='keyword' AND kw_any THEN coalesce(kscore.score,0)
        WHEN coalesce(p_request->>'mode','hybrid')='keyword' THEN coalesce(lex.score/(1+lex.score),0)$r$);
  IF cardinality(string_to_array(definition, $c$AND kw_any THEN coalesce(kscore.score,0)$c$)) <> 2 THEN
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
        AND coalesce(p_request->>'query','')<>'' AND NOT kw_any
    ) lex ON true$r$);
  IF cardinality(string_to_array(definition, $c$<>'' AND NOT kw_any$c$)) <> 2 THEN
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
    $r$          CASE WHEN NOT kw_any THEN to_tsvector('simple',cache.text)@@websearch_to_tsquery('simple',p_request->>'query')
            ELSE EXISTS(SELECT 1 FROM unnest(kw_term_queries) q WHERE chunk.cv@@q)
              AND (kw_constraint IS NULL OR chunk.cv@@kw_constraint) END AS keyword_match,
          -- Any-word keyword search: the weight of the words the passage holds,
          -- plus half the query's when it matches the query as written. 0 otherwise.
          CASE WHEN NOT kw_any THEN 0 ELSE
            (SELECT coalesce(sum(w.weight) FILTER (WHERE chunk.cv@@w.query),0)
              +CASE WHEN chunk.cv@@kw_full THEN 0.5*coalesce(sum(w.weight),0) ELSE 0 END
             FROM keyword_weights w) END AS keyword_rank,$r$);
  IF cardinality(string_to_array(definition, $c$AND (kw_constraint IS NULL OR chunk.cv@@kw_constraint) END AS keyword_match,$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage match anchor drifted';
  END IF;

  definition := replace(definition, $a$          AND job.revision_id=cache.revision_id AND job.completed_generation=cache.generation
        WHERE cache.account_id=p_account AND cache.entry_id=c.id AND cache.revision_id=c.revision_id
          AND coalesce(p_request->>'query','')<>''
      ) v$a$,
    $r$          AND job.revision_id=cache.revision_id AND job.completed_generation=cache.generation
        LEFT JOIN LATERAL (SELECT to_tsvector('simple',cache.text) AS cv WHERE kw_any OFFSET 0) chunk ON true
        WHERE cache.account_id=p_account AND cache.entry_id=c.id AND cache.revision_id=c.revision_id
          AND coalesce(p_request->>'query','')<>''
          AND (NOT kw_any OR (c.id,c.revision_id) IN (SELECT p.id,p.revision_id FROM keyword_page p))
      ) v$r$);
  IF cardinality(string_to_array(definition, $c$IN (SELECT p.id,p.revision_id FROM keyword_page p)$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read passage source anchor drifted';
  END IF;

  EXECUTE definition;
END
$knowledge_keyword_any_word$;
