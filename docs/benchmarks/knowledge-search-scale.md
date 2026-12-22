# Knowledge search at scale

How long one Knowledge search takes as a workspace's Knowledge grows, measured through
the real read path (`searchKnowledgeEntries` and the SQL function `knowledge_entry_read`)
on a local PostgreSQL. The first part is one workspace of up to 20,000 entries; the
second, [Company-scale tiers](#company-scale-tiers), is a whole company's corpus of up to
4 million chunks shared across workspaces. Search quality is a separate question: see
[the retrieval eval](../../scripts/knowledge-retrieval-eval/README.md), which also runs
public benchmarks at up to a million passages.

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
  visible entry and published revision to join them. Migration 2079 replaced this
  scan with the GIN index: see [Keyword search after migration 2079](#keyword-search-after-migration-2079).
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

## Keyword search after migration 2079

Measured on 2026-12-20 on the same laptop as below, in ordinary use, before and after
rolling migration 2079 (one run each). Keyword mode now finds its candidates through the
GIN index on `knowledge_entry_search`, matches an entry holding any meaningful word of
the query instead of every word, and ranks by how many of the query's words an entry
holds and how rare they are among the entries the reader can see. Whether a word is
common is decided after every access check, with a bounded probe (see
[Knowledge](../knowledge.md)). The migration also turns off the index's fast-update
pending list (see below). The "after" rows are from the migration as revised in
review on 2026-12-20, with the access-checked probe.

**Quality, BEIR FiQA-2018** (57,638 passages, all 648 test queries, keyword mode, 10
results, 8 searches at once; `scripts/knowledge-retrieval-eval/beir.ts --dataset fiqa
--modes keyword`):

| Keyword search | Recall@5 | Recall@10 | nDCG@10 | MRR@10 | p50 ms | p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before (every word) | 1.5% | 1.7% | 0.016 | 0.024 | 2,448 | 4,461 |
| After (any word) | 16.1% | 21.2% | 0.162 | 0.196 | 571 | 954 |

FiQA questions are sentences ("how do I deduct business travel"); a passage rarely holds
every word, which is why requiring all of them found almost nothing. They are also full
of words like "what", "how" and "the" that nearly every passage holds. A first version
that decided which words are common from entries the reader can see by scope alone
measured p50 284 ms and p95 456 ms, but entries the reader cannot open could change its
results. One that ran the full access check on every entry holding any query word took
3,420 ms at the median, slower than before. The bounded probe checks a sample of 1,000
entries per common word and grows it only when too few of them pass.

**Latency at 100,000 chunks** (3,704 entries: long documents of about 40 chunks plus
short notes, spread over workspaces so that readers see 10% to 70% of them; the query
is a topic's two marker words; 20 samples per reader; default limit 5 with up to 3
passages):

| Reader sees | Entries visible | Before p50 | Before p95 | After p50 | After p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 70% | 2,593 | 258 ms | 283 ms | 134 ms | 175 ms |
| 30% | 1,111 | 120 ms | 137 ms | 66 ms | 87 ms |
| 19% | 704 | 85 ms | 101 ms | 48 ms | 56 ms |
| 11% | 407 | 55 ms | 67 ms | 35 ms | 41 ms |
| 10% | 370 | 57 ms | 68 ms | 31 ms | 40 ms |

With 4 searches at once for the 70% reader: p50 367 ms and 10.6 searches a second
before, 47 ms and 29.5 a second after (16 searches, so the p50 is rough).

**The pending list.** A GIN index with fast update (PostgreSQL's default) keeps newly
written rows in an unsorted pending list, up to `gin_pending_list_limit` (4 MB), until
vacuum or the limit merges it, and every index search reads the whole list. With 3 MB
pending at 100,000 chunks one keyword search took 790 ms instead of 26 ms; the first
"after" run, straight after loading, measured about 245 ms for every reader for this
reason. Migration 2079 sets `fastupdate = off` on `knowledge_entry_search_vector_idx`
and merges the list already pending. The cost moves to writes: loading the 100,000-chunk
tier took 149 s instead of 63 s in the first measurement (110 s in the last run),
about 9 ms more per keyword row (a row is a window of
up to 14,000 characters). Saving FiQA's 57,638 short passages took 286 s in the last run (354 s before the change
and 358 s after it in the first runs, on a busier laptop).

Hybrid and vector search, and keyword requests that do not ask for the new ranking, run
the same statements as before; the parity tests compare their complete responses with
the previous reader.

The FiQA eval and the tier benchmark used here are the harness from the
`test/knowledge-scale-harness` branch (pull request 9163), run locally.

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

## Company-scale tiers

`scripts/operator/bench-knowledge-scale-tiers.ts` asks whether Knowledge can hold a
large company's corpus: about 100,000 documents and 4 million chunks. It seeds tiers
of a given chunk count and measures them through the same read path as the run below,
as the restricted application role. It is how a search redesign is measured: it calls
`searchKnowledgeEntries` and nothing else, so it measures whatever that function does.

### The data

- **Shape.** Long documents of 20 to 60 chunks (40 on average) and one short note per
  two documents. A tier of 4 million chunks is about 98,800 documents and 49,400 notes;
  1 million is about 24,700 and 12,300; 100,000 is 2,469 and 1,235. Change it with
  `--document-chunks` and `--notes-per-document`.
- **Rows.** Every entry gets what a save and the indexer write: the entry, its first
  revision and publication decision, the keyword projection built by the production
  function `knowledge_index_revision`, one 3,072-dimension vector per chunk at the
  offsets `knowledgeIndexChunks` uses, and an index job marked ready. The text is
  filler words from a pool of paragraphs; a topic's two marker words open every fourth
  paragraph. Vectors are the topic's centre plus noise. With 256 topics, a topic's
  query matches about 1 entry in 256 by keyword and by meaning. Entry `n` gets topic
  `n × stride mod topics`, with a stride that shares no factor with `--topics`, so every
  topic has entries whatever the count.
- **Who sees what.** One organization: 10% of entries are organization-wide, the rest
  are in workspaces holding 60%, 20%, 9% and 1%, and one workspace holds nothing. A
  member of a workspace sees its entries plus the organization's, so the readers
  `large`, `medium`, `small`, `tiny` and `empty` see 70%, 30%, 19%, 11% and 10% of the
  tier. Each reader is a workspace member without review rights, connected as the
  restricted application role, so row-level security and the visibility helpers run
  as in the product. `--layout single` puts everything in one workspace instead.
- **Loading.** Rows are generated inside PostgreSQL with set-based statements, 500
  entries per transaction, from one reserved connection. Nothing is sent row by row.

### What it measures

- load time per phase, rows per second, and the size of each Knowledge table and its
  indexes (the difference before and after seeding, so it also works on a database
  that already holds Knowledge);
- p50, p95 and p99 of one whole search call for `keyword`, `vector` and `hybrid`, for
  each reader, with 3 passages per entry and 5 results, as the Knowledge tools ask;
- searches per second and latency with 1, 4 and 16 searches at once, for one reader
  (`--concurrency-reader`, which must be one of `--readers`);
- with `indexing`, how fast the real worker pass indexes queued jobs (below).

A search that runs longer than `--timeout-seconds` (default 120) is cancelled by
PostgreSQL and reported as timed out: the search connections open with that
`statement_timeout`, so a statement past it fails with SQLSTATE 57014. This needs no
privilege and never touches another connection; that cell stops sampling, because every later
search would time out too. A cell also stops early when `--cell-budget-seconds` is
spent, keeping at least `--min-samples`. Concurrency runs are skipped for a mode
whose single-search p50 is above `--concurrency-max-p50-ms` (default 15 s): sixteen
searches of a minute each would only measure a full CPU.

### Run it

On the disposable test PostgreSQL (Docker, or the native options under "Verification"
in `AGENTS.md`):

```sh
bun scripts/operator/bench-knowledge-scale-tiers.ts search --tiers 100k,1m \
  --out /tmp/knowledge-scale
```

Each tier writes one JSON line per measurement to standard output; `--out` also
writes `results.json` and `summary.md` into a new directory of their own under
`<out>/runs/`. A finished run then points the `<out>/latest` link at that directory,
replacing it in one rename, so `latest` always names both files of one finished run. A
run that stops early keeps what it measured in its own directory and leaves `latest`
where it was, and a run refused before it measured anything writes nothing. Options:
`--help`. Each tier gets a fresh disposable database, so its sizes and searches are that
tier's alone (the load line's `databaseVectors` shows it); on a named database the tiers
run one after another, each organization deleted before the next.

Against a staging database, give a privileged URL to seed with, the application
role's URL to search with, and the database name again. Before writing anything the
run checks that both URLs reach the same database: the privileged connection holds an
advisory lock on a random key and the application connection must see it.

```sh
bun scripts/operator/bench-knowledge-scale-tiers.ts search --tiers 1m \
  --embedding-model text-embedding-3-large \
  --database-url "$STAGING_OWNER_URL" \
  --app-database-url "$STAGING_APP_URL" \
  --confirm-write opengeni --search-path <schema> --out /tmp/knowledge-scale-staging
```

`--embedding-model` is required with `--database-url`: give the deployment's embedding
model (`OPENGENI_DOCUMENT_EMBEDDING_MODEL`, default `text-embedding-3-large`), with
`--dimensions` at its size (3,072 by default). The deployment's worker re-indexes any
ready job whose vectors were made with another model or size, so seeded vectors labelled
anything else would be re-embedded, for real money, by the deployment's provider.

It creates a new organization named `Knowledge scale benchmark` with five workspaces,
seeds it, measures, and deletes the organization at the end, also when a step fails
(`--keep` keeps it). The delete removes the index jobs, then the entries 300 at a time,
each batch its own short transaction, and then the organization row: one cascading
delete of a million-chunk organization holds that row for minutes, and staging requests
that touch it queue behind it. Each step retries a deadlock or lock timeout. The delete
takes only the id of the organization this run created, never a name. If it fails, the
error gives that id: check it is the benchmark's organization, then delete it by hand.
Removing
the 4 million tier took about 50 minutes on staging. The space the rows took is given
back to the operating system only when nothing was written after them (see
[the staging run](#staging-run-1-million-and-4-million-chunks)). The privileged role
must be able to insert into the Knowledge tables under row-level security (the seeder sets the
organization and workspace settings for each batch; the vector count after seeding and each
delete batch set the organization too, so a table owner without `BYPASSRLS` sees its rows,
and the delete stops if the batches left any entries or jobs behind). The application URL
must be the restricted application role (`opengeni_app` in the product): before seeding,
the run connects as it and refuses a superuser, a `BYPASSRLS` role, an owner of a Knowledge
table, a role for which `row_security_active` is false on any Knowledge table, or a role
that cannot find them on its search path, because such a role's searches would skip the
row-level security every product search pays for. It also refuses search connections whose
`statement_timeout` is not the timeout asked for, which happens behind a connection pooler
that drops startup settings: connect to PostgreSQL directly. Other organizations' Knowledge is in the same tables,
so on staging the table sizes are the difference the tier made, and the searches
compete with real traffic. Never point it at production.

The indexing mode refuses any database but a disposable one: the worker's claim takes
the due jobs of every organization, so on staging it would index other organizations'
entries with stand-in vectors.

### Indexing throughput

```sh
bun scripts/operator/bench-knowledge-scale-tiers.ts indexing \
  --jobs 200 --latency-ms 0,250 --passes 1,4
```

It queues `--jobs` entries (40-chunk documents, or one-chunk notes with
`--entry notes`) and runs `createKnowledgeIndexingActivities().indexKnowledge`, the
worker's real pass, until the queue is empty. The embedder is a stand-in that waits
`--latency-ms` per request and returns vectors from a pool, so the time that is left is
the worker's and the database's: claims, reads, the billing and usage gates, the
chunk append and the job's completion. It reports chunks and jobs per second, the
time spent waiting on the stand-in provider, and the rest per pass. `--passes` runs
several passes at once; production runs one (the indexing workflow has a fixed id).
`--max-chunks-per-minute` sets the pass's rate cap; the default here is none, the
production default is 256. Each run (one latency and number of passes) gets a fresh
disposable database, and stops if that database holds another organization's jobs.

### First results: one laptop run

One run on 2026-12-19, on top of commit `5804897352`, on a MacBook Pro (M3 Pro, 18 GB)
with the shared test PostgreSQL in OrbStack (12 CPUs, 8.8 GiB): PostgreSQL 16.16,
pgvector 0.8.7, `shared_buffers` 256 MB, 3,072 dimensions, 256 topics. These are
synthetic times on one laptop, not production latency. Only the 100,000 and 300,000
tiers were run. A million chunks take about 18 GB of database (below) and the laptop
had about 11 GB free, so the 1 million and 4 million tiers need a larger database,
such as staging (see "Run it").

| Tier | Entries | Chunks | Load | Chunks/s | Vector table | Keyword projection | All Knowledge tables |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 3,704 | 99,962 | 82 s | 1,219 | 1.53 GB | 0.25 GB | 1.84 GB |
| 300,000 | 11,111 | 299,990 | 429 s | 700 | 4.58 GB | 0.75 GB | 5.52 GB |

That is about 15.3 GB of vectors and 18.4 GB in all per million chunks at 3,072
dimensions, so 4 million chunks need about 74 GB before any vector index. Loading
slowed from 1,219 to 700 chunks a second as the tier outgrew memory; the rows are
written by set-based statements, so the rest is the laptop's disk.

Searches, milliseconds for one whole search call, 5 results and 3 passages per entry,
one search at a time (at 100,000: 2 warmups, then up to 20 samples within 120 s a cell;
at 300,000: 1 warmup, then at least 3 samples within 180 s a cell):

| Tier | Reader | Visible | Mode | Samples | p50 | p95 |
| ---: | --- | ---: | --- | ---: | ---: | ---: |
| 100,000 | large | 70% | keyword | 20 | 305 | 481 |
| 100,000 | large | 70% | vector | 11 | 11,440 | 18,250 |
| 100,000 | large | 70% | hybrid | 7 | 18,861 | 25,263 |
| 100,000 | medium | 30% | keyword | 20 | 99 | 109 |
| 100,000 | medium | 30% | vector | 20 | 4,177 | 8,060 |
| 100,000 | medium | 30% | hybrid | 14 | 7,737 | 16,199 |
| 100,000 | small | 19% | keyword | 20 | 113 | 151 |
| 100,000 | small | 19% | vector | 20 | 3,509 | 4,315 |
| 100,000 | small | 19% | hybrid | 15 | 7,417 | 13,458 |
| 100,000 | tiny | 11% | keyword | 20 | 88 | 147 |
| 100,000 | tiny | 11% | vector | 20 | 2,817 | 9,005 |
| 100,000 | tiny | 11% | hybrid | 18 | 6,602 | 14,894 |
| 100,000 | empty (organization only) | 10% | keyword | 20 | 118 | 619 |
| 100,000 | empty (organization only) | 10% | vector | 20 | 2,115 | 2,769 |
| 100,000 | empty (organization only) | 10% | hybrid | 20 | 2,357 | 4,017 |
| 300,000 | large | 70% | keyword | 10 | 1,712 | 2,438 |
| 300,000 | large | 70% | vector | 3 | 130,607 | 139,191 |
| 300,000 | large | 70% | hybrid | 3 | 95,985 | 159,766 |
| 300,000 | medium | 30% | keyword | 10 | 804 | 1,917 |
| 300,000 | medium | 30% | vector | 4 | 42,553 | 58,422 |

The 300,000 run stopped after these cells (the shell running it hit a time limit), and
the laptop's disk was too full to repeat it, so its other cells are missing. No search
timed out.

At once, large reader, 100,000 chunks (4 rounds of searches):

| Mode | At once | Searches/s | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| keyword | 1 | 1.49 | 259 | 1,822 |
| keyword | 4 | 9.63 | 287 | 766 |
| keyword | 16 | 17.02 | 880 | 1,257 |
| vector | 1 | 0.09 | 8,938 | 16,713 |
| vector | 4 | 0.40 | 9,817 | 10,463 |
| vector | 16 | 0.71 | 22,311 | 23,160 |

Hybrid was skipped: alone it took 18.9 s at the median, above the 15 s limit.

What this run shows:

- **Vector and hybrid time follows the chunks the reader can see, not the matches.**
  At 100,000 chunks the readers who see 70%, 30% and 10% of the tier wait 11.4, 4.2 and
  2.1 s for a vector search, 0.14 to 0.21 ms per visible chunk. Every query matches about
  1 entry in 256.
- **Past memory it grows faster than the data.** Three times the chunks made the large
  reader's vector search 11 times slower (11.4 s to 131 s): its 210,000 visible
  3,072-dimension chunks are about 3 GB, read from disk on every search. A reader who
  sees a million chunks would wait many minutes on this hardware; more memory moves the
  bend, it does not remove the cost per visible chunk.
- **Keyword search holds up better but is not flat.** 305 ms to 1.7 s for the large
  reader from 100,000 to 300,000 chunks; with 16 searches at once it served 17 a second
  at 100,000.
- **Vector search does not scale with concurrency.** 16 vector searches at once gave
  0.71 searches a second at a median of 22 s: the CPUs were the limit.

#### Indexing throughput

400 queued documents of 40 chunks each (16,000 chunks) in one workspace, at 3,072
dimensions, 4 jobs per round and 32 chunks per request:

| Stand-in provider latency | Passes at once | Rate cap | Seconds | Chunks/s | Waiting on the provider |
| ---: | ---: | --- | ---: | ---: | ---: |
| 0 ms | 1 | none | 39.3 | 407 | 0 s |
| 0 ms | 4 | none | 36.1 | 443 | 0 s |
| 250 ms | 1 | none | 237.6 | 67 | 202 s |
| 250 ms | 4 | none | 233.8 | 68 | 202 s |
| 250 ms | 1 | 256 per minute | 94.0 (10 documents) | 4.3 | 5 s |

- Without provider latency the pass stores about 400 chunks a second: the worker and
  the database, not the provider.
- Four passes at once are no faster than one. Each job's checks, its provider request
  and its writes run inside the workspace's usage lock (`withWorkspaceUsageLock` in
  `apps/worker/src/activities/knowledge-indexing.ts`), so jobs of one workspace are
  indexed one request at a time, whatever the number of passes. With 250 ms per request
  one pass and four both waited 202 s on the provider. (The summary's "other seconds per
  pass" for four passes is mostly that lock wait.)
- With the production cap of 256 chunks a minute the pass stores 4.3 chunks a second, as
  designed: 1 million chunks take about 65 hours and 4 million about 260 hours (11 days).
  Without the cap, a provider that answers a 32-chunk request in 250 ms allows about 68
  chunks a second for one workspace: about 16 hours for 4 million.

### Staging run: 1 million and 4 million chunks

These are numbers from a run on Opengeni **staging** on 2026-12-20, not production numbers.
Staging's PostgreSQL is Azure Database for PostgreSQL Flexible Server: Standard_E4ds_v5
(4 vCores, 32 GB), PostgreSQL 16.15, pgvector 0.8.2, `shared_buffers` 8 GB, 512 GB
Premium SSD (P20, 2,300 IOPS). Its schema was staging's deployed release, with
`knowledge_entry_read` and the other search functions as deployed there. The client
was a pod in the staging cluster running this branch's harness (1 million at
`76425d2d3a`, 4 million at `ba931ea77c`). The database also served staging's own traffic
and its other organizations' Knowledge during the run, which is part of the result.

Each tier was its own `Knowledge scale benchmark` organization, removed after the run,
with seeded vectors labelled `text-embedding-3-large` at 3,072 dimensions so the staging
worker left them alone. Options: `--samples 5 --warmups 1 --min-samples 2
--cell-budget-seconds 300 --timeout-seconds 120`, concurrency 1, 4 and 16 at 1 million
and 1 and 4 at 4 million, 2 rounds each.

| Tier | Entries | Chunks | Load | Chunks/s | Vector table | Keyword projection | All Knowledge tables |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000,000 | 37,037 | 999,953 | 1,095 s | 913 | 15.25 GB | 2.15 GB | 18.21 GB |
| 4,000,000 | 148,148 | 3,999,976 | 4,078 s | 981 | 60.87 GB | 8.12 GB | 72.17 GB |

Searches, milliseconds for one whole search call, 5 results and 3 passages per entry,
one search at a time. "Timed out" means a search passed 120 s and was cancelled; that
cell then stopped, so its p50 and p95 are of the searches that finished before it.

| Tier | Reader | Visible | Keyword p50 / p95 | Vector p50 / p95 | Hybrid p50 / p95 |
| ---: | --- | ---: | --- | --- | --- |
| 1,000,000 | large | 70% | 3,024 / 3,950 | timed out | timed out |
| 1,000,000 | medium | 30% | 2,008 / 2,277 | 60,609 / 68,763 | 53,708 / 103,636 |
| 1,000,000 | small | 19% | 1,015 / 1,176 | 34,359 / 63,642 | 33,893 / 35,719 |
| 1,000,000 | tiny | 11% | 710 / 768 | 25,333 / 37,110 | 37,398 / 42,508 |
| 1,000,000 | empty (organization only) | 10% | 1,089 / 1,129 | 17,129 / 26,796 | 35,109 / 48,282 |
| 4,000,000 | large | 70% | 18,141 / 51,555 | timed out | timed out |
| 4,000,000 | medium | 30% | 11,582 / 12,570 | timed out | timed out |
| 4,000,000 | small | 19% | 10,641 / 12,913 | timed out | timed out |
| 4,000,000 | tiny | 11% | 9,224 / 20,079 | 83,367 / 88,536 (2 searches, then a time-out) | 96,281 (1 search, then a time-out) |
| 4,000,000 | empty (organization only) | 10% | 3,633 / 11,270 | 74,278 / 101,685 (4 searches) | 93,053 / 107,900 (3 searches, then a time-out) |

Every keyword search finished, 5 samples a cell. At 4 million the vector and hybrid cells
of the large, medium and small readers timed out on their first search.

At once, large reader, 1 million chunks:

| Mode | At once | Searches/s | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| keyword | 1 | 0.16 | 3,034 | 9,155 |
| keyword | 4 | 0.66 | 5,932 | 6,195 |
| keyword | 16 | 0.49 | 31,956 | 33,599 |

Vector and hybrid were skipped at 1 million because a single search timed out. At
4 million every mode was skipped: the large reader's single keyword search took 18.1 s
at the median, above the 15 s limit (`--concurrency-max-p50-ms`).

What this run shows:

- **Keyword search does not hold up past a million chunks.** About 1 to 3 s at a million
  chunks, 4 to 18 s at 4 million. With 16 at once on staging the large reader's keyword
  search served fewer searches a second than with 4 at once.
- **Vector and hybrid search do not work at this scale.** At a million chunks they take
  17 to 61 s for readers who see 10% to 30%, and time out for the reader who sees 70%.
  At 4 million only the readers who see 10% to 11% (about 400,000 chunks) finish at
  all, in 74 to 108 s. As on the laptop, the time follows the chunks the reader can
  see, not the matches.
- **Loading is not the problem.** Set-based seeding wrote about 950 chunks a second on
  staging, so the 4 million tier took 68 minutes, and it needs about 18 GB of database
  per million chunks at 3,072 dimensions, before any vector index.

#### Indexing throughput at a realistic provider latency

The indexing mode refuses a shared database, so this ran on 2026-12-21 in a pod of the
staging cluster against its own disposable pgvector sidecar (PostgreSQL 16, pgvector
0.8.7, 2 CPUs), at `ba931ea77c`. It used 200 queued documents of 40 chunks each
(8,000 chunks) at 3,072 dimensions, with 4 jobs per round, 32 chunks per request, and
no rate cap. The stand-in provider waited 300 ms or 800 ms per request, about the range
of a real embedding request of 32 chunks.

| Stand-in provider latency | Passes at once | Seconds | Chunks/s | Waiting on the provider | Other seconds per pass |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 ms | 1 | 139.3 | 57.4 | 120.5 s | 18.8 |
| 300 ms | 4 | 138.9 | 57.6 | 120.5 s | 108.7 |
| 800 ms | 1 | 339.4 | 23.6 | 320.7 s | 18.7 |
| 800 ms | 4 | 340.1 | 23.5 | 320.8 s | 259.9 |

- **The provider is almost all of the time.** The 400 requests wait 120 s at 300 ms and
  321 s at 800 ms, one after another. The worker and the database add about 19 s for
  8,000 chunks.
- **More passes do not help**, for the reason found on the laptop: a workspace's jobs
  are indexed one request at a time inside its usage lock. Four passes spent the extra
  time waiting for that lock.
- **At these rates one workspace's 4 million chunks take 19 hours (300 ms) to 47 hours
  (800 ms)** without a cap. With the production cap of 256 chunks a minute it is about
  260 hours, whatever the provider's speed.

**Cleanup.** Both organizations and every row they owned are gone (no organization
named `Knowledge scale benchmark` remains). Staging database size, `pg_database_size`:

| When | Size |
| --- | ---: |
| Before the runs | 136.3 GB |
| After the 1 million tier was removed (autovacuum gave the space back) | 137.0 GB |
| After the 4 million tier was removed, autovacuum and a manual `VACUUM` | 209.8 GB |

The 1 million tier's space went back to the operating system because it sat at the end
of the table files. The 4 million tier's did not. While it was loaded, staging wrote new
Knowledge rows of its own organizations after it, at the end of
`knowledge_entry_vectors` and its TOAST table. `VACUUM` only gives back trailing empty
pages, so it removed none. About 72 GB is now free space inside the Knowledge tables:
PostgreSQL reuses it for new rows, but the files stay that size. Returning it to the
operating system needs `VACUUM FULL` or `pg_repack` on those tables, which lock or
rewrite them and were deliberately not run. When a staging run's footprint must go back
to the operating system, run the largest tier while staging writes little Knowledge,
or plan that rewrite.
