# Knowledge search at scale: prototype scripts

Scripts behind the measurements in
[`../knowledge-search-at-scale-2026-12.md`](../knowledge-search-at-scale-2026-12.md).
They run on a stripped-down schema, not on Opengeni's tables, and are not meant to be
run against an Opengeni database.

Run them in this order on a scratch database with pgvector 0.8.0 or later:

1. `schema.sql`: the `entries`, `vectors` and `search` tables.
2. `gen.py --entries 20000 --full-dims 3072 --out <dir>` (100,000 chunks), then load
   its files with `COPY entries FROM '<dir>/entries.tsv'` and
   `COPY vectors FROM '<dir>/vectors.bin' WITH (FORMAT binary)`.
3. `mksearch.sql`: keyword rows, the GIN index and `vacuum analyze`.
4. `builds.sql`: the projection function from `ann_v1.sql`, then the HNSW indexes,
   starting with the baseline `v_ann1024` on the stored `ann` column, then the
   expression index `v_expr1024` and the 512-dimension, binary and full-vector
   variants, with their sizes. After it, `vectors` carries all five HNSW indexes.
5. `annfn.sql` and `annfn_expr.sql`: the walkers over `v_ann1024` and `v_expr1024`.
6. `exprtest3.sql`: checks that each walk reads its own index (the `EXPLAIN` output
   must show an index scan on `v_ann1024` and on `v_expr1024`, not a sort), then
   compares their latency and the overlap of their 100-entry candidate sets.
7. `bench.ts <db> <full:0|1> <samples> <shapes,...>`: the search shapes and timings.
8. `ins.sql`: the cost of inserting into one HNSW index. It copies `vectors` into a
   table with only the primary key and a table with the primary key and the
   expression index, and inserts the same 2,000 chunks into each; it never inserts
   into `vectors` and its five indexes.

Two checks are separate and need only a scratch database:

- `ann_build_check.sql` checks that the expression index builds concurrently on
  PostgreSQL 16 and on 17 and later. Run it with `psql -v ext=public`, with
  `-v ext=ext`, and with `-v ext=Vector-Ext` (a schema name that needs quoting).
- `window_tie_check.sql` checks the search window's vector boundary when many
  entries are tied at the cut-off distance.
- `window_eligibility_check.sql` checks the search window when entries that failed
  the checks on page one become eligible before page two: a boundary admits them,
  page one's entry ids checked again do not.

## Changes after the measurements

The walkers were corrected after review, and the measurements were not repeated with
the corrected versions:

- The measured walkers tested their stop condition only after keeping a new entry, so
  with a minimum walk they returned every distinct entry met in the first `p_min`
  tuples, which could be more than `p_ke`. The measured recall figures are for "every
  entry of a 400-tuple walk, reranked exactly", and the expression-against-column
  overlap compared sets of unequal size. The walkers now collect those entries and
  return only the `p_ke` nearest, testing the stop condition on every tuple.
- `builds.sql` did not build `v_ann1024`; it was built by hand before the measured
  runs. It is now the first build.
- The `pruned_keyword` shape in `bench.ts` reads `pg_stats`, which the design no
  longer uses: see "Where word frequencies come from" in the design.
- `ann_v1` named pgvector's types and functions without their schema. PostgreSQL 17
  and later build indexes with a `pg_catalog`-only search path, where inlining that
  body fails with `type "halfvec" does not exist`. `ann_v1.sql` now writes the
  extension's schema into every reference; the measurements ran on PostgreSQL 16,
  where the old form works.
- `ins.sql` inserted into `vectors`, which after `builds.sql` carries five HNSW
  indexes, so its timings were not the cost of one index. The design's earlier write
  figures came from it and are superseded; the design now gives figures from the
  revised `ins.sql` on a 20,000 and 50,000-chunk fixture of random vectors.
- `ann_v1.sql` first read the extension's schema as `regnamespace::text` and quoted
  it again with `quote_ident`. `regnamespace::text` is already quoted when the name
  needs quoting, so a schema such as `Vector-Ext` failed. It now quotes
  `pg_namespace.nspname` once.
