-- The fixed window's vector boundary under tied distances. Run on a scratch database
-- with pgvector 0.8.0 or later; it creates its own tables.
--
-- 110 entries share one identical chunk, so all of them are at distance 0 from the
-- query, and 300 other entries are elsewhere. Page one keeps k = 100. Then one kept
-- entry's published revision changes (it becomes ineligible) without touching the
-- graph, and page two runs again:
--   * the rejected rule (re-walk to k eligible entries, admit distance <= d_K)
--     admits a tied entry that was outside page one's window;
--   * the fixed-depth rule (walk exactly page one's depth, admit (distance, entry id)
--     <= (d_K, id_K)) returns page one's window minus the ineligible entry.
-- The design no longer re-walks on later pages: they check page one's entry ids
-- again, because a boundary also admits entries that become eligible between pages
-- (window_eligibility_check.sql).
-- A third run uses the (distance, entry id) cut-off but re-walks to k entries; it can
-- admit an entry too (whether it does depends on where the walk meets the tied
-- entries), which is why the depth is fixed as well. Expected output:
-- `rejected rule admits 1 new` and `design rule admits 0 new, window shrank by 1`.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TEMP TABLE t_entries(id uuid PRIMARY KEY, published_revision_id uuid);
CREATE TEMP TABLE t_vectors(entry_id uuid, revision_id uuid, chunk_index int, ann halfvec(8),
  PRIMARY KEY (entry_id, revision_id, chunk_index));
INSERT INTO t_entries SELECT gen_random_uuid(), gen_random_uuid() FROM generate_series(1, 410);
WITH numbered AS (SELECT id, published_revision_id, row_number() OVER (ORDER BY id) n FROM t_entries)
INSERT INTO t_vectors SELECT id, published_revision_id, 0,
  CASE WHEN n <= 110 THEN '[1,0,0,0,0,0,0,0]'::halfvec(8)
       ELSE l2_normalize(ARRAY[random(), random(), random(), random(), random(), random(), random(), random()]::vector)::halfvec(8) END
FROM numbered;
CREATE INDEX t_vectors_ann ON t_vectors USING hnsw (ann halfvec_cosine_ops);
ANALYZE t_vectors;

-- One walker for both pages. Page one: p_depth is null; walk until p_ke eligible
-- entries (after p_min tuples), return the p_ke first in (distance, entry id) order
-- and the depth walked. A later page: walk exactly p_depth tuples, and return the
-- eligible entries at or before the cut-off (p_cut_d, p_cut_id). With p_cut_id null
-- the cut-off is the distance alone (the rejected rule).
CREATE FUNCTION pg_temp.ann_window(q halfvec(8), p_ke int, p_min int, p_budget int,
    p_depth int DEFAULT NULL, p_cut_d float8 DEFAULT NULL, p_cut_id uuid DEFAULT NULL)
