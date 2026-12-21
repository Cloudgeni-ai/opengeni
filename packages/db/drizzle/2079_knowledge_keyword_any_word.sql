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
--   longer ones exist, and keeps the 32 longest (then in lexeme order), so a
--   long pasted query costs at most 32 index scans and its cursor stays well
--   under the request limit. Negations keep their meaning: a matching keyword row
--   must satisfy the query as written with every positive word and phrase
--   taken as held, so a negated term or phrase excludes exactly what it names,
--   in its own place in the query;
-- - finds, through the GIN index, the keyword rows holding each word, then
--   runs every access and view check on the entries holding a word that is
--   not common (below);
-- - decides, per word, whether it is common: held by 1,000 or more entries
--   this reader may read, counted after every access and view check. A word
--   held by fewer than 1,000 entries of any kind is not. For one held by more,
--   a bounded probe runs the same candidate and access checks on the
--   first 1,000 entries holding it, then 4,000 and so on, and stops as soon as
--   1,000 pass or every entry was checked. Entries the reader cannot read
--   never change the outcome (nor does pg_stats, which hides every row of a
--   FORCE-RLS table from this function's owner). A common word still counts
--   in the score, but an entry holding only common words is not a match unless
--   every word of the query is common and it holds them all;
-- - scores in two bands that never overlap: a candidate with a keyword row
--   matching the query as written (every word, or the quoted phrase) scores in
--   [0.5, 1), any other in [0, 0.5). Within a band, a word weighs more the
--   fewer readable entries hold it (an inverse document frequency), and
--   repeated occurrences add a little (BM25 saturation over the index's own
--   title and text weights);
-- - reads passages only for the candidates on the requested page, chosen with
--   the same score, order key and id as the page itself, and within an entry
--   puts the passage holding more, and rarer, words first;
-- - returns, with each row of a page, the counts its weights came from and
--   which words were common ("keywordFrozen"), and on a later page takes them
--   back from the cursor instead of counting again. An unchanged entry then
--   keeps its score on every page, however other entries change in between,
--   so the cursor never repeats or skips it. They are the first page's own
--   access-checked counts. A cursor that does not fit the query is refused.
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
  -- Any-word keyword search (2079): whether the request asked for it, the
  -- query as written, the words it asks for and one query per word, and what a
  -- keyword row must still satisfy (its negations). The rest parse the query.
  kw_any boolean:=false; kw_full tsquery; kw_terms text[]:='{}'; kw_term_queries tsquery[]:='{}';
  kw_constraint tsquery; kw_tokens text[]; kw_ops text[]; kw_orig text[]; kw_need text[];
  kw_token text; kw_op text; kw_n integer; kw_q tsquery; kw_or tsquery; kw_w integer;
  -- Every keyword row holding a word (entry, revision, chunk, word), and per
  -- word: entries holding it, whether that is decided, whether it is common.
  kw_hit_e uuid[]; kw_hit_r uuid[]; kw_hit_c integer[]; kw_hit_i integer[];
  kw_raw integer[]; kw_decided boolean[]; kw_common boolean[]; kw_all_common boolean:=false;
  -- The sample the common-word probe checks, and what it found.
  kw_probe_e uuid[]; kw_probe_r uuid[]; kw_probe_c integer[]; kw_probe_i integer[];
  kw_probe_n integer[]; kw_sample integer;
  -- A later page: the first page's counts and common words, from the cursor.
  kw_frozen boolean:=false; kw_frozen_df integer[];
  kw_common_entries constant integer:=1000; kw_max_terms constant integer:=32;
BEGIN$r$);
  IF cardinality(string_to_array(definition, $c$kw_common_entries constant integer:=1000; kw_max_terms constant integer:=32;$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read declaration anchor drifted';
  END IF;

  definition := replace(definition, $a$  -- Match keyword candidates, then materialize access-filtered records before ranking or pagination.
  WITH candidate_rows AS MATERIALIZED ($a$,
    $r$  -- Keyword mode matches any meaningful word of the query (2079), when asked.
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
    -- At most 32 words locate and rank, the longest first. A pasted passage
    -- would otherwise cost one index scan and probe per word, and the cursor
    -- carries two values per word, so its size stays bounded.
    kw_terms:=kw_terms[1:kw_max_terms];
    -- One query per word, built from the lexeme itself so that it is never
    -- parsed into other words.
    kw_term_queries:=ARRAY(SELECT (''''||replace(replace(u.t,'\','\\'),'''','''''')||'''')::tsquery
      FROM unnest(kw_terms) WITH ORDINALITY u(t,i) ORDER BY u.i);
    FOREACH kw_q IN ARRAY kw_term_queries LOOP
      kw_or:=CASE WHEN kw_or IS NULL THEN kw_q ELSE kw_or||kw_q END;
    END LOOP;
    -- Every keyword row holding a word, from the GIN index, that also
    -- satisfies the query's negations. Nothing here is visible to the reader
    -- yet: every access and view check below runs on their entries.
    -- Each scan returns a keyword row once (the primary key), and the four
    -- aggregates read the same rows in the same order.
    SELECT array_agg(h.entry_id),array_agg(h.revision_id),array_agg(h.chunk_index),array_agg(h.i)
      INTO kw_hit_e,kw_hit_r,kw_hit_c,kw_hit_i
      FROM (SELECT x.entry_id,x.revision_id,x.chunk_index,u.i::integer AS i
        FROM unnest(kw_term_queries) WITH ORDINALITY u(q,i)
        CROSS JOIN LATERAL (SELECT s.entry_id,s.revision_id,s.chunk_index FROM knowledge_entry_search s
          WHERE s.account_id=p_account AND s.search_vector@@u.q
            AND (kw_constraint IS NULL OR s.search_vector@@kw_constraint) OFFSET 0) x) h;
    IF p_request ? 'keywordFrozen' THEN
      -- A later page of the same search keeps the first page's common words
      -- and counts, so every unchanged entry keeps its score and the cursor
      -- neither repeats nor skips it. They must fit this query: one per word,
      -- a count from 0 to 1,000. Values a caller altered can change only the
      -- order of entries this reader may read, and select candidates no wider
      -- than a query of those words would.
      IF jsonb_typeof(p_request->'keywordFrozen'->'common') IS DISTINCT FROM 'array'
          OR jsonb_typeof(p_request->'keywordFrozen'->'df') IS DISTINCT FROM 'array'
          OR jsonb_array_length(p_request->'keywordFrozen'->'common')<>cardinality(kw_terms)
          OR jsonb_array_length(p_request->'keywordFrozen'->'df')<>cardinality(kw_terms)
          OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_request->'keywordFrozen'->'common') x
            WHERE jsonb_typeof(x)<>'boolean')
          OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_request->'keywordFrozen'->'df') x
            WHERE CASE WHEN jsonb_typeof(x)='number' AND x::text ~ '^[0-9]{1,4}$'
              THEN x::text::integer>kw_common_entries ELSE true END) THEN
        RAISE EXCEPTION 'Knowledge keyword cursor does not match this search' USING ERRCODE='22023';
      END IF;
      kw_common:=ARRAY(SELECT x::text::boolean
        FROM jsonb_array_elements(p_request->'keywordFrozen'->'common') WITH ORDINALITY a(x,n) ORDER BY a.n);
      kw_frozen_df:=ARRAY(SELECT x::text::integer
        FROM jsonb_array_elements(p_request->'keywordFrozen'->'df') WITH ORDINALITY a(x,n) ORDER BY a.n);
      kw_frozen:=true;
    ELSE
    -- A word held by fewer than 1,000 entries of any kind is not common for
    -- anyone. Whether a word held by more is common is decided only from the
    -- entries this reader may read: the probe below runs the same access and
    -- view checks as the search on a sample of the entries holding it, and
    -- grows the sample until 1,000 of them pass or every entry was checked.
    SELECT array_agg(coalesce(c.n,0) ORDER BY w.w) INTO kw_raw
      FROM generate_series(1,cardinality(kw_terms)) w(w)
      LEFT JOIN (SELECT u.i,count(DISTINCT u.e)::integer AS n FROM unnest(kw_hit_e,kw_hit_i) u(e,i) GROUP BY u.i) c
        ON c.i=w.w;
    kw_decided:=ARRAY(SELECT coalesce(kw_raw[w]<kw_common_entries,true) FROM generate_series(1,cardinality(kw_terms)) w ORDER BY w);
    kw_common:=ARRAY(SELECT false FROM generate_series(1,cardinality(kw_terms)) w);
    kw_sample:=kw_common_entries;
    WHILE false=ANY(kw_decided) LOOP
      -- The first kw_sample entries (by id) holding each undecided word.
      SELECT array_agg(p.e),array_agg(p.r),array_agg(p.c),array_agg(p.i)
        INTO kw_probe_e,kw_probe_r,kw_probe_c,kw_probe_i
        FROM (SELECT u.e,u.r,u.c,u.i,dense_rank() OVER (PARTITION BY u.i ORDER BY u.e) AS k
          FROM unnest(kw_hit_e,kw_hit_r,kw_hit_c,kw_hit_i) u(e,r,c,i) WHERE NOT kw_decided[u.i]) p
        WHERE p.k<=kw_sample;
      -- kw_common_word_probe
      FOR kw_w IN 1..cardinality(kw_terms) LOOP
        IF NOT kw_decided[kw_w] THEN
          IF kw_probe_n[kw_w]>=kw_common_entries THEN
            kw_common[kw_w]:=true; kw_decided[kw_w]:=true;
          ELSIF kw_sample>=kw_raw[kw_w] THEN
            kw_decided[kw_w]:=true;
          END IF;
        END IF;
      END LOOP;
      kw_sample:=kw_sample*4;
    END LOOP;
    END IF;
    kw_all_common:=cardinality(kw_terms)>0 AND NOT (false=ANY(kw_common));
  END IF;
  -- Match keyword candidates, then materialize access-filtered records before ranking or pagination.
  WITH keyword_term_hits AS MATERIALIZED (
    -- Any-word keyword search: the keyword rows of the words that are not
    -- common for this reader or, when every word is, of the entries holding
    -- all of them. Every access and view check below runs on their entries.
    SELECT u.e AS entry_id,u.r AS revision_id,u.c AS chunk_index,u.i
    FROM unnest(kw_hit_e,kw_hit_r,kw_hit_c,kw_hit_i) u(e,r,c,i)
    WHERE kw_any AND (NOT kw_common[u.i] OR kw_all_common AND u.e IN (SELECT x.e
      FROM unnest(kw_hit_e,kw_hit_i) x(e,i) GROUP BY x.e HAVING count(DISTINCT x.i)=cardinality(kw_terms)))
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
    -- For each word that is not common, the entries this reader may read
    -- that hold it, counted after every access and view check: every one of
    -- them is a candidate, so the count is exact.
    SELECT h.i,count(DISTINCT c.id) AS n FROM candidates c
    JOIN keyword_term_hits h ON h.entry_id=c.id AND h.revision_id=c.revision_id
    WHERE kw_any AND NOT kw_frozen GROUP BY h.i
  ), keyword_selected AS MATERIALIZED (
    -- The candidates the words select: every candidate holds a word that is
    -- not common or, when every word of the query is common, must hold all of
    -- them in its revision. A common word still counts in the score.
    SELECT c.id,c.revision_id FROM candidates c
    JOIN keyword_term_hits h ON h.entry_id=c.id AND h.revision_id=c.revision_id
    WHERE kw_any
    GROUP BY c.id,c.revision_id
    HAVING NOT kw_all_common OR count(DISTINCT h.i)=cardinality(kw_terms)
  ), keyword_ranks AS MATERIALIZED (
    -- For each selected candidate, each word's best cover-density rank over
    -- the entry's keyword rows holding any word (0 when absent), and whether
    -- one of them matches the query as written. Each row is read once.
    SELECT k.id,k.revision_id,m.ranks,m.whole FROM keyword_selected k
    CROSS JOIN LATERAL (
      SELECT array_agg(t.rank ORDER BY t.i) AS ranks,bool_or(t.whole) AS whole FROM (
        SELECT q.i,max(ts_rank_cd(d.sv,q.query)) AS rank,bool_or(d.whole) AS whole
        FROM (SELECT x.sv,x.sv@@kw_full AS whole FROM (
            SELECT s.search_vector||''::tsvector AS sv FROM knowledge_entry_search s
            WHERE s.account_id=p_account AND s.entry_id=k.id AND s.revision_id=k.revision_id
              AND s.search_vector@@kw_or
              AND (kw_constraint IS NULL OR s.search_vector@@kw_constraint) OFFSET 0) x
          OFFSET 0) d
        CROSS JOIN unnest(kw_term_queries) WITH ORDINALITY q(query,i)
        GROUP BY q.i) t
    ) m
  ), keyword_weights AS MATERIALIZED (
    -- A word's weight: an inverse document frequency over the entries this
    -- reader may read, counted on the first page of the search (a later page
    -- takes the count from its cursor). A common word has the lowest weight,
    -- as has any count of 1,000 or more, so the count is kept up to 1,000.
    SELECT q.i::integer AS i,q.query,d.n AS df,CASE WHEN kw_common[q.i] OR d.n>=kw_common_entries
      THEN ln(2::double precision)
      ELSE greatest(ln(2::double precision),
        ln(1+(2*kw_common_entries-d.n+0.5)/(d.n+0.5))) END AS weight
    FROM unnest(kw_term_queries) WITH ORDINALITY q(query,i)
    LEFT JOIN keyword_df df ON df.i=q.i
    CROSS JOIN LATERAL (SELECT least(CASE WHEN kw_frozen THEN kw_frozen_df[q.i]
      ELSE coalesce(df.n,0)::integer END,kw_common_entries) AS n) d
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

  -- Every row of an any-word keyword page carries the counts and common words
  -- its scores came from, for the cursor of the next page.
  definition := replace(definition, $a$  ) SELECT coalesce(jsonb_agg(CASE WHEN c.ordered_at IS NULL THEN '{}'::jsonb$a$,
    $r$  ) SELECT coalesce(jsonb_agg(CASE WHEN NOT kw_any THEN '{}'::jsonb
    ELSE jsonb_build_object('keywordFrozen',(SELECT jsonb_build_object(
      'common',coalesce(to_jsonb(kw_common),'[]'::jsonb),
      'df',coalesce(jsonb_agg(w.df ORDER BY w.i),'[]'::jsonb)) FROM keyword_weights w)) END
    ||CASE WHEN c.ordered_at IS NULL THEN '{}'::jsonb$r$);
  IF cardinality(string_to_array(definition, $c$ELSE jsonb_build_object('keywordFrozen',$c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read keyword projection anchor drifted';
  END IF;

  -- The common-word probe runs the candidate and access checks of the search
  -- itself, copied from the routine as patched above (candidate_rows and
  -- allowed), on the sample instead of every entry holding the word. Being a
  -- copy, it can never check less than the search does.
  definition := replace(definition, $a$      -- kw_common_word_probe
$a$,
    $r$      -- The search's candidate and access checks on the sample.
      WITH keyword_term_hits AS MATERIALIZED (
        SELECT u.e AS entry_id,u.r AS revision_id,u.c AS chunk_index,u.i
        FROM unnest(kw_probe_e,kw_probe_r,kw_probe_c,kw_probe_i) u(e,r,c,i)
      ), $r$
      ||substring(definition FROM strpos(definition,$s$candidate_rows AS MATERIALIZED ($s$)
        FOR strpos(definition,$s$), candidates AS MATERIALIZED ($s$)
          -strpos(definition,$s$candidate_rows AS MATERIALIZED ($s$))
      ||$r$), kw_probe_counts AS (
        SELECT h.i,count(DISTINCT c.id)::integer AS n FROM candidate_rows c
        JOIN allowed a ON a.entry_id=c.id AND a.revision_id=c.revision_id
        JOIN keyword_term_hits h ON h.entry_id=c.id AND h.revision_id=c.revision_id
        GROUP BY h.i
      )
      SELECT array_agg(coalesce(n.n,0) ORDER BY w.w) INTO kw_probe_n
      FROM generate_series(1,cardinality(kw_terms)) w(w) LEFT JOIN kw_probe_counts n ON n.i=w.w;
$r$);
  IF cardinality(string_to_array(definition, $c$kw_probe_counts AS ($c$)) <> 2
      OR cardinality(string_to_array(definition, $c$candidate_rows AS MATERIALIZED ($c$)) <> 3
      OR cardinality(string_to_array(definition, $c$), candidates AS MATERIALIZED ($c$)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read common-word probe anchor drifted';
  END IF;

  EXECUTE definition;
END
$knowledge_keyword_any_word$;
