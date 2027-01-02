-- The fixed window when an entry becomes eligible between pages. Run on a scratch
-- database with pgvector 0.8.0 or later; it creates its own tables.
--
-- 110 entries share one identical chunk, so all of them are at distance 0 from the
-- query, and 300 other entries are elsewhere. Before page one, 20 of the tied
-- entries are not eligible (their published revision is not the indexed one, as for
-- a pending proposal). Page one keeps k = 100: the 90 eligible tied entries and the
-- 10 nearest others, so every tied entry falls before the boundary. Then the 20
-- become eligible without touching the graph, and one kept entry becomes ineligible:
--   * the boundary rule (walk exactly page one's depth, admit (distance, entry id)
--     <= (d_K, id_K)) admits the newly eligible entries that the walk met;
--   * the identity rule (recheck page one's entry ids, admit nothing else) returns
--     page one's window minus the ineligible entry.
-- Expected output: `boundary rule admits N newly eligible` with N > 0, and
-- `identity rule admits 0 new, window shrank by 1`.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TEMP TABLE t_entries(id uuid PRIMARY KEY, published_revision_id uuid, indexed_revision_id uuid);
CREATE TEMP TABLE t_vectors(entry_id uuid, revision_id uuid, chunk_index int, ann halfvec(8),
  PRIMARY KEY (entry_id, revision_id, chunk_index));
INSERT INTO t_entries SELECT gen_random_uuid(), r, r FROM (SELECT gen_random_uuid() r FROM generate_series(1, 410)) s;
WITH numbered AS (SELECT id, indexed_revision_id, row_number() OVER (ORDER BY id) n FROM t_entries)
INSERT INTO t_vectors SELECT id, indexed_revision_id, 0,
  CASE WHEN n <= 110 THEN '[1,0,0,0,0,0,0,0]'::halfvec(8)
       ELSE l2_normalize(ARRAY[random(), random(), random(), random(), random(), random(), random(), random()]::vector)::halfvec(8) END
FROM numbered;
CREATE INDEX t_vectors_ann ON t_vectors USING hnsw (ann halfvec_cosine_ops);
ANALYZE t_vectors;
-- 20 random tied entries start ineligible: their published revision is another one.
CREATE TEMP TABLE t_pending AS
  SELECT e.id FROM t_entries e JOIN t_vectors v ON v.entry_id = e.id
  WHERE v.ann = '[1,0,0,0,0,0,0,0]'::halfvec(8) ORDER BY random() LIMIT 20;
UPDATE t_entries SET published_revision_id = gen_random_uuid() WHERE id IN (SELECT id FROM t_pending);

-- The walker of window_tie_check.sql. Page one: p_depth is null; walk until p_ke
-- eligible entries (after p_min tuples), return the p_ke first in (distance, entry
-- id) order and the depth walked. A later page under the boundary rule: walk exactly
-- p_depth tuples and return the eligible entries at or before (p_cut_d, p_cut_id).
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
    WHERE p_depth IS NULL OR (s.dist, s.e) <= (p_cut_d, p_cut_id)
    ORDER BY s.dist, s.e
    LIMIT CASE WHEN p_depth IS NULL THEN p_ke END;
END $$;

DO $$
DECLARE q halfvec(8) := '[1,0,0,0,0,0,0,0]'; page1 uuid[]; depth1 int; cut_d float8; cut_id uuid;
  boundary uuid[]; identity uuid[]; victim uuid; pending_in_page1 int;
BEGIN
  SELECT array_agg(w.entry_id ORDER BY w.d, w.entry_id), max(w.depth) INTO page1, depth1
    FROM pg_temp.ann_window(q, 100, 0, 20000) w;
  SELECT w.d, w.entry_id INTO cut_d, cut_id FROM pg_temp.ann_window(q, 100, 0, 20000) w
    ORDER BY w.d DESC, w.entry_id DESC LIMIT 1;
  SELECT count(*) INTO pending_in_page1 FROM t_pending p WHERE p.id = ANY(page1);
  RAISE NOTICE 'page one: % entries, depth %, cut-off distance %, % of the 20 ineligible entries in it',
    cardinality(page1), depth1, cut_d, pending_in_page1;
  -- Between pages: the 20 become eligible, one kept entry becomes ineligible.
  UPDATE t_entries SET published_revision_id = indexed_revision_id WHERE id IN (SELECT id FROM t_pending);
  victim := page1[50];
  UPDATE t_entries SET published_revision_id = gen_random_uuid() WHERE id = victim;
  -- Boundary rule: walk exactly depth1 tuples, admit (distance, entry id) <= (d_K, id_K).
  SELECT array_agg(w.entry_id) INTO boundary
    FROM pg_temp.ann_window(q, 100, 0, 20000, depth1, cut_d, cut_id) w;
  RAISE NOTICE 'boundary rule admits % newly eligible', (SELECT count(*) FROM unnest(boundary) x WHERE NOT x = ANY(page1));
  -- Identity rule: page one's ids, each checked again; nothing else is a candidate.
  SELECT array_agg(p.id ORDER BY p.n) INTO identity
    FROM unnest(page1) WITH ORDINALITY p(id, n)
    JOIN t_entries e ON e.id = p.id
    JOIN t_vectors v ON v.entry_id = e.id AND v.revision_id = e.published_revision_id;
  RAISE NOTICE 'identity rule admits % new, window shrank by %',
    (SELECT count(*) FROM unnest(identity) x WHERE NOT x = ANY(page1)),
    cardinality(page1) - cardinality(identity);
  IF identity IS DISTINCT FROM array_remove(page1, victim) THEN
    RAISE EXCEPTION 'identity rule changed the window';
  END IF;
END $$;