RETURNS TABLE(entry_id uuid, d float8, depth int) LANGUAGE plpgsql
SET enable_seqscan = off SET enable_sort = off SET hnsw.iterative_scan = relaxed_order SET hnsw.ef_search = 40 AS $$
DECLARE r record; walked int := 0; kept uuid[] := '{}'; kept_rv uuid[] := '{}'; kept_ci int[] := '{}'; seen uuid[] := '{}';
BEGIN
  FOR r IN SELECT v.entry_id AS e, v.revision_id AS rv, v.chunk_index AS ci FROM t_vectors v ORDER BY v.ann <=> q LOOP
    walked := walked + 1;
    IF NOT (r.e = ANY(seen)) THEN
      seen := seen || r.e;
      IF EXISTS (SELECT 1 FROM t_entries e WHERE e.id = r.e AND e.published_revision_id = r.rv) THEN
        kept := kept || r.e; kept_rv := kept_rv || r.rv; kept_ci := kept_ci || r.ci;
      END IF;
    END IF;
    EXIT WHEN walked >= p_budget;
    IF p_depth IS NULL THEN
      EXIT WHEN cardinality(kept) >= p_ke AND walked >= p_min;
    ELSE
      EXIT WHEN walked >= p_depth;
    END IF;
  END LOOP;
  PERFORM set_config('enable_sort', 'on', true);
  RETURN QUERY
    SELECT s.e, s.dist, walked FROM (
      SELECT k.e, (v.ann <=> q)::float8 AS dist
      FROM unnest(kept, kept_rv, kept_ci) k(e, rv, ci)
      JOIN t_vectors v ON v.entry_id = k.e AND v.revision_id = k.rv AND v.chunk_index = k.ci) s
    WHERE p_depth IS NULL AND p_cut_d IS NULL
       OR p_cut_id IS NULL AND s.dist <= p_cut_d
       OR p_cut_id IS NOT NULL AND (s.dist, s.e) <= (p_cut_d, p_cut_id)
    ORDER BY s.dist, s.e
    LIMIT CASE WHEN p_depth IS NULL AND p_cut_d IS NULL OR p_cut_id IS NULL THEN p_ke END;
END $$;

DO $$
DECLARE q halfvec(8) := '[1,0,0,0,0,0,0,0]'; page1 uuid[]; depth1 int; cut_d float8; cut_id uuid;
  rejected uuid[]; design uuid[]; victim uuid; ties int;
BEGIN
  SELECT array_agg(w.entry_id ORDER BY w.d, w.entry_id), max(w.depth) INTO page1, depth1
    FROM pg_temp.ann_window(q, 100, 0, 20000) w;
  SELECT w.d, w.entry_id INTO cut_d, cut_id FROM pg_temp.ann_window(q, 100, 0, 20000) w
    ORDER BY w.d DESC, w.entry_id DESC LIMIT 1;
  SELECT count(*) INTO ties FROM t_vectors WHERE ann = q;
  RAISE NOTICE 'page one: % entries, depth %, cut-off distance %, % entries at distance 0',
    cardinality(page1), depth1, cut_d, ties;
  -- One kept entry becomes ineligible; the graph is unchanged.
  victim := page1[50];
  UPDATE t_entries SET published_revision_id = gen_random_uuid() WHERE id = victim;
  -- Rejected rule: walk again to k eligible entries, admit distance <= d_K.
  SELECT array_agg(w.entry_id) INTO rejected FROM pg_temp.ann_window(q, 100, 0, 20000) w WHERE w.d <= cut_d;
  RAISE NOTICE 'rejected rule admits % new', (SELECT count(*) FROM unnest(rejected) x WHERE NOT x = ANY(page1));
  -- Tiebreak alone: walk again to k eligible entries, admit (distance, entry id)
  -- <= (d_K, id_K). The re-walk reads past page one's depth, where tied entries
  -- with a smaller id than id_K can appear, so the depth must be fixed too.
  SELECT array_agg(w.entry_id) INTO rejected FROM pg_temp.ann_window(q, 100, 0, 20000) w
    WHERE (w.d, w.entry_id) <= (cut_d, cut_id);
  RAISE NOTICE 'tiebreak without a fixed depth admits % new', (SELECT count(*) FROM unnest(rejected) x WHERE NOT x = ANY(page1));
  -- Design rule: walk exactly depth1 tuples, admit (distance, entry id) <= (d_K, id_K).
  SELECT array_agg(w.entry_id ORDER BY w.d, w.entry_id) INTO design
    FROM pg_temp.ann_window(q, 100, 0, 20000, depth1, cut_d, cut_id) w;
  RAISE NOTICE 'design rule admits % new, window shrank by %',
    (SELECT count(*) FROM unnest(design) x WHERE NOT x = ANY(page1)),
    cardinality(page1) - cardinality(design);
  IF design IS DISTINCT FROM array_remove(page1, victim) THEN
    RAISE EXCEPTION 'design rule changed the window';
  END IF;
END $$;
