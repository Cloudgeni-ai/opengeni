# Knowledge search at scale

How long one Knowledge search takes as a workspace's Knowledge grows, measured through
the real read path (`searchKnowledgeEntries` and the SQL function `knowledge_entry_read`)
on a local PostgreSQL. Search quality is a separate question: see
[the retrieval eval](../../scripts/knowledge-retrieval-eval/README.md).

## Result

One run on 2026-12-15, at commit `1dad5859b7`. Each entry has 4 vector chunks of 3,072
dimensions. Every search returned 5 results. Times are milliseconds for one whole
search call; 30 samples after 3 warmups.

| Entries | Vector chunks | Search | p50 | p95 | Fastest | Slowest |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 5,000 | 20,000 | keyword | 234 | 452 | 165 | 678 |
| 5,000 | 20,000 | hybrid | 3,418 | 4,032 | 3,258 | 4,488 |
| 5,000 | 20,000 | vector | 1,371 | 1,666 | 1,282 | 2,104 |
| 20,000 | 80,000 | keyword | 684 | 796 | 494 | 809 |
| 20,000 | 80,000 | hybrid | 17,322 | 19,099 | 15,460 | 21,725 |
| 20,000 | 80,000 | vector | 7,755 | 11,263 | 6,663 | 12,562 |

With four times the entries, keyword search took 2.9 times as long at the median,
hybrid 5.1 times and vector 5.7 times. The vector table was 306 MB at 5,000 entries and
1,223 MB at 20,000.

These are synthetic elapsed times on one laptop, not production latency. They show the
shape of the cost: search time grows with the number of entries the reader can see,
not with the number of entries that match.

## Where the time goes

The statement inside `knowledge_entry_read` was captured with `auto_explain`, as the
restricted application role, for one search of each kind. Times below are from those
plans (`EXPLAIN ANALYZE` adds its own overhead).

| Entries | Search | Whole statement | Candidates and visibility | Best chunk per entry | Entries kept |
| ---: | --- | ---: | ---: | ---: | ---: |
| 5,000 | keyword | 164 ms | 128 ms | not run | 79 |
| 5,000 | hybrid | 2,838 ms | 236 ms | 0.501 ms × 5,000 | 79 |
| 5,000 | vector | 1,161 ms | 222 ms | 0.185 ms × 5,000 | 79 |
| 20,000 | keyword | 713 ms | 550 ms | not run | 313 |
| 20,000 | hybrid | 15,747 ms | 1,269 ms | 0.681 ms × 20,000 | 313 |
| 20,000 | vector | 7,929 ms | 1,267 ms | 0.327 ms × 20,000 | 313 |

What the plans show:

- **Hybrid and vector search have no prefilter and no vector index.** Every visible
  entry becomes a candidate. For each one, a lateral subquery reads its chunks by
  primary key, computes the cosine distance to the query vector for every chunk, and
  keeps the best chunk. That per-entry step is 86% to 88% of the hybrid statement (about
  13.6 of 15.7 seconds at 20,000 entries) and 80% to 82% of the vector statement.
  Entries that match neither the words nor the vector are dropped only after it: 19,687
  of 20,000 were computed and then removed.
- **Hybrid costs 2 to 2.4 times vector** because the same per-entry step also runs
  `to_tsvector` on each chunk's text to prefer a chunk that contains the query words,
  and a second per-entry lookup ranks the keyword projection (0.036 ms × 20,000).
- **Keyword search scans the whole keyword projection.** It filters
  `knowledge_entry_search` with `ts_rank_cd(search_vector, query) > 0` in a sequential
  scan (188 ms for 20,000 rows), not through a text-search index, and reads every
  visible entry and published revision to join them.
- **Visibility is checked for every candidate** before ranking
  (`knowledge_revisions_visible`: 145 ms for 5,000 candidates, 758 ms for 20,000). In
  keyword search the candidates are already narrowed, so it is 20 ms for 313.

The per-entry step from the 20,000-entry hybrid plan, abridged:

