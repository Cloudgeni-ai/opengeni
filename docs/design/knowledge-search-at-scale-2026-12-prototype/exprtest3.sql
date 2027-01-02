-- Expression index against the stored column: latency and the overlap of the two
-- walks' 100-entry candidate sets. Needs builds.sql (v_ann1024, v_expr1024),
-- annfn.sql and annfn_expr.sql.
SET hnsw.iterative_scan = relaxed_order; SET hnsw.ef_search = 400;
CREATE TEMP TABLE qs AS SELECT row_number() over () i, account_id acc, ann q FROM (SELECT account_id, ann FROM vectors TABLESAMPLE SYSTEM (1) REPEATABLE (7) WHERE account_id = (SELECT account_id FROM vectors GROUP BY 1 ORDER BY count(*) DESC LIMIT 1) LIMIT 30) s;
SELECT count(*) FROM qs;
CREATE TEMP TABLE ws AS SELECT scope_workspace_id w FROM entries WHERE scope='workspace' AND account_id=(SELECT acc FROM qs LIMIT 1) GROUP BY 1 ORDER BY 1 LIMIT 1;
-- Both walks must read their own HNSW index, not a sequential scan and a sort.
SET enable_seqscan = off; SET enable_sort = off;
EXPLAIN (COSTS OFF) SELECT entry_id FROM vectors v WHERE v.account_id = (SELECT acc FROM qs LIMIT 1)
  ORDER BY v.ann <=> (SELECT q FROM qs LIMIT 1);
EXPLAIN (COSTS OFF) SELECT entry_id FROM vectors v WHERE v.account_id = (SELECT acc FROM qs LIMIT 1)
  ORDER BY ann_v1(v.embedding)::halfvec(1024) <=> (SELECT q FROM qs LIMIT 1);
RESET enable_seqscan; RESET enable_sort;
-- warm both
SELECT count(*) FROM qs, LATERAL ann_entries(qs.acc, (SELECT w FROM ws), 'user-0', qs.q, 100, 20000, 400) a;
SELECT count(*) FROM qs, LATERAL ann_entries_expr(qs.acc, (SELECT w FROM ws), 'user-0', qs.q, 100, 20000, 400) a;
DO $$ DECLARE t0 timestamptz; i int; c int; col float8[] := '{}'; ex float8[] := '{}'; same int := 0; a uuid[]; b uuid[]; r record;
BEGIN
 FOR r IN SELECT * FROM qs ORDER BY i LOOP
  t0 := clock_timestamp(); SELECT array_agg(entry_id ORDER BY entry_id) INTO a FROM ann_entries(r.acc, (SELECT w FROM ws), 'user-0', r.q, 100, 20000, 400);
  col := col || extract(epoch from clock_timestamp()-t0)*1000;
  t0 := clock_timestamp(); SELECT array_agg(entry_id ORDER BY entry_id) INTO b FROM ann_entries_expr(r.acc, (SELECT w FROM ws), 'user-0', r.q, 100, 20000, 400);
  ex := ex || extract(epoch from clock_timestamp()-t0)*1000;
  same := same + (SELECT count(*) FROM unnest(a) x WHERE x = ANY(b));
 END LOOP;
 RAISE NOTICE 'column p50 % p95 %', (SELECT percentile_cont(.5) within group (order by x) FROM unnest(col) x), (SELECT percentile_cont(.95) within group (order by x) FROM unnest(col) x);
 RAISE NOTICE 'expr   p50 % p95 %', (SELECT percentile_cont(.5) within group (order by x) FROM unnest(ex) x), (SELECT percentile_cont(.95) within group (order by x) FROM unnest(ex) x);
 RAISE NOTICE 'avg overlap of 100-entry candidate sets %', same/30.0;
END $$;