```text
Limit  (actual time=15742.666..15742.671 rows=6 loops=1)
  ->  Sort  (top-N heapsort)
        ->  Nested Loop Left Join  (actual time=1248.368..15741.831 rows=313 loops=1)
              Filter: (keyword rank > 0) OR (best chunk similarity >= 0.2)
              Rows Removed by Filter: 19687
              ->  Nested Loop Left Join  (actual time=1188.471..2108.708 rows=20000 loops=1)
                    ->  CTE Scan on candidates c  (rows=20000 loops=1)
                    ->  Aggregate  (actual time=0.036..0.036 rows=1 loops=20000)
                          ->  Index Scan using knowledge_entry_search_pkey on knowledge_entry_search s
              ->  Limit  (actual time=0.680..0.681 rows=1 loops=20000)
                    ->  Sort  (best chunk: keyword match first, then similarity)
                          ->  WindowAgg  (actual time=0.344..0.675 rows=4 loops=20000)
                                ->  Nested Loop  (actual time=0.019..0.048 rows=4 loops=20000)
                                      ->  Index Scan using knowledge_entry_vectors_pkey on knowledge_entry_vectors cache
                                            (actual time=0.012..0.036 rows=4 loops=20000)
                                      ->  Index Scan using knowledge_index_jobs_pkey on knowledge_index_jobs job
                                            (actual time=0.002..0.002 rows=1 loops=80000)
```

The filter and sort expressions are shortened here; the script writes the complete plans.

## What was measured

- **Machine:** Apple M3 Pro laptop (12 cores, 18 GB), macOS 15.8, in ordinary use
  during the run. PostgreSQL 16.16 with pgvector 0.8.7 in the shared test container
  (`pgvector/pgvector:0.8.7-pg16`), in a Docker VM with 12 CPUs and 8.8 GiB of memory.
  PostgreSQL settings as that container runs them: `shared_buffers` 256 MB, `work_mem`
  4 MB, `max_parallel_workers_per_gather` 2, `jit` on.
- **Data:** one workspace per size, with every entry a published workspace note in
  one of 64 topics, visible to the reader. An entry is about 4,200 characters of
  skewed filler words plus two marker words of its topic, cut into 4 chunks as the
  indexer cuts them (1,200 characters, 160 shared). Each chunk vector is its topic's
  centre plus noise of the same size, normalized: about 0.5 cosine similarity to a
  query for its topic and about 0 to any other. The keyword projection is built by the
  production function `knowledge_index_revision`.
- **Searches:** the query is the two marker words of a topic, a different topic for
  each sample, with the default limit of 5. `keyword`, `hybrid` and `vector` are the
  request's `mode`. The query vector is precomputed, so the times include no embedding
  provider call. They do include the driver round trip and decoding the response.
- **Path:** `searchKnowledgeEntries` in `packages/core`, connected as the restricted
  application role, so row-level security and the visibility helpers run as in
  production.

Limits of this measurement:

- one run, one machine, one data shape. Entries with more chunks cost more per entry;
  the per-entry time above is for 4 chunks;
- one reader who can see everything. A reader who can see fewer entries has fewer
  candidates;
- the table at 20,000 entries is larger than `shared_buffers`, so those times include
  reads from the operating system's cache. This is part of why hybrid and vector grew
  faster than the entry count;
- no concurrent searches and no concurrent writes;
- real embeddings are not uniform noise around 64 centres. That changes which entries
  are kept, not how many are computed.

## Reproduction

Use the repository's disposable real-PostgreSQL test environment (Docker, or the native
options under "Verification" in `AGENTS.md`), then run:

```sh
bun scripts/operator/bench-knowledge-search-scale.ts \
  --entries 5000,20000 --chunks 4 --samples 30 --out /tmp/knowledge-search-scale
```

It prints one JSON line per size and per measurement and writes each captured plan to
`plan-<entries>-<search>.txt` in `--out`. The run above took about 20 minutes, most of
it the 20,000-entry hybrid samples. Each size gets its own database, dropped at the end.

The timings need only PostgreSQL with pgvector. The plans are an extra that also needs
the `auto_explain` library and a superuser connection to load it; the shared test
container has both. When a plan cannot be captured, the benchmark still measures every
size. That search's plan line then has `plannedStatementMs: null`, `planFile: null` and
a `planUnavailable` reason, the reason is also printed to standard error, and no plan
file is written. The reasons are: the library is not installed on the server, the
connection's role may not load or configure it, or no statement ran for 2 ms or longer
(only possible on a very small fixture). A missing plan says nothing about the search:
the p50 and p95 lines for that size are complete without it, and only the
"Where the time goes" breakdown cannot be reproduced there.
Never point it at a production database: it creates an organization and tens of
thousands of rows.
