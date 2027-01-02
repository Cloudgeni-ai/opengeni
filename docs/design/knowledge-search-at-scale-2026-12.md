<!-- docs-refs: record -->

# Knowledge search at large-company scale

Status: design and prototype, 2026-12-19, revised after each of six reviews on
2026-12-20 and 2026-12-21.
Not implemented. Nothing here changes
behaviour until the rollout migrations below land.

Target: one organization with 100,000 documents and about 4 million index chunks,
with search answering in under a second at p95, without weakening any access rule.

Read first: [Knowledge](../knowledge.md),
[the scale benchmark](../benchmarks/knowledge-search-scale.md),
[migrations: expand and contract](../migrations-expand-contract.md) and
[FORCE-RLS backfills](../force-rls-migration-backfills.md).

## Summary

Today every search scores every entry the reader can see: an exact cosine distance
for every chunk, a `to_tsvector` per chunk, and a keyword rank per entry. Its cost
grows with the visible corpus, not with what matches. The design replaces
"score everything, then cut" with "retrieve a bounded candidate set, then run
today's checks and today's score on it":

1. **Vector candidates** come from an HNSW index on a 1,024-dimension `halfvec`
   projection of the stored `text-embedding-3-large` vector (truncated and
   renormalized, which is how that model is meant to be shortened). The index is
   an expression index on the existing column, so there is no new column and no
   backfill. A small plpgsql walker reads the index in distance order with
   pgvector's iterative scan (`ef_search` 400) and keeps only hits of the query's own
   embedding model and dimensions. It counts an entry only after the entry passes
   every access, view and evidence check the search applies, and returns at most a
   fixed number of distinct entries, chosen among all those met in a walk of at
   least `ef_search` index tuples. The projection function names every pgvector
   object with its schema, so the index also builds on PostgreSQL 17 and later,
   which run `CREATE INDEX` with a `pg_catalog`-only search path.
2. **Keyword candidates** come from the GIN index that already exists on
   `knowledge_entry_search`: filter with `@@` first, rank only the matches. Keyword
   mode matches entries that contain any meaningful word of the query, not every
   word, and ranks entries that hold more, and rarer, words first
   ([Keyword matching](#keyword-matching-any-word-not-every-word)). Very common
   words are left out of the retrieval query and kept for ranking; whether a word is
   very common is decided only from entries the reader may read, after every access
   check. The hybrid keyword retriever also takes its top `k_entries` only after
   those checks, so a hidden entry never takes a candidate place.
3. **Fusion is a union**, not a new score. The candidates of both retrievers go
   through the unchanged `candidate_rows` predicates, `knowledge_revisions_visible`,
   today's `keyword/(1+keyword) + similarity` score at full 3,072 dimensions (exact
   over every chunk of every candidate in the window, computed before the page is
   cut, so order and cursor use the score that is returned), today's passage
   selection, and today's cursor. Returned entries carry the same scores, offsets
   and passages they carry today. The candidate window is fixed for the whole
   search: the first page stores the window's entries on the server, the cursor
   carries a short handle to them, and later pages score exactly those entries
   again after checking access on each, so no
   entry joins the window after the first page and none can appear above a cursor
   that has already passed it.
4. **Small readers stay exact.** An organization with few indexed chunks, a request
   with a selective filter, or a walk that runs out of budget uses the exact path,
   which is today's statement with the keyword fix. A page is never cut short by a
   budget: a walk that may have been truncated is retried once and then falls back
   to exact search. That choice is made once, on the first page, and kept for the
   whole search.
5. **Memory decides the dimension.** At 4 million chunks a `halfvec(1024)` HNSW
   index is about 10.4 GB (measured 2.6 KB per chunk). Search is fast only when the
   index is in memory; with 8 GB `shared_buffers` that needs either a server with
   enough page cache or a smaller projection (512 dimensions, about 5.5 GB; binary
   quantization about 1.7 GB; both extrapolated from measured per-chunk sizes).

Synthetic prototype numbers (1 million chunks, index cached, client wall time):
vector search p50 92 to 143 ms against 0.5 to 2.1 s today, with recall@10 0.95 to
0.995 against exact search for queries close to a document and 0.81 to 0.88 for
weak matches; hybrid p50 170 to 320 ms, and about 0.5 s for natural-language
queries full of common words (9.4 s without term pruning; the prototype pruned with
`pg_stats`, which the design no longer uses); keyword 5 to 18 ms. With
the index larger than the cache, vector search was 0.5 to 1.2 s. Details in
[Measurements](#measurements).

## Where the time goes today

`knowledge_entry_read` (plpgsql, `SECURITY DEFINER`) builds `candidate_rows`: every
entry visible to the reader with its revision for the requested view, filtered by
every request predicate and access rule. Then `allowed` runs
`knowledge_revisions_visible` on all of them, and `scored` computes, for every
candidate, a lateral `max(ts_rank_cd)` over its keyword rows and a lateral over all
of its `knowledge_entry_vectors` chunks (exact cosine at 3,072 dimensions, plus
`to_tsvector(text) @@ query` per chunk). Only then does `page` drop entries that
match neither the words nor the 0.2 similarity floor, and sort.

Keyword mode adds an `EXISTS(... ts_rank_cd(search_vector, q) > 0)` predicate to
`candidate_rows`. That predicate cannot use the GIN index
`knowledge_entry_search_vector_idx`, so it evaluates the rank for every visible entry.

The benchmark measured hybrid at 17 s for 20,000 entries and 80,000 chunks, growing
linearly, with 86% of the time in the per-entry chunk lateral.

## Keyword matching: any word, not every word

Added 2026-12-20, after the BEIR harness of the scale benchmark first ran.

**Finding.** Keyword mode requires every word of the query. It parses the query
with `websearch_to_tsquery`, whose default operator is AND, and keeps an entry only
when one of its keyword rows matches all of it. On BEIR FiQA (57,638 financial
question-answering passages, all 648 test queries, keyword mode, 10 results)
recall@10 was 1.7% and nDCG@10 0.016 (MRR@10 0.024). FiQA's queries are whole
questions, and few passages hold every word of a question. For scale, BEIR reports
nDCG@10 0.236 for BM25 on the same data. Agents often search in keyword mode, and
hybrid search falls back to it when no query embedding is available, so this is the
quality an agent gets whenever vectors are not in play.

Hybrid search already sends plain queries as an OR of their words
(`packages/core/src/domain/knowledge-search.ts`), so it does not have this problem.
Explicit keyword mode does.

**So step 1 also changes what keyword mode matches**, not only how fast it finds it:

- **Any meaningful word.** An entry is a candidate when it contains any word the query
  asks for. Exclusions keep their meaning where they stand in the query: a matching
  keyword row must satisfy the query as written with every positive word and phrase
  taken as held, so `-"staging environment"` excludes the phrase, not each of its
  words, and `release -release` finds nothing. One-character words count only when
  the query has nothing longer (`findKnowledgePassages` skips them for the same
  reason).
- **More, and rarer, words first.** The keyword score of an entry is the share of the
  query's weight that it holds: each word weighs more the fewer entries contain it (an
  inverse document frequency), and repeated occurrences add a little, with the usual
  BM25 saturation (title words count more, as the index already weights them). An
  entry that matches the whole query (every word, or a quoted phrase as written)
  ranks above every entry that does not: scores fall in two bands that never
  overlap, [0.5, 1) for a whole-query match and [0, 0.5) otherwise, so repeating a
  phrase's words cannot outrank the phrase. A phrase or an all-words match is never
  required.
- **Very common words** are left out of the retrieval query, so a question full of
  "the", "how" and "what" does not turn every entry into a candidate. They still count
  in the score, with the lowest weight. A query made only of common words retrieves the
  entries that hold all of them, which is today's behaviour for that query. A word is
  common when 1,000 or more entries the reader may read hold it, counted after every
  access check (below).
- **Excerpts for the page only.** Passage selection runs for the entries that make the
  page, not for every candidate. Those entries are chosen with the page's own score,
  order key, id and cursor, including the row that tells whether a next page exists,
  so score ties never leave an entry without its excerpt. Within an entry, the
  passage that holds more, and rarer, query words comes first.
- **Opt-in per request, and the cursor knows.** The new ranking has another score
  scale, so a cursor from the old ranking would continue at a score that means
  something else and skip results. The function applies the new matching only when
  the request asks for it (`"keywordRanking": 2`), so a binary from before the change
  keeps the old matching and its own cursors stay valid, and the ranking is part of
  the cursor's query hash, so an old cursor sent to a new binary asks for a refresh.
- **Hybrid search is unchanged:** same OR query, same scores. Its keyword fallback is
  keyword mode and so gets the new matching.

**Where word frequencies come from.** The design above proposed
`pg_stats.most_common_elems` for the common-word cut. That does not work in
production: `pg_stats` hides every row for a table whose row-level security is active
for the reader, and `knowledge_entry_read` runs as the table's owner, a non-superuser
under FORCE ROW LEVEL SECURITY. Checked with a FORCE-RLS table owned by such a role:
`pg_stats` returned the statistics to a superuser and nothing to the owner. Local and
test databases, where the owner is a superuser, would hide the problem. The function
also cannot count the organization's rows instead: a word's weight would then change
with entries the reader cannot see, which is the existence signal this design rules
out. Instead:

- **Whether a word is common, and its weight, depend only on entries the reader is
  fully allowed to see.** For each word, count the entries that hold it after every
  check that decides what the request may return: scope, the view (published or
  needs review), the decision check, the evidence-purpose default,
  `knowledge_revisions_visible` (transitive evidence, documents, Drive files) and the
  request filters. A word held by 1,000 or more of them is common. The weight is an
  inverse document frequency over the same counts with a fixed corpus size, so it
  depends on nothing else. Nothing that includes hidden entries may feed either: not
  a scope-only probe, not counts over the organization's rows, and not table-wide
  statistics such as `pg_stats` or a deployment-wide lexeme table, which carry other
  tenants' rows. Crossing the threshold changes which visible entries match, so a
  count that included hidden entries would let them change what the reader sees.
- **The first page's counts hold for the whole search.** Counting again on each page
  would let other people's writes move an unchanged entry's score across the
  cursor: with the two query words' counts going from (1, 2) to (3, 2) between
  pages, an entry already returned at 0.1707 drops to 0.1638 and can be returned
  again, and an entry can be skipped the same way. So each row of a keyword page
  returns the counts its weights came from and which words were common, the cursor
  carries them (`keywordFrozen`), and later pages score with them instead of
  counting. They are the first page's own access-checked counts, so they carry
  nothing the reader could not see on that page. A cursor whose counts do not fit
  the query's words is refused with "This search changed. Refresh the results to
  continue." Freezing was chosen over a fingerprint that asks for a refresh when
  the counts change, so ordinary writes by others do not break a search in
  progress. Step 1 implements this, with a real PostgreSQL test that pages one entry
  at a time while matching entries are added and archived between pages.
- **At most 32 words locate and rank,** the longest first (then in lexeme order).
  A request accepts a 4,096-character query, which can hold several hundred
  distinct words. Without a cap such a query would cost one index scan and probe
  per word, and its cursor, which carries two values per word, would exceed the
  2,048 characters a list request accepts for `cursor`
  (`KnowledgeEntryListRequest`, and the MCP `knowledge_search` input built from it).
  With 32 words the largest keyword cursor is 811 characters. Step 1 tests the
  longest valid query, paging three times through the public request schema.
- **Bounded.** The count may stop at the threshold: a word is common as soon as
  1,000 fully access-checked entries hold it, and a common word's weight is the
  lowest whatever its count. A word held by fewer than 1,000 entries of any kind
  is not common, with no check at all. For a word held by more, a probe runs the
  search's own candidate and access checks (the same SQL, copied from the routine)
  on the first 1,000 entries holding it, then 4,000 and so on, and stops as soon as
  1,000 pass or every entry was checked. In the usual case, where the reader can
  read most entries holding a common word, that is one batch of 1,000 per common
  word; entries the reader cannot read only make the probe check more. Step 1
  implements this, and hybrid retrieval (step 4) reuses it. A first version that
  access-checked every entry holding any query word took 3.4 s at the median on
  FiQA's natural-language questions, slower than before the change, because those
  questions are full of words like "what" and "how".
- Pinned by a real PostgreSQL test: entries holding a word that the reader cannot
  read (supporting evidence sources, proposals waiting for review) must not change
  the reader's results or scores for a query with that word.

**Measure before and after** with the harness: FiQA keyword recall@10, nDCG@10 and
MRR@10, and keyword latency at 100,000 chunks.

## Invariants this design keeps

- **Access before ranking.** Every predicate of `candidate_rows`, the decision
  check, the evidence-purpose default, `knowledge_revisions_visible` (transitive
  evidence, documents, Drive files, legacy scopes), and the request filters still
  run, unchanged, on every row that can be returned. Retrieval only narrows which
  rows they run on. Relationships still grant nothing.
- **No existence or count signal.** Search returns no counts. The retrievers run
  every access check before an entry counts toward the candidate budget, so rows in
  another workspace, another member's personal scope or another organization, and
  rows the reader may not open, never use it up. A page is never short because a
  budget ran out: the read then falls back to exact search
  (see [Visibility](#visibility-and-leaks)).
- **The result contract.** `score`, `excerpts` (`passages` 1 to 3, offsets, field,
  codec version), order, `afterScore`/`afterOrderedAt`/`afterId` cursor, the 0.2
  floor and `keyword_score > 0` eligibility are computed by the same expressions.
  What changes: a search reaches at most a bounded number of entries (the search
  window), and an entry the approximate index misses is not returned.
- **History, memory stores and indexing lifecycle.** `knowledge_entry_vectors`
  stays a rebuildable cache keyed by revision and generation. The indexer, its
  leases, billing and fair claim are untouched.

## Design

### The read pipeline

For `operation = 'list'` with non-empty `query` and `mode` `vector` or `hybrid`
(keyword mode uses only step 2b):

1. **Choose the path.** Exact if any of these holds; otherwise retrieval.
   - the request does not carry `windowVersion: 1`. Only a binary with step 4 sends
     it, in the database request as well as in the cursor's query hash, the way step
     1 gates its ranking on `keywordRanking`. A request without it runs the
     statement from before step 4, unchanged, even after the migration and after the
     index becomes valid, so an older binary never reaches the retrieval path
     ([Rolling deployment](#hybrid-fusion));
   - the ANN index is not present and valid (catalog check on `pg_index.indisvalid`,
     so the function works before, during and after the index build);
   - the query embedding's model is not one the projection covers;
   - the request carries a selective filter: `entryId`, `fileId`, `groupId`,
     `sessionId`, `reviewBatchId`, or a view other than `published` (vectors exist
     only for published revisions, so other views were keyword-only already);
   - the organization has at most `T_exact` indexed chunks (a primary-key
     index-only probe, `count(*)` over `LIMIT T_exact + 1`; 11.5 ms for 50,000 warm).
2. **Retrieve** (retrieval path).
   - **2a. Vector:** `knowledge_vector_candidates(account, view, scope filter,
     query_embedding, k_entries, budget)` walks the HNSW index in distance order and
     returns up to `k_entries` distinct `(entry_id, revision_id)` pairs. For each hit
     it first checks that the chunk's `model` is the query embedding's model and its
     `dimensions` are the query's original dimensions; a hit of another model or
     dimension (during a model or dimension change both kinds of rows exist, and the
     index admits both `text-embedding-3` models and any source dimension of at least
     1,024) is skipped before it is accepted or counted as seen, so it never takes a
     candidate place that the exact scorer would then score as zero. It then skips
     entries already seen, and keeps a hit only if the chunk's generation is the
     job's `completed_generation`, the entry is not archived, the hit's revision is
     the entry's `published_revision_id`, the request's `scope` matches, and
     `knowledge_scope_visible(e)` is true. An entry that passes those row checks is
     not yet a candidate. The walker queues it and, every 64 queued entries and at
     the end of the walk, runs the rest of what decides whether the search may
     return it: the decision check, the evidence-purpose default, the request
     filters and `knowledge_revisions_visible`, batched over the queued arrays (the
     same SQL as `candidate_rows` and `allowed`, copied from the routine the way the
     step 1 probe copies it). Only entries that pass count toward `k_entries`; the
     others are remembered as seen and never counted, so an entry the reader cannot
     read never takes a candidate place. The walker collects every eligible
     distinct entry met in the first `ef_search` tuples (the minimum walk), then
     continues only until it has `k_entries` eligible entries, testing the stop
     condition after each check batch; if the walk met more than `k_entries`, it
     returns the `k_entries` nearest by the distance of the chunk the walk found for
     each, ties broken by entry id. It stops after `budget` index tuples at most,
     so it checks at most one entry per tuple read. It reports how many tuples it
     read and whether it filled `k_entries`; it cannot report that the matches ran
     out (step 4). Only the first page of a search walks: later pages score the
     entries recorded in the cursor ([Search window](#hybrid-fusion)).
   - **2b. Keyword:** `knowledge_entry_search` filtered by
     `account_id = p_account AND search_vector @@ q_retrieval` (bitmap GIN scan),
     then every check that decides whether the search may return an entry (the
     scope and revision prefilter, the decision check, the evidence-purpose
     default, the request filters and `knowledge_revisions_visible`), then ranked
     by `ts_rank_cd`, top `k_entries`. The top `k_entries` is taken only from
     entries that passed every check, so an entry the reader cannot read never
     displaces one they can. `q_retrieval` is the request query in keyword mode. In
     hybrid mode it is the OR query with very common terms removed
     ([Keyword retrieval](#keyword-retrieval)); if every term is common, step 2b
     returns nothing and the vector retriever carries the search.

     This stays bounded because every term left in `q_retrieval` is not common for
     this reader: fewer than 1,000 eligible entries hold it. A term held by fewer than
     1,000 entries of any kind needs at most 999 checks. For a term held by more, the
     step 1 probe has already checked every entry holding it before it could call the
     term not common, and the retriever reuses those results rather than checking
     again. So beyond the probe's own work the retriever checks at most 999 entries
     per term, and ranks at most 1,000 eligible entries per term, with at most 32
     terms (the step 1 cap). The probe's cost when a reader can read only a small
     share of a word's entries is open decision 5.
3. **Authorize and score.** Run today's statement with one added predicate in
   `candidate_rows`: `e.id` is in the window (on the first page the retrievers'
   output, on later pages the ids stored for the cursor's handle). Everything after it
   is unchanged, except that the exact score over every chunk is computed for each
   candidate in the window before cursor filtering, ordering or page slicing
   ([Rerank](#vector-retrieval)). The access checks run again here on the window, and
   they alone decide what is returned; the retrievers' checks decide only which
   entries take window places.
4. **Refill or fall back, decided on the window.** On the first page, if the vector
   walk returned fewer than `k_entries` eligible entries, treat it as possibly
   truncated, not only when it reached `budget`. The walk sees only the SQL rows
   pgvector returns, not the graph visits behind them, and pgvector ends an iterative
   scan without an error at `hnsw.max_scan_tuples` or its memory limit
   (`hnsw.scan_mem_multiplier`): in a local fixture a filtered walk returned 1
   matching row with the default limit and 58 with it raised. A short walk is
   therefore not proof that the matches ran out. Repeat step 2a once with only the
   walk's limits raised: `budget` and `hnsw.max_scan_tuples` from 20,000 to 80,000
   tuples and `hnsw.scan_mem_multiplier` from 1 to 4. Everything that shapes the
   window stays as on the first attempt: the cap and the success threshold are both
   `k_entries` (100), the walk stops once it holds 100 eligible entries after the
   minimum walk, and if it met more (in the minimum walk or its last check batch) it
   keeps the 100 nearest by `(d, entry_id)`. So a retry that meets 150 or 400 eligible
   entries forms a 100-entry window, the one the first attempt would have formed with
   the higher limits. If the retry still holds fewer than 100, run the exact path. The
   keyword retriever is exact (a GIN bitmap scan returns every match), so its short
   result is proof. The decision depends on the window only, never on where the cursor
   is, and the first page records it in the cursor ([Search window](#hybrid-fusion)).
   Every later page takes the same path over the same window, runs neither retriever,
   and never retries or falls back on its own. A page is short only at the end of the
   window, or when the exact path, or exact retrievers alone, produced it.

The exact path is today's statement, unchanged: every visible entry is a candidate,
and the hybrid lateral that ranks keyword rows runs for each of them. It is not
limited to entries the GIN index matched, because `ts_rank_cd` and `@@` disagree on
exclusions. For the query `deploy -staging`, an entry whose text is `deploy staging`
does not match (`@@` is false) but ranks 0.1, since `ts_rank_cd` ignores the negated
word. Today's hybrid search returns that entry on its keyword score even at a vector
similarity below the floor, so running the lateral only for matched entries would
drop it, and would lower the score of such an entry above the floor. `@@` is used
for candidate retrieval only (step 2b), on the path that `windowVersion` gates;
there such an entry can still enter the window through the vector retriever and is
then scored by the same lateral. Changing what the exact path scores would be a
change to hybrid's results and would need its own gate and version.

### Vector retrieval

**What is indexed.** An HNSW expression index on the existing column:

```sql
-- Step 2's migration. `%1$s` is the schema the vector extension is installed in:
-- its raw name from pg_namespace, quoted once with quote_ident. (Not
-- regnamespace::text, which is already quoted when the name needs it, so quoting
-- it again names a schema whose name contains the quotes.)
DO $do$
DECLARE x text := (SELECT quote_ident(n.nspname)
                     FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
                    WHERE e.extname = 'vector');
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION knowledge_ann_v1(p_model text, p_dimensions integer,
                                     p_embedding %1$s.vector)
    RETURNS %1$s.halfvec(1024) LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $b$
      SELECT CASE WHEN p_model IN ('text-embedding-3-large','text-embedding-3-small')
        AND p_dimensions >= 1024
        THEN %1$s.l2_normalize(%1$s.subvector(p_embedding, 1, 1024))::%1$s.halfvec(1024)
      END
    $b$ $f$, x);
END $do$;
```

Step 3's migration file, in full. The runner's `parseConcurrentIndexMigration`
accepts exactly this shape: the deployment mode on line 1, the directive on line 2,
then one `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` statement with an
unqualified index name, and nothing else. It rejects the statement without
`IF NOT EXISTS`, with a comment before or after it, or with a second statement.

```sql
-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS knowledge_entry_vectors_ann ON knowledge_entry_vectors
  USING hnsw ((knowledge_ann_v1(model, dimensions, embedding)::halfvec(1024)) halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);
```

**The index statement needs pgvector on the runner's path, so step 3 changes the
runner.** The statement names two pgvector objects outside the function: the type in
the `::halfvec(1024)` cast and the operator class `halfvec_cosine_ops`. The file can
neither avoid them nor qualify them, since it cannot know the extension's schema.
The cast carries the dimension HNSW needs (below), and a domain in
`opengeni_private` over `halfvec(1024)` does not help, because `halfvec` has no
default HNSW operator class: an index with no class fails with `data type halfvec
has no default operator class for access method "hnsw"`, through a domain as well, so
the class must be named. An operator class alias in a known schema would need a
superuser. Calling the schema-qualified projection function resolves only the names
inside the function, not the cast and the class around it.

The embedded runner sets `search_path = "<schema>", "opengeni_private", "public"`.
Where pgvector is on that path, the statement resolves as written, and that holds
for every layout the runner installs: the baseline runs `CREATE EXTENSION IF NOT
EXISTS vector` in the session's first schema, and its unqualified `vector(3072)`
columns need the type on the path (a fresh embedded install with pgvector already in
`"Vector-Ext"` fails in the baseline with `type "vector" does not exist`). An
extension moved later (`ALTER EXTENSION vector SET SCHEMA`) is off the path, and
there the statement fails with `type "halfvec" does not exist`, as the review
reproduced. So step 3 ships one runner change with the file. Before a
concurrent-index statement, the runner reads the vector extension's schema from
`pg_extension`. If that schema is not already on the path (`current_schemas`), the
runner appends it, quoted with `quote_ident`, as the last entry for that one
statement. It restores the previous path in the `finally` that already restores
`lock_timeout`. Appended last, the schema never shadows a name the path already
resolves. Only concurrent-index files get it: such a file holds one index statement
and cannot create a routine, so no `SET search_path FROM CURRENT` can capture the
schema. Every other migration keeps the runner's path unchanged.

**Every pgvector name in the function is schema-qualified.** PostgreSQL 17 and later
run `CREATE INDEX`, `REINDEX`, `VACUUM` and `ANALYZE` with `search_path` set to
`pg_catalog, pg_temp`. The planner inlines a SQL function's body, and inlining
parses that body under the current search path, so an unqualified `halfvec` fails
the build with `type "halfvec" does not exist`, "SQL function during inlining". An
index expression is also evaluated by every insert, under the inserting session's
search path. Where the extension lives differs by install: the baseline creates it
in the migration session's first schema, which is `public` or an embedded install's
own schema, and an administrator may have installed it elsewhere. So the migration
reads the schema from `pg_extension` and writes it into the function. A
`SET search_path` clause on the function would also resolve the names, but it stops
the planner from inlining the function, so every index insert and every walker
tuple would pay a function call. Qualifying the names keeps the body an inlinable
expression. Arithmetic and comparison operators on `text` and `integer` come from
`pg_catalog`, which is always searched.

The function is correct as `IMMUTABLE`: `subvector`, `l2_normalize` and the cast to
`halfvec` are immutable in pgvector, the model list and dimension are constants,
and the result depends only on the arguments. It is not `STRICT`, because a strict
SQL function whose body is not strict is not inlined; a `NULL` embedding yields
`NULL`, which HNSW does not index.

Verified on 2026-12-20 with 2,000 chunks (rows of another model and rows of 512
source dimensions included), with the extension in `public`, in `ext` and in
`"Vector-Ext"` (a name that needs quoting), on PostgreSQL 16.16 and 18.6 with
pgvector 0.8.7:

- the previous, unqualified function: `CREATE INDEX CONCURRENTLY` succeeds on 16
  and fails on 18 with `type "halfvec" does not exist` during inlining;
- reading the schema as `regnamespace::text` and quoting it again, as the first
  revision of this section did: creating the function fails for `"Vector-Ext"` on
  both versions with `schema ""Vector-Ext"" does not exist`;
- the qualified function: `CREATE INDEX CONCURRENTLY` succeeds and the index is
  valid on both, also when the session's own search path is `pg_catalog` only; it
  indexes exactly the 1,543 rows of the two models with at least 1,024 source
  dimensions; inserts, `ANALYZE`, `VACUUM` and `REINDEX INDEX CONCURRENTLY` from a
  `pg_catalog`-only session succeed; and an `ORDER BY` on the expression is an
  index scan.

PostgreSQL 17 was not run separately; the search-path restriction is the same in
17 and 18. The check is `knowledge-search-at-scale-2026-12-prototype/ann_build_check.sql`,
and the prototype's own version of the function is `ann_v1.sql` beside it.

The explicit `::halfvec(1024)` in the index expression is required: HNSW needs a
typed dimension, and PostgreSQL drops a SQL function's result typmod, so without
the cast the build fails with "column does not have dimensions". The walker's
`ORDER BY` must repeat the same expression, cast included, to match the index.
`knowledge_entry_read` pins its `search_path` to its own schema, `pg_catalog` and
`pg_temp`, so step 4c's patch writes the walker's cast and distance operator with
the schema read from `pg_extension`, as the function does: `::<schema>.halfvec(1024)`
and `OPERATOR(<schema>.<=>)`. They name the same type and operator as the index,
so the planner still uses it.

Verified on 2026-12-21 through the repository's own runner: `migrate()` from main at
`cb0301bfa8`, embedded schema `og`, the shipped migrations, then step 2 and the file
above as two more files, with 60 chunks of which 40 are indexable, on PostgreSQL
16.16 and 18.6 with pgvector 0.8.7:

- pgvector where the baseline put it (`og`): both files pass with the current runner
  and with the changed one; the index is valid, holds the 40 rows, and an `ORDER BY`
  on the expression, written with qualified names from a session whose path is
  `og, pg_catalog`, is an index scan;
- pgvector moved to `"Vector-Ext"` after install: the current runner fails the file
  with `type "halfvec" does not exist`, the review's result; the changed runner
  builds a valid index over the same 40 rows, the same query is an index scan, and a
  probe file after it confirms the next file runs on the runner's own path again;
- a fresh embedded install with pgvector already in `"Vector-Ext"` fails in the
  baseline with `type "vector" does not exist`;
- `parseConcurrentIndexMigration` itself returns the file as index
  `knowledge_entry_vectors_ann` on the current schema's table, and rejects the four
  variants named above.

The prototype's `step3_ann_index.sql` is the file, and
`runner-extension-schema.diff` is the runner change.

- `text-embedding-3` vectors are trained so a prefix, renormalized, is a usable
  shorter embedding; the API's `dimensions` parameter returns exactly that. Rows of
  any other model, or shorter vectors, project to `NULL` and are not in the index;
  their searches take the exact path. The function is versioned (`_v1`): changing the
  model list or dimension is a new function and a new index, built next to the old.
- Only rows the indexer writes are indexed, which is what search reads today: the
  published, non-archived revision of each entry (the indexer waits for publication
  and deletes the vectors of obsolete revisions). Review views stay keyword-only.
- A new revision replaces old vectors the way it does now. New rows enter the HNSW
  graph on insert; the old revision's rows are deleted when its job turns obsolete,
  and the walker ignores hits whose revision is no longer `published_revision_id` or
  whose generation is not `completed_generation` (during a reindex both generations
  exist briefly). Deleted tuples leave the graph at the next vacuum.
- The walker must not project the distance: with an expression index, computing
  `knowledge_ann_v1(...) <=> q` in the select list would detoast the 12 KB source
  vector for every scanned tuple. It reads only `entry_id`, `revision_id`,
  `generation` and the access columns. Exact similarity comes later from the full
  vector, for the candidates only.
- Measured at 100,000 chunks with full 3,072-dimension vectors: the expression index
  is the same size as an index on a stored `halfvec(1024)` column (260 MB), built in
  79 s against 67 s, and a 400-tuple walk for the `ws` reader took p50 78 ms against
  64 ms (load about 4). The two graphs agreed on 87 of 100 candidate entries on
  average; neither is the reference, they are independently built approximations.

**Why an expression index and not a column.** A `halfvec(1024)` column would cost
about 8 GB more storage at 4 million chunks and a batched backfill that rewrites
every row of a 50 GB table under FORCE RLS, one organization at a time. The
expression index needs neither: `CREATE INDEX CONCURRENTLY` reads existing rows and
inserts compute the projection. The cost is that the model list lives in an
`IMMUTABLE` SQL function, so changing it needs a new index. (Open decision 1.)

**Filtering by tenant and visibility.** One global index, an in-walk scope check,
and an exact path for small readers. Considered:

- *Iterative scan with the filter in the same SQL statement.* The planner does not
  choose the HNSW scan when the statement joins `knowledge_entries` for the scope
  check: at 100,000 chunks it chose a sequential scan and a sort (365 ms) even for a
  reader who sees 100%. A plpgsql `FOR` loop over the bare ordered index scan, with
  `SET enable_seqscan = off, enable_sort = off` on that one helper, always walks the
  index and lets the loop apply any check. This is the prototype's shape.
- *Partial indexes per scope.* The reader's visible set is "organization entries
  reachable from this workspace, this workspace's entries, my personal entries",
  which no fixed partial predicate expresses, and the organization id cannot be a
  partial predicate for every organization. Not used.
- *Partitioning by organization.* Hash partitions do not isolate a large organization
  (it lands in one partition with others) and list partitions per organization are
  operational work for every new large tenant. FORCE RLS, the foreign keys and the
  function patches all multiply. Not now; reconsider only when one deployment has
  several multi-million-chunk organizations (open decision 7).
- *The small-reader problem.* In a global index a small organization's rows are
  sparse, so the walk passes many other organizations' rows: for an organization with
  1,000 chunks in a 1-million-chunk index the walk hit its tuple budget and found 53%
  of the true top 10 in 543 ms, while exact search took 3.3 ms. Hence `T_exact`, and
  the fallback for a reader who sees a small part of a large organization (the walk
  runs out of budget, and exact search over a small visible set is cheap).

**Settings** (on the helper function with `SET`, not globally):
`hnsw.iterative_scan = relaxed_order`, `hnsw.ef_search = 400`,
`hnsw.max_scan_tuples = 20000` (the default), `k_entries = 100` per retriever and
page, `budget = 20000` index tuples, and a minimum walk of `ef_search` tuples: the
walker does not stop at `k_entries` distinct entries before it has read 400 tuples.
The step 4 retry raises `budget` and `hnsw.max_scan_tuples` to 80,000 and
`hnsw.scan_mem_multiplier` to 4, and nothing else: `k_entries` stays 100 on both
attempts.
Relaxed order is fine because the candidates are rescored exactly.

Why these values. With relaxed order, pgvector returns each batch of `ef_search`
candidates as a unit, so the walk's first tuples are only as good as one batch. At
`ef_search` 100, a walk that stopped at the first 100 distinct entries found 5.1 of
the true top 10 for weak-match queries; reading 400 tuples at `ef_search` 400 found
8.6 (35 ms warm), and going to 800 or 1,000 added little (8.9). Strict order was
worse at the same depth (4.6 at `ef_search` 100, 8.1 at 400), and turning iterative
scan off is not an option because a filtered walk must continue past one batch. On
queries close to a document, `ef_search` 400 raised recall@10 from 0.95 to 0.995 for
the `all` reader at about 15 ms more (p50 107 ms against 92 ms).

**Rerank.** Candidates are rescored with the stored 3,072-dimension vector, so the
similarity a result shows is the one it shows today. One rule keeps pages
consistent: the final score of every candidate in the window is computed before any
filtering, ordering or slicing into pages, and the page order, the lookahead row
that decides `nextCursor`, and the cursor (`afterScore`, `afterOrderedAt`,
`afterId`) all use that same score and the same tie-breakers. A score computed for
the page alone cannot be used: with one entry per page, a candidate ranked 0.70 on
the walked chunks could be left behind one ranked 0.80, although its exact score is
0.90; page two would then resume after 0.80 and never return it.

The final score is the exact score over every chunk of the entry, as today. It
depends only on the entry and the query, not on the walk, so it is the same on every
page, and an entry keeps its place across pages within the fixed window (see Search
window). Its cost: with about 40 chunks per document at
100,000 documents, scoring every chunk of 100 candidates means about 4,000 detoasts
of 12 KB (48 MB) per search, and those TOAST pages are cold. In the prototype the
first pass over a set of queries took 195 to 437 ms and the second pass 92 to 122
ms, the difference being TOAST reads for the rerank. The walk bounds which entries
enter the window: the walker's own choice among the entries of the minimum walk
reads at most about 200 chunk vectors (one hit per entry, nearest first), and only
the `k_entries` it keeps are scored in full. (Open decision 12: a cheaper final
score from the walked chunks only would be consistent too, but a result could then
show a lower similarity than exact search gives it.)

### Keyword retrieval

- On the bounded retrieval path, use the existing GIN index to find keyword
  candidates with `search_vector @@ q_retrieval` (a bitmap scan), then rank the
  authorized matches. The prototype measured 1.3 to 3 ms at 100,000 chunks for this
  keyword retrieval shape, against 86 to 193 ms for the rank-first keyword shape.
  This predicate does not apply to the shared `candidate_rows` or to exact hybrid
  scoring. `@@` respects negation, which a rank above zero does not: for
  `deploy -staging` the keyword retriever does not return an entry reading
  `deploy staging`, but such an entry can still enter the window through the vector
  retriever, and the exact path returns it as today
  ([The read pipeline](#the-read-pipeline)). Keyword mode without
  `"keywordRanking": 2` keeps its rank-above-zero predicate, as step 1 shipped it.
- **Common terms are the remaining cost.** The hybrid path sends every query word as
  an OR (`packages/core/src/domain/knowledge-search.ts`), and the `simple`
  configuration has no stopwords, so a natural-language query matches nearly every
  entry and ranks all of them: 1.2 to 5.7 s at 200,000 entries even with GIN, and
  9.4 s for the whole hybrid search. For candidate retrieval only, drop the terms
  that are common for this reader, decided by the same bounded, fully
  access-checked count as keyword mode
  ([Keyword matching](#keyword-matching-any-word-not-every-word)). Scores still use
  the full query, so a returned entry's keyword score is unchanged. `ts_rank_cd` has
  no inverse document frequency, so the dropped terms added little to ranking
  anyway. The prototype measured pruning with `pg_stats` `most_common_elems` above
  2% frequency instead (keyword retrieval 12 to 18 ms, hybrid about 0.5 s, with 0.89
  to 0.99 of the unpruned top 10 kept). That source is ruled out: the definer cannot
  read it under FORCE RLS, and it counts other tenants' rows. The bounded probe's
  cost (up to 1,000 authorized entries per common word) is not measured yet.
- Explicit keyword mode no longer keeps the exact query: see
  [Keyword matching](#keyword-matching-any-word-not-every-word). A keyword-mode query
  of only very common words still ranks every entry that holds all of them (about 1.3
  to 1.5 s at 200,000 matching entries). That is rare; watch it in
  `opengeni_knowledge_search_duration_seconds{mode="keyword"}` before doing more.
- **Prefix matching.** `websearch_to_tsquery` has no prefix syntax. GIN serves
  `to_tsquery('simple', 'deploy:*')` efficiently, so a later change can add prefix
  matching for the last query term in hybrid retrieval only, behind the same
  candidate role (it widens candidates, not scores). Not part of this design's
  first step; it needs the quality harness to show it helps.

### Hybrid fusion

Union, then today's score. Reciprocal rank fusion (RRF) was considered and not used
for the score:

- `score` is part of the result and the cursor resumes from `afterScore`. An RRF score
  depends on the other candidates of the same request, so it is not stable across
  pages, and it would change every returned score.
- Today's `keyword/(1+keyword) + similarity` ranks the union exactly. On the
  synthetic corpus the union of the top 100 vector entries and the top 200 keyword
  entries returned the same top 10 as scoring every entry (recall@10 1.0 at 100,000
  chunks).
- An entry with a weak keyword rank and a weak similarity whose sum is high could be
  in neither list. Raising `k_entries` lowers that risk; the quality harness should
  measure it on real data. RRF remains an option for choosing candidates (not for the
  score) if it does.

**Search window.** A retrieval search pages through one fixed window: at most
`k_entries` (100) eligible entries from each retriever, so at most 200 in all. The
largest page is 50 results plus the lookahead row, so a page always fits. After the
window, `nextCursor` is `null`. Listing every entry is a listing (no `query`), which
keeps its current path.

A window that grows with the page is not safe, and this design does not use one.
Take a page size of 40, so a growing window would be 100 entries on page one and
162 on page two, and a static corpus where the entry at retrieval rank 101 has the
highest final score. On page two it enters the window above page one's cursor, and
it can never be returned. Both pages are full, so no refill runs. Stable scores do
not help when the candidate set changes.

The window is fixed on the first page and stored on the server, and the cursor
carries a handle to it. Page one ranks each retriever's candidates by a total
order, so which entries make the `k_entries` is never decided by a tie:

- the **vector order** is `(d, entry_id)`, where `d` is the projected distance of
  the first chunk of the entry in walk order. Many entries can share a distance
  (entries that reuse an identical chunk are all at the same distance from any
  query), so the distance alone does not decide;
- the **keyword order** is `(ts_rank_cd descending, entry_id)`.

Besides today's `afterScore`, `afterOrderedAt`, `afterId` and query hash, the cursor
records:

- the **path**: exact, retrieval, or retrieval after the step 4 retry;
- on a retrieval path, the **window handle**: the random id of the row that holds
  the window (below).

When a retrieval search's first page has a next page, the same call of
`knowledge_entry_read` inserts one row into
`opengeni_private.knowledge_search_windows`: a random `id` (the handle), the data
schema, `account_id`, `workspace_id`, a digest of the reader (the
`p_actor` the read runs as), the cursor's query hash (the binary passes it with the
request), the path, the ids of the eligible entries page one chose (at most 200, a
`CHECK` on the array) and `expires_at` 24 hours later. The row is written once and
never updated. A later page on a retrieval path reads the row with all of `id`,
account, workspace, reader digest and query hash equal to its own, and not expired,
and runs neither retriever. It puts the stored ids into `candidate_rows` in place of
the retrievers' output, runs every access, view, evidence and filter check on them
again, computes the exact final score of each that passes, and resumes after the
cursor. A later page's window is therefore page one's
window minus the entries that have become ineligible, and nothing else. An entry
edited between pages is scored on its current revision, as in today's exact search.

**A paid search stores no window.** Opengeni does not continue a paid semantic
search: core refuses a paid request that carries a cursor with
`pagination_unavailable` before calling the database, because every page would
embed and charge the query again (`packages/core/src/domain/knowledge-search.ts:168`
on main at `cb0301bfa8`). This design keeps that billing rule. For a paid request,
core passes `windowStore: false` in the database request. Core sets it and never
takes it from the caller, whose list request is strict. The first page runs the same
bounded retrieval and ranking but writes no row and puts no handle in its cursor.
The response is otherwise unchanged: today's paid first page returns a `nextCursor`
that core refuses, and it still does. A handle-less retrieval cursor that does reach
the database (the workspace stopped paying for embeddings between pages) answers
"This search changed. Refresh the results to continue." Continuing paid searches
would need a durable query-vector cache so that later pages charge nothing. That is
a billing change outside this design.

**Why the ids, and not a boundary.** An earlier revision of this design recorded
boundaries: the number of index tuples the first walk read, the `(d_K, id_K)` of its
last kept entry, the keyword retriever's `(r_K, id_K)` and the dropped terms. Later
pages re-ran both retrievers within them. A boundary cannot tell an entry that was in
page one's window from one that was not eligible then. An entry the walk met within
the depth, or a keyword match before `(r_K, id_K)`, that failed the access or view
checks on page one (a proposal waiting for review, a document the reader could not
open, an archived entry) and passes them later (approved, shared, restored) joins
the window on the next page. If its final score is above the cursor it is never
returned; if below, it is returned although page one's window did not hold it. The
prototype's `window_eligibility_check.sql` shows this: 20 entries tied at distance 0
start ineligible, page one keeps 100 entries, then the 20 become eligible and one
kept entry becomes ineligible. Over 5 runs each on PostgreSQL 16.16 and 18.6:

- the boundary rule (fixed depth, `(d, entry_id)` cut-off) admitted all 20 in 9 of
  10 runs (in the tenth, the walk had not met them);
- the ids, each checked again, returned page one's window minus the changed entry
  in all 10.

A boundary plus a record of which met entries were eligible would also work, but
that record is as large as the walk, not the window, and it would carry entries the
reader cannot read.

Asking for a refresh when the window changes was rejected too. A digest of the
window cannot tell an entry leaving it (archived or hidden, harmless) from one
joining it, so any such write by anyone would break every multi-page search whose
window held the entry. Step 1 freezes its word counts for the same reason.

**Why on the server, and not in the cursor.** The ids do not fit in a cursor. A
list request accepts at most 2,048 characters of `cursor` (`KnowledgeEntryListRequest`
in `packages/contracts/src/knowledge-entries.ts`, and the MCP `knowledge_search`
input that extends it). Today's cursor is base64url of its JSON, 294 characters with
every field present. 99 ids packed as 16 bytes are already 2,112 characters of
base64url; inside the cursor's JSON, encoded again, a window of 199 ids (page size
one) makes a cursor of 5,982 characters. The alternatives were:

- **A smaller window.** About 60 ids fit under 2,048 characters in today's cursor
  format, and about 90 in a new binary one. That is 30 to 45 per retriever in hybrid
  search, where the prototype's quality figures are for 100 per retriever.
- **Fingerprints with a refresh on mismatch.** 200 fingerprints of 4 bytes fit, but
  a later page must find the entries again by re-walking the index, and any change
  to the graph between pages loses an entry or asks for a refresh, which ordinary
  writes would trigger.
- **Raising the request limit.** Widening an input limit is additive, but an API
  replica still on the old limit would reject the long cursor with a validation
  error, not a refresh, and every page would put about 6 KB of cursor in an agent's
  context.

With the handle, the largest retrieval cursor is 400 characters (today's fields, the
handle and the path), and the largest keyword cursor 811 (step 1, 32 words), both
far under 2,048 whatever the page size and window. The window stays exact, ordinary
writes by others do not break a search in progress, and an agent's context carries
about as much cursor as today (294 characters).

**The window table.** `opengeni_private.knowledge_search_windows` follows the
private maintenance-table pattern of `opengeni_private.sandbox_archive_retirements`
(migration 2036): an owner-only table in the private schema, rows tagged with their
`data_schema`, no foreign keys, and no privileges for the runtime role. Only two
`SECURITY DEFINER` routines owned by the migration owner touch it:

- `knowledge_entry_read`, already a definer, inserts a window on page one and reads
  it on later pages;
- `opengeni_private.prune_knowledge_search_windows_v1(p_limit integer)`, with a
  pinned `search_path` like the 2036 routines, deletes expired windows and returns
  how many it deleted.

Each point the design has to hold:

- **Privileges.** `REVOKE ALL ... FROM PUBLIC` on the table and on the prune routine.
  The runtime role cannot select, insert, update or delete the table, and calls only
  the two routines. Opengeni has one runtime role (`opengeni_app`) for the API and the
  workers, so the prune routine cannot be granted to the workers alone. It does not
  need to be: it takes only a batch size, deletes only expired rows of its own data
  schema, and returns a count, so any caller can only do what the sweep does.
- **No row-level security, and why that is safe.** Row-level security on this table
  would hide every row from an owner without `BYPASSRLS` unless the routine set an
  account scope, so a sweep across accounts would delete nothing (the review's
  fixture showed exactly that). The 2036 ledger has no row-level security for the
  same reason. Tenant isolation is instead the definer's own predicate: a later page
  reads a row only when the handle, data schema, account, workspace, reader digest
  and query hash all equal its own and the row has not expired. The runtime role
  cannot reach the table any other way. A cursor sent by another reader, in another
  workspace or account, or for another query finds no row and gets "This search
  changed. Refresh the results to continue.", the same answer as an expired or
  unknown handle. The handle is 128 random bits and names no entry. An agent's
  reader names its turn attempt, so, as with today's query hash, a recovered attempt
  starts its search again.
- **Expiry.** `expires_at` is 24 hours after page one, and a later page compares it
  with the statement time; after that the search asks for a refresh.
- **Cleanup, off the request path.** No search deletes anything. The control worker
  calls the prune routine on a timer (every 10 minutes, again at once while a call
  deletes a full batch). Each call deletes at most `least(greatest(p_limit, 1),
  10000)` rows, chosen with `expires_at < now() ORDER BY expires_at LIMIT n FOR
  UPDATE SKIP LOCKED` over an index on `(data_schema, expires_at)`, so two sweeps
  never wait on each other. Nothing outlives 24 hours plus one sweep interval once
  the sweep runs, and no window is written before every control worker sweeps
  (rollout, step 4).
- **Lock order.** A first page inserts a row with a fresh random key, which no other
  transaction can hold; a later page reads with a plain `SELECT`, which takes no row
  lock. The sweep locks only expired rows and skips any locked one. So a search never
  waits on cleanup or on another search, and the sweep never waits on either. No
  foreign keys means no `FOR KEY SHARE` on workspace or account rows, and the table
  takes no advisory fence, so it adds nothing to the workspace lock order.
- **Account and workspace deletion.** Without foreign keys, deleting a workspace or
  an account never touches or waits on this table. Its windows are already unusable:
  a later page needs that workspace's context, and every stored id is checked again
  against the entries, which are gone. The sweep removes them within 24 hours plus
  one interval. A window holds entry ids only, never content.
- **Size.** A row is about 3.3 KB at 200 ids and is written only for a retrieval
  search whose first page has more results, never for the exact path, keyword mode,
  a paid search or a single-page result. 100,000 such searches a day hold about 330 MB at most.

The cases this has to handle:

- **The reproduction above.** The entry at rank 101 is not among page one's ids, so
  no later page returns it. The pages return the 100 entries of the window in
  final-score order with no gap and no repeat.
- **An entry of the window is archived or hidden between pages.** It fails the
  checks on the next page and disappears, as it would from today's exact search, and
  nothing takes its place.
- **An entry becomes eligible between pages** (approved, shared, restored). It is
  not among page one's ids, so it never joins the window, wherever its score falls.
  Today's exact search behaves the same way for such an entry above the cursor.
- **Tied distances at the boundary.** Page one breaks ties by entry id, and later
  pages do not walk, so a tie cannot admit anything. The prototype's
  `window_tie_check.sql` shows why a re-walk with a boundary was rejected: 110
  entries share an identical chunk, page one keeps 100, and one kept entry's
  published revision changes. Over 5 runs each on PostgreSQL 16.16 and 18.6, a
  distance-only boundary re-walked to `k_entries` admitted an entry from outside
  page one's window in 9 of 10 runs, and so did `(d, entry_id)` with a re-walk.
- **Refill and exact fallback.** Step 4 decides on the window, on the first page,
  and the path is in the cursor. A later page never switches path. Since later
  pages do not read the index, a search continues over its recorded window even if
  the index was dropped or the operator setting now forces the exact path; only new
  searches take the exact path. A cursor from the exact path stays on the exact path,
  which pages over every eligible entry as today.
- **Word counts change between pages.** Hybrid's keyword score is `ts_rank_cd`,
  which uses no counts, and later pages do not retrieve, so the dropped terms matter
  only on page one. Keyword mode's weights use counts, and step 1 freezes them in the
  cursor.

The approximate index no longer affects later pages. Writes that change the HNSW
graph between pages (inserts, or a vacuum that repairs neighbours) cannot add an
entry to a search in progress, because later pages do not walk. What the index still
decides is which entries page one's window holds: the recall figures for weak
matches, and open decision 13 for hidden rows. Later pages follow the stored
window, not the deployment's current `k_entries`, and a change to `k_entries`, the
walk parameters or the window table's format also bumps the window version below.
(Open decision 3, now settled.)

**Rolling deployment.** A binary must never continue a cursor whose window it
cannot honour. The design therefore has no tolerant reader that accepts and ignores
`window`. A binary from before step 4 that accepted a retrieval cursor and ignored
its window would page the whole exact corpus from the retrieval page's `afterScore`.
For a retrieval window `[A = 0.90, B = 0.70]` and an exact-only `C = 0.80`, page two
would return `C` instead of `B`, and the old binary's next cursor would drop the
window. Instead, the cursor is versioned in both directions:

- The retrieval protocol version (`windowVersion: 1`, which also names the walk
  parameters, the retry limits and the window rules above) goes into the cursor's
  query hash for every vector or hybrid request with a query, as step 1 does with
  `keywordRanking`. This applies whichever path the first page took. A binary without
  step 4 computes the hash without it, so every cursor from either side fails the hash
  comparison on the other.
- Today's v3 parser is strict and answers an unknown field with the same error, so
  a cursor carrying a window handle is refused by an older binary even before the
  hash is compared.
- The database takes the retrieval path only for a request that carries
  `windowVersion: 1` in the request itself. The function is patched while older
  binaries still serve, and the index can become valid during the same rollout.
  Without this gate an older binary's requests would take the retrieval path from
  then on, and its cursors, which record no window, would continue over a different
  candidate set. With it, a request without the field runs the statement from before
  step 4, unchanged, as step 1 does for requests without `keywordRanking`: an older
  binary gets exactly today's results on every page, before and after the patch and
  the index build.

Both cases answer "This search changed. Refresh the results to continue." The
search restarts on whichever binary serves the next request and pages on that
binary's own semantics. No search continues across the change. During the rollout a
multi-page search can be asked to refresh once, as with step 1. Any later change to
the walk parameters, the retry limits, the window size or the window table bumps
`windowVersion`.

### Visibility and leaks

- The walker evaluates `knowledge_scope_visible(e)` on each hit before counting it.
  That function is the whole row-level scope rule (organization, workspace, personal,
  legacy scopes, validity window, reach and personal-workspace rules), so rows the
  reader cannot see by scope never take a candidate place. Organization isolation
  additionally holds because the walk filters `account_id = p_account` and the table
  is FORCE RLS on `opengeni.account_id`.
- Rows that pass scope but fail a deeper check (no published decision, evidence purpose
  hidden by default, transitive evidence the reader cannot open, a document or Drive
  file they cannot read) never take candidate places either. Both retrievers count an
  entry toward `k_entries` only after every check that decides whether the search
  may return it (steps 2a and 2b), so with the same eligible entries the window, and
  therefore every full page, is the same whether such hidden rows exist or not. A
  keyword cap taken before those checks would let hidden rows push readable entries
  out of the window, and a full page with a lookahead row would not refill. The
  request filters that are not access rules (`kind`, `createdSince`, evidence
  inclusion) are part of the same checks, so they do not take places either.
- What hidden rows can still affect, and this design accepts as every shared index
  does:
  - **Timing.** A search near many hidden entries checks more of them and takes
    longer.
  - **The HNSW walk.** Hidden rows are in the shared graph. They change which
    neighbours a walk passes through, and they use up walk tuples, so they can
    change which eligible entries an approximate walk finds, or tip a walk into the
    step 4 retry or the exact path.

  Neither the exact path nor the keyword retriever has this effect: the exact
  path's result is exactly today's, and a GIN scan finds every match. Whether the
  remaining graph effect is acceptable for full pages is for the Knowledge access
  owner to confirm before step 4 ships (open decision 13).
- Which words are common, in keyword mode and in hybrid pruning, comes only from
  entries that passed every check above, never from entries that passed scope alone
  or from table statistics. Timing noise is accepted; a change in which visible
  entries match is not.
- **Stored windows.** A window holds only entries that passed every check on page
  one, so it names nothing the reader could not read then, and only that reader,
  in that workspace and for that query, can use it (see Search window). A later
  page treats the ids as candidates only: every check runs again, and an id the
  reader can no longer read is dropped exactly like one that does not exist. A
  cursor carries only the random handle, so a tampered cursor can at most miss the
  row and ask for a refresh.
- Counts: search returns none. `knowledge_prepare_save` reports `complete: false` for
  large catalogs from listing, not from search; unchanged.

### Storage and memory at 4 million chunks

Besides the table below, `opengeni_private.knowledge_search_windows` holds about
3.3 KB per multi-page retrieval search for at most a day and one sweep interval.

| Object | Per chunk | 4M chunks | Note |
| --- | ---: | ---: | --- |
| `embedding vector(3072)`, float4 (existing, TOAST) | 12.3 KB | 49 GB | read only for candidates |
| HNSW, `halfvec(1024)`, m=16 | 2.6 KB | 10.4 GB | measured 2,604 MB at 1M, 260 MB at 100k |
| HNSW, `halfvec(512)` | 1.37 KB | 5.5 GB | measured 130 MB at 100k, built in 48 s |
| HNSW, `bit(1024)` binary quantization | 0.43 KB | 1.7 GB | measured 41 MB at 100k, built in 25 s; needs a larger rerank window |
| HNSW, `halfvec(3072)` (no projection) | 8.2 KB | 33 GB | measured 781 MB at 100k |
| `halfvec(1024)` column, if chosen instead | 2.1 KB | 8.2 GB | not proposed |

Index sizes at 100,000 chunks scale linearly to 1 million (260 MB to 2,604 MB for the
same index), so the 4-million column extrapolates from them.

- **Search needs the index in memory.** At 1 million chunks with the 2.6 GB index
  larger than 2 GB `shared_buffers`, a 100-hit walk took 255 ms with 2,059 buffer
  reads cold and 5.8 ms warm; with the index prewarmed in 3.8 GB `shared_buffers`,
  vector search p50 fell from 539 ms to 92 ms. With 8 GB `shared_buffers`, a 10.4 GB
  index is served partly from the operating system's page cache. That works if the
  server's RAM leaves room for it (the usual 25% rule would make it 32 GB), and fails
  slowly (random reads from disk) if not.
- **Recommendation:** keep `halfvec(1024)` while the deployment's total indexed
  chunks keep the index under about half of RAM; move to `halfvec(512)` (a new `_v2`
  function and index, built next to the old one) before that. The index is global to
  the deployment, so this is about all organizations together. Quality loss from
  truncation must come from real embeddings (open decision 2).
- **Build.** The prototype built 1 million `halfvec(1024)` rows in 11 min 19 s with two
  parallel workers and 3 GB `maintenance_work_mem`, on a loaded laptop. HNSW builds
  fast only while the graph fits in `maintenance_work_mem`; production has 325 MB,
  which holds about 125,000 chunks of this index. Past that pgvector keeps building on
  disk, much more slowly. Measured on the 3,072-dimension variant at 100,000 chunks:
  145 s with 2 GB, 252 s with 325 MB, where pgvector reported that the graph stopped
  fitting after 49,309 tuples. That is 1.7 times slower with only half the graph out of
  memory; at 4 million chunks nearly all of it would be. The build
  session needs `maintenance_work_mem` at or above the index size (about 11 GB for
  4 million chunks at 1,024 dimensions, 6 GB at 512), set for that connection only
  (open decision 10). An expression index build also reads every 12 KB source vector
  once (about 50 GB of TOAST at 4 million chunks).
- **Writes.** Each new chunk is inserted into the graph. Measured with one index at
  a time (`ins.sql` in the prototype): the same 2,000 new 3,072-dimension chunks were
  inserted into a copy of the table with only its primary key, and into a copy with
  the primary key and the design's expression index and nothing else, the index
  cached, on PostgreSQL 16.16 with pgvector 0.8.7, load about 3, twice each:

  | Chunks already in the graph | Primary key only | With the expression index | Per chunk, index added |
  | ---: | ---: | ---: | ---: |
  | 20,000 (52 MB index) | 59 to 72 ms | 1,878 to 1,972 ms | about 0.95 ms |
  | 50,000 (130 MB index) | 61 to 99 ms | 2,462 to 2,793 ms | about 1.25 ms |

  The vectors are uniform random, which has no cluster structure, and the laptop
  limit kept the graph at 50,000 chunks. The cost per insert grows with the graph,
  and production's 4-million-chunk graph was not measured. At the default indexer
  rate of 256 chunks a minute, even 20 ms a chunk would be 5 s of one core a minute,
  so graph inserts are not the limit; a 4-million-chunk import is limited by
  embedding throughput (about 11 days at the default rate). For a bulk import,
  building the index after the import is faster than inserting into it.

  The earlier figures here (34 s for 2,000 chunks at 1 million rows with the index
  cached, 17 ms a chunk, 137 s cold, and 19 core-hours for a 4-million-chunk import)
  are superseded. They inserted into the prototype's `vectors` table, which after
  `builds.sql` carries up to five HNSW indexes, and which indexes were present was
  not recorded, so they overstate the cost of the one proposed index by an unknown
  factor.
- **Deletes and vacuum.** Deletes are cheap, but vacuuming an
  HNSW index scans the whole index and repairs neighbours, so republishing churn on
  large documents makes each autovacuum of `knowledge_entry_vectors` a full pass over
  10 GB. Tune that table's autovacuum to run less often on large tables
  (`autovacuum_vacuum_scale_factor`), not more.
- **Space after a large removal.** PostgreSQL reuses the space of deleted chunks for
  new ones but does not return it to disk, so the table stays at its peak size after
  a large corpus is removed (an organization leaves, or every chunk is embedded again
  with a new model). Ordinary editing does not cause this. Measured on staging on
  2026-12-30: after the large-corpus benchmark rows had been deleted,
  `knowledge_entry_vectors` still took 57 GB (51 GB of it TOAST) for 24,319 live
  chunks, with no dead rows left after 34 autovacuum runs. The HNSW index does not
  shrink after deletes either. The operator steps after such a removal:
  - With little live data left, `VACUUM (FULL, ANALYZE)` on the table, in a
    maintenance window. It holds an exclusive lock on the table for the whole
    rewrite, which blocks every reader and writer of it, and rebuilds every index
    on it, the HNSW index included. Allow for a scan of the whole old heap (its
    empty pages too) as well as copying the live data and rebuilding the indexes,
    and check that the disk has room for the replacement. `lock_timeout` bounds
    only the wait for the lock, so the statement does not queue behind a long
    transaction; it does not bound the rewrite. The staging run is one
    observation, not a budget: 18 s with a 5.1 GB old heap, 24,319 live chunks,
    only the primary-key index and no other session on the table; it left 371 MB.
  - With a large live table and heap or TOAST bloat, a full-table online rewrite
    (`pg_repack`). It builds replacement indexes itself, the HNSW index among them,
    so give that session the `maintenance_work_mem` of the index's first build and
    do not reindex afterwards. Check free disk for the replacement and for the
    writes that arrive meanwhile. Run it with `--no-kill-backend` and a bounded
    `--wait-timeout`: by default it cancels and then terminates sessions that hold
    a conflicting lock, which here are other requests using the shared table. It
    still takes short exclusive locks at the start and at the swap, and under
    contention it can skip the table, so confirm the new size before reporting the
    space as reclaimed. Not tried here. `pg_repack` copies rows with ordinary SQL,
    so on this FORCE-RLS table it must run as a role that bypasses row security,
    or it would copy no rows; prove it on a copy first.
  - When only the HNSW index needs to shrink, `REINDEX INDEX CONCURRENTLY` on it
    alone, with the `maintenance_work_mem` of its first build and free disk for the
    second copy.
  - Load tests go in their own database, dropped afterwards. Dropping a database
    returns its space at once; deleting test rows from the shared table does not.

### Self-hosted deployments

- Needed: pgvector 0.7.0 for `halfvec`, `subvector` and `l2_normalize`, and 0.8.0 for
  iterative scans. Production and staging run 0.8.2; local development uses
  `pgvector/pgvector:pg18-bookworm`, which is newer. Customer-run PostgreSQL may be
  older.
- Without 0.8.0 the walk is still correct (an HNSW scan without iterative mode ends
  after `ef_search` tuples, the walker sees the scan end early and falls back to
  exact), but it is wasted work, so the search function should take the exact path
  when the index is absent, and the index should not exist on older versions.
- A `-- opengeni:concurrent-index` migration is a single `CREATE INDEX CONCURRENTLY`
  and cannot be conditional. Recommendation: add an optional capability guard to the
  concurrent-index directive (for example `requires-extension=vector>=0.8.0`) that
  records the migration as skipped with a receipt when the guard fails, plus an
  operator command to build it after upgrading pgvector. The alternative is to make
  pgvector 0.8.0 a hard requirement and fail the upgrade with a clear message
  (open decision 6).

### Rollout

Each step is rolling and leaves both the previous and the next binary correct,
because the function's signature and result contract do not change.

1. **Keyword uses GIN and matches any word** (rolling function patch, the anchored
   `pg_get_functiondef` replace pattern of migration 2035). Replace the keyword-mode
   `EXISTS(ts_rank_cd > 0)` with candidates from a GIN `@@` scan of the retrieval
   query, rank them as described in
   [Keyword matching](#keyword-matching-any-word-not-every-word), and select passages
   for the page only. The new matching applies only to requests that send
   `"keywordRanking": 2`, and that value is part of the cursor's query hash, so
   binaries on either side of the rollout keep consistent pages. Common words are counted after every access
   check, on the first page only: the cursor carries those counts, and later pages
   score with them. At most the 32 longest words locate and rank, so the longest valid
   query still pages. Hybrid's statement and scores stay as they are. No schema
   change. Independent of everything below and the largest win for keyword mode.
2. **Projection function** (rolling, `deployment-mode: rolling`; creating a function
   puts it in the maintenance span of the phase runner, which is fine for a rolling
   release). `CREATE FUNCTION knowledge_ann_v1 ... IMMUTABLE`, generated with the
   vector extension's schema (`pg_namespace.nspname`, quoted once) written into
   every pgvector reference (see [Vector retrieval](#vector-retrieval)), owned like
   the other Knowledge functions, no grants to the application role (only the
   `SECURITY DEFINER` read calls it). Guarded on pgvector 0.8.0 per open decision 6.
   Its test builds the index concurrently on PostgreSQL 16 and on the local
   development image (PostgreSQL 18), with the extension in `public`, in another
   schema and in a schema whose name needs quoting, and inserts from a session
   whose search path is `pg_catalog` only.
3. **The index and a runner change** (the concurrent-index file shown in
   [Vector retrieval](#vector-retrieval), exactly; non-unique so automatically
   post-release). The same release changes the runner to append the vector
   extension's schema for a concurrent-index statement when it is off the path.
   Its tests run the file through `migrate()` under the embedded path with pgvector
   in the data schema, in `public` (standalone) and moved to `"Vector-Ext"`, on
   PostgreSQL 16 and 18, check that the next file runs on the runner's own path, and
   run `parseConcurrentIndexMigration` on the file. The build takes a `SHARE UPDATE EXCLUSIVE` lock, which does not block the indexer's inserts
   or deletes, and takes no advisory fence, so the lock-order rule is satisfied. A
   failed build leaves an invalid index that the runner drops and retries; the search
   function checks `indisvalid`, so an invalid index is never used.
4. **The retrieval path** (rolling, in three releases; see the end of this step): the
   walker
   `knowledge_vector_candidates` (plpgsql, `STABLE`, `SET search_path`, the hnsw
   settings and `enable_seqscan/enable_sort = off`, with the batched eligibility
   check), the keyword retriever with access-checked term pruning and its top
   `k_entries` after every check, the path choice, the candidate predicate in
   `candidate_rows`, the window-wide final score, the private window table with the
   window handle in the cursor and the worker's sweep, and refill and fallback
   decided on the window. It may ship before step 3
   finishes; until the index is valid every search takes the exact path. The binary
   sends `windowVersion` in the database request and puts it into the cursor's query
   hash; a request without it takes the statement from before step 4. There is no
   tolerant reader: cursors fail with a refresh in both directions across the
   rollout (see Search window).

   Step 4 lands in three releases, in the order the runtime-posture code requires,
   and no window is written until every control worker that can then run prunes,
   including after a rollback:

   - **4a registers the routine and creates nothing.** It adds
     `prune_knowledge_search_windows_v1(integer)` to `RUNTIME_DEFINER_ROUTINES`, with
     `opengeni_private.knowledge_search_windows` as its table in
     `RUNTIME_DEFINER_ROUTINE_TABLES`, and to `DEFERRED_RUNTIME_PRIVATE_ROUTINES`, and
     updates the lists `runtime-posture.test.ts` pins. The deferred list must be a
     subset of the main one: its type is
     `satisfies readonly (typeof RUNTIME_DEFINER_ROUTINES)[number][]`, and listing the
     routine only in the deferred list fails `tsc` with TS2322. Being known lets the
     4a binary accept the grant; being deferred lets it pass without one. 4a also
     ships the sweep, dormant: each control worker tick checks
     `has_function_privilege` on the routine first, as the 2036 archive retirement
     does, and reports itself unavailable until the routine is granted. 4a has no
     migration.
   - **4b creates and grants.** Its migration creates the window table, its index and
     the prune routine, and grants the runtime role `EXECUTE` in the form of 2064; 4b
     removes only the deferred entry. Granting at creation is allowed because the
     previous release, 4a, already knows the routine
     ([expand and contract](../migrations-expand-contract.md)). From that commit on,
     every control worker prunes, 4a's included. Nothing writes a window yet.
   - **4c writes.** Its migration patches `knowledge_entry_read` with the retrieval
     path, and its API sends `windowVersion: 1`. Only 4c binaries write windows, and
     every control worker that can run while they do, 4b or 4c, or 4b after a
     rollback, has both the sweep and the grant. The gate is the release, never the
     migration of the release that writes.

   The routine is not created in 4a, as 2036 created its definers, because of
   rollbacks. A role provisioner grants `EXECUTE` on every private function except
   its own deferral list, and revokes the ones on that list. Rerun after a 4a
   migration that created the routine, the previous release's provisioner grants it,
   and that release then fails readiness with "unknown routine ... exposes SECURITY
   DEFINER execution". The posture code's own comment says to register before
   creating, and #9017 did that for the Usage Activity routines. With creation in 4b,
   a rollback to 4a reruns 4a's provisioner, which revokes the deferred routine: 4a
   stays ready and its sweep goes dormant, while no window exists yet.

   Once 4c has written windows, 4b is the rollback floor. The repository guarantees
   compatibility with the previous release only
   ([expand and contract](../migrations-expand-contract.md)), and 4b is the oldest
   release that sweeps. A deeper rollback to 4a stays safe but leaves rows behind:
   4a's provisioner revokes the routine, so the windows 4c wrote stay, expired ones
   included. They are unusable, because 4a's API never sends `windowVersion` and a
   later page needs the cursor's exact handle, reader and query. They are bounded by
   what 4c wrote while it ran, at about 3.3 KB a window. The first sweep after 4b or
   a later release is redeployed deletes them. Neither alternative works. A 4a sweep
   cannot run without the grant, because the runtime role cannot touch the table. A
   4b migration that deletes expired rows runs once, before 4c has written anything.

   Verified on 2026-12-21 with the repository's own `migrate()`, `provisionRoles()`
   and readiness and strict posture checks, connected as `opengeni_app`, embedded
   schema, on PostgreSQL 16.14 and 18.6 (main at `cb0301bfa8` with three posture
   builds: before 4a, 4a, and 4b, which 4c shares):

   - on main before 4a: the previous and the 4a binary are ready with clean posture,
     and the 4a sweep reports unavailable;
   - 4b's migration committed, before its rollout: the 4a and 4b binaries are ready
     with clean posture, and a 4a control worker's sweep runs; the same after 4b's
     provisioner;
   - rolled back to 4a with its provisioner rerun: `EXECUTE` is revoked, and 4a is
     ready with clean posture;
   - 4c writing windows with only 4b control workers: a 4b sweep deletes the 3
     expired windows of 5; rolled back to 4b with its provisioner rerun, `EXECUTE`
     stays, 4b is ready, and the sweep deletes the other 2 once they expire;
   - rolled back from 4c through 4b to 4a with 4 windows left, 2 of them expired:
     4a is ready with clean posture, its sweep reports unavailable, and all 4 stay;
     once 4b is redeployed, its sweep deletes all 4 after they expire;
   - the runtime role is refused a direct read of the table (42501);
   - the review's order (create in 4a, grant in 4b) for comparison: before the grant
     every binary is ready; after it, 4a and 4b are ready and the binary before 4a is
     not, which is why 4a must register the routine; and rerunning the pre-4a
     provisioner after that 4a migration grants the routine, the rollback failure
     above.

   Its tests cover:
   - **posture across the three releases:** the states above as a real-PostgreSQL
     test, before and after the grant, including the rollbacks to 4b and to 4a with
     4c's windows outstanding, each with its provisioner rerun, and the sweep after 4b
     is redeployed;
   - **a paid search:** a paid vector and a paid hybrid first page with more results
     write no window and return a cursor with no handle; core refuses that cursor with
     `pagination_unavailable`, and the database answers "This search changed" if the
     cursor reaches it;
   - **a new API with only previous-release control workers:** windows written by
     the 4c binary are deleted by a 4b control worker's sweep, and a 4a sweep on a
     database without the grant deletes nothing and reports unavailable;
   - **the exact path scores as today for an exclusion:** an exact hybrid search for
     `deploy -staging` over an entry whose text is `deploy staging`, with a vector
     similarity below the floor, returns that entry with the same score as the
     statement from before step 4;
   - a mixed vector cache during a model or dimension change (an entry with rows of
     two models, a query of one);
   - a walk that pgvector ends at `hnsw.max_scan_tuples`;
   - **the retry keeps the cap:** retries that meet 150 and 400 eligible entries
     both form a window of exactly the 100 nearest by `(d, entry_id)`, and a retry
     that meets 60 takes the exact path;
   - **the largest cursors through the public schemas:** a hybrid search with a
     full 200-entry window at page size one, and a vector search with a full
     100-entry window, page to the end with every `nextCursor` sent back through
     `KnowledgeEntryListRequest` and the MCP `knowledge_search` input;
   - **the window is the reader's own:** a cursor sent by another reader, from
     another workspace, with another query, after expiry, or with an unknown
     handle answers "This search changed", including a handle from a search in
     another account;
   - **cleanup:** the runtime role gets permission denied on every command against
     the table; the prune routine, called as the runtime role, deletes the expired
     windows of two accounts and keeps their unexpired ones, under an owner with and
     without `BYPASSRLS` (`acquireOwnerMigratedTestDatabase`); with another session
     holding a lock on an expired row, a first page still creates a window, a later
     page still reads one, and the sweep skips that row, all under a 100 ms
     `lock_timeout`;
   - page order and cursor across pages with one entry per page;
   - **hidden rows and full pages:** with fixed vector candidates and unchanged
     eligible term counts, adding scope-visible entries that fail the evidence or
     document checks, with a higher keyword rank than every eligible entry, leaves
     every full page and the stored window identical;
   - **the growing-window reproduction:** a static corpus with page size 40 where
     the entry at retrieval rank 101 has the highest final score; paging through
     returns the window's entries once each, in final-score order, and never that
     entry; archiving an entry of the window between pages removes it without
     admitting the rank-101 entry;
   - **newly eligible entries:** entries the walk met within page one's window that
     failed the checks on page one (a pending proposal, a document the reader could
     not open) become eligible between pages; no later page returns them, and the
     pages return page one's window (the prototype's `window_eligibility_check.sql`
     as a real-PostgreSQL test, next to the archive case);
   - **a tied boundary:** entries sharing an identical chunk at the cut-off, one of
     the window's entries made ineligible between pages; the later page returns
     page one's window minus that entry and admits nothing new;
   - a later page after the index is dropped, or after the operator setting forces
     the exact path, continues over its stored window;
   - **an older binary across the patch:** two pages of one search from a binary
     without step 4, the first before the step 4 patch and the second after it, and
     again with the index becoming valid between the pages, return exactly the pages
     of the statement from before step 4, and the request never takes the retrieval
     path;
   - **mixed binaries:** a cursor emitted by the step 4 binary, on either path,
     sent to the previous binary's parser, and a cursor from the previous binary
     sent to the step 4 binary, both answer "This search changed" and never return a
     second page.
There is no statistics step: term pruning uses the reader's access-checked counts,
not `pg_stats`.

There is no backfill: the expression index covers existing rows. There is no
contract step: nothing is removed. A later projection change (512 dimensions, another
model) repeats steps 2 to 4 with `_v2` and drops the `_v1` index afterwards in a
`-- contract-step:` migration.

Feature control: the path choice reads one setting
(`opengeni.knowledge_ann`, `on` by default once shipped) so an operator can force
the exact path without a migration if the index misbehaves.

## Measurements

Synthetic data, on a laptop shared with other benchmark runs. These are not
production latencies and the recall numbers do not measure semantic quality.

**Setup.** Apple M3 Pro, Docker VM with 12 CPUs and 8.8 GiB, PostgreSQL 16.14 with
pgvector 0.8.2 (`pgvector/pgvector:0.8.2-pg16`), `work_mem` 32 MB, `jit` off.
`shared_buffers` 2 GB unless stated, 3.8 GB for the cached runs and index builds at
100,000 chunks (`maintenance_work_mem` 2 GB unless stated). Load average during
runs was 5 to 25 (other agents' benchmarks); timings above load 8 are marked.

**Schema.** A stripped-down `entries`, `vectors` (same primary key and columns as
`knowledge_entry_vectors`, plus a `halfvec(1024)` column used in place of the
expression index) and `search` (one tsvector per entry, title weight A, GIN). The
scope rule is a plpgsql function with the organization/workspace/personal shape of
`knowledge_scope_visible`. Scripts, next to this doc and not meant for the
repository as they are: `knowledge-search-at-scale-2026-12-prototype/`; its
`README.md` gives the load and run order (`schema.sql`, the `gen.py` data,
`mksearch.sql`, `builds.sql` with the baseline `v_ann1024` index, the walkers in
`annfn.sql` and `annfn_expr.sql`, `exprtest3.sql`, `bench.ts`). The walkers were
corrected after review and the runs were not repeated: the measured walkers could
return more than `k_entries` entries when the minimum walk met more, so the
`ann_*` figures with a minimum walk are for "every entry of the walk, reranked",
and the expression-against-column overlap (87 of 100) compared sets of unequal
size. The raw result files are not kept in the repository; the tables below
carry their numbers.

**Data.** One large organization with 90% of entries over 10 workspaces (85%
workspace, 10% organization, 5% personal scope), plus many small organizations. Each
entry has a title chunk and 4 content chunks of 1,200 characters with 160 overlap,
Zipf-distributed filler words and topic marker words. Vectors are
`0.39·global + 0.39·topic + 0.39·subtopic + 0.45·entry + 0.59·noise`, normalized:
cosine about 0.65 within an entry, 0.45 within a subtopic, 0.15 unrelated.

- `p100k`: 20,000 entries, 100,000 chunks, full 3,072-dimension float4 vectors plus
  their 1,024-dimension truncation. Big organization 90,000 chunks.
- `p1m`: 200,000 entries, 1,000,000 chunks, 1,024 dimensions only (so "exact" there
  is exact in 1,024 dimensions). Big organization 900,000 chunks.

**Readers.** `all` sees the whole large organization; `ws` sees one workspace plus
organization entries (about 19%); `small` is one small organization (250 chunks in
`p100k`, 1,000 in `p1m`).

**Queries.** A chunk of a random visible entry plus Gaussian noise, and that entry's
two marker words. Three strengths: "close" (noise norm 0.8, cosine about 0.78 to the
source chunk, with the 0.2 floor), "weak" (norm 1.5, with the floor; the exact top 10
holds about 8 entries above it), and "hard" (norm 2.0, cosine about 0.45, without the
floor, so the tail of the top 10 is ties near similarity 0.18 that no reader would see
today). Recall@10 is the share of the exact shape's top 10 that a shape also returns
for the same query. Keyword queries use the marker words, or for the common-word runs
a natural-language query of one rare and four common words, sent as the hybrid path
sends it (an OR of the words).

**Shapes.** `current_*`: today's statement shape (every visible entry, lateral exact
scoring). `ann_*`: the plpgsql walker, `k_entries` 100, exact rerank at full
dimensions, today's score. `exact_vector`: exact ranking in 1,024 dimensions, rerank of
the top 100. `proposed_keyword`: GIN `@@` first, then rank.

### 100,000 chunks (index in memory)

| Reader | Search | Current p50 / p95 | Proposed p50 / p95 | Recall@10 |
| --- | --- | ---: | ---: | ---: |
| all | vector | 624 / 2,051 | 41 / 97 | 1.0 |
| all | hybrid | 6,363 / 11,850 | 75 / 120 | 1.0 |
| all | keyword | 86 / 130 | 1.3 / 3.5 | 1.0 |
| ws | vector | 104 / 106 | 41 / 79 | 1.0 |
| ws | hybrid | 1,254 / 1,946 | 195 / 303 | 1.0 |
| ws | keyword | 193 / 614 | 3.0 / 27 | 1.0 |
| small | vector | 2.6 / 8.4 | 117 / 199 (exact path: 6.5 / 57) | 1.0 |
| small | hybrid | 27 / 49 | 117 / 233 | 1.0 |
| small | keyword | 2.1 / 5.7 | 1.5 / 3.8 | 1.0 |

Milliseconds, 30 queries each, load 10 to 24. HNSW build: 67 s, 260 MB.

Hard queries (noise 2.0, no floor), `ef_search` 100: the HNSW walk's recall@10 was 0.76
(`ws`) and 0.87 (`all`), and exact ranking in 1,024 dimensions followed by the same
rerank scored 0.73 and 0.84. The loss is the synthetic truncation, not the index:
these vectors carry information evenly in all 3,072 dimensions, so 1,024 of them keep a
third. Real `text-embedding-3` vectors put most of it in the leading dimensions;
their loss can only be measured with real embeddings.

### 1,000,000 chunks

Close queries:

| Reader | Search | Current p50 / p95 | Proposed, index larger than cache, `ef_search` 100 | Proposed, index cached, `ef_search` 100 | Proposed, index cached, `ef_search` 400 |
| --- | --- | ---: | ---: | ---: | ---: |
| all | vector | 4,004 / 10,378 (cached: 2,113 / 3,416) | 539 / 746, recall 0.855 | 92 / 102, recall 0.95 | 107 / 122, recall 0.995 |
| all | hybrid | not run (minutes) | 657 / 863 | 169 / 208 | 207 / 306 |
| all | keyword (marker words) | | 5.3 / 14 | | |
| ws | vector | 578 / 821 (cached: 508 / 2,395) | 1,199 / 3,378, recall 0.985 | 122 / 139, recall 0.98 | 143 / 532, recall 0.985 |
| ws | hybrid | | 928 / 2,572 | 167 / 194 | 321 / 2,551 |
| ws | keyword (marker words) | | 7.3 / 15 | | |
| small | vector | 2.5 / 3.0 | 543 / 2,124, recall 0.53 (exact path: 3.3 / 4.2) | | |
| small | keyword | | 0.8 / 1.5 | | |

Milliseconds, 20 queries each. "Larger than cache": 2 GB `shared_buffers`, load 9 to
25. "Cached": 3.8 GB `shared_buffers`, index prewarmed, load 4 to 9, second pass over
the same queries (the first pass, with the rerank's TOAST pages cold, was 195 to 437
ms at `ef_search` 100 and 417 ms at 400). The `ws` p95 values at `ef_search` 400 are
inflated: that run followed exact scans of the whole organization, which pushed part
of the index out of the cache. Server-side, a cached `ws` vector search spent 46 ms in
the walk and 2 ms in the rerank; the rest of the client time is parameter transfer
and planning.

Weak and hard queries, cached, vector search:

| Reader | Queries | `ef_search` 40 | 100 | 200 | 400 (walk at least 400) | 1,000 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| all | weak (floor 0.2) | | 0.76 | | 0.875 (p50 292 ms) | |
| ws | weak (floor 0.2) | | 0.81 | | 0.81 (p50 389 ms) | |
| all | hard (no floor) | 0.335 | 0.41 | 0.41 | 0.88 (p50 137 ms) | |
| ws | hard (no floor) | 0.575 | 0.59 | 0.60 | 0.63 (p50 155 ms) | 0.65 |

Recall@10 against exact search in 1,024 dimensions. Without the minimum walk, a
higher `ef_search` alone changes little (0.41 at 100 and 200), because the walk stops
at 100 distinct entries inside the first batch. Weak matches for a reader who sees a
fifth of the organization stay at 0.81 at both settings: the true top 10 sits deep in
the global order, where the graph's own recall (about 0.88 at this depth for the
`all` reader, measured directly) is the limit. The quality harness on real embeddings
should decide whether that needs a denser graph (open decision 11).

Keyword retrieval with common words, 200,000 entries, GIN first:

| Query | p50 / p95 |
| --- | ---: |
| natural-language OR (1 rare + 4 common terms), as hybrid sends it | 1,877 / 2,373 (5,730 / 7,718 in a later run, load 8 to 16) |
| OR of the two most common terms | 1,196 / 1,212 |
| AND of the two most common terms (keyword mode) | 1,264 / 1,718 |
| natural-language OR with terms above 2% frequency pruned, `all` reader | 18 / 53 |
| natural-language OR with terms above 2% frequency pruned, `ws` reader | 11.7 / 21 |

Hybrid with the same natural-language queries, 15 queries each:

| Reader | Without pruning | With pruning | Top 10 agreement |
| --- | ---: | ---: | ---: |
| all | 9,406 / 11,916 | 482 / 583 | 0.887 |
| ws | 9,603 / 13,192 | 530 / 593 | 0.993 |

Agreement is the share of the unpruned hybrid's top 10 that the pruned hybrid also
returns. The pruned keyword retriever finds only entries containing the rare word;
entries that matched on common words alone now reach the page only through the
vector retriever. The `pg_stats` lookup took 2.5 ms and returned 1,000 lexemes.

Not measured: concurrent searches; concurrent indexing writes; real embeddings;
documents with 40 chunks; the full `knowledge_entry_read` with every access helper;
the final score over every chunk of a window of 40-chunk documents (the prototype
scored every chunk of every candidate, which with 5 chunks an entry is cheap); the
corrected walkers, including their batched eligibility check; the bounded,
access-checked term probe; the fixed window's later pages; graph inserts into a
graph larger than 50,000 chunks with only the proposed index.

## Open decisions

1. **Expression index or stored column.** Recommend the expression index: no 8 GB
   column, no 4-million-row FORCE-RLS backfill. Cost: the model list is in an
   `IMMUTABLE` function and changing it means a new index.
2. **Projection dimension.** Recommend `halfvec(1024)` now (2.6 KB a chunk, 10.4 GB
   at 4 million), `halfvec(512)` (1.37 KB, 5.5 GB) once the deployment's index would
   pass about half of the database server's RAM. Binary quantization (0.43 KB,
   1.7 GB) is the next step after that. Decide with the parallel quality harness
   on real embeddings: compare 3,072, 1,024, 512 and binary for the agents' queries.
3. **Search window.** Decided: a fixed window of `k_entries` (100) eligible entries
   per retriever, chosen on the first page by total orders, with the step 4 retry
   raising only the walk's limits and keeping the same cap. The window's ids are
   stored on the server for 24 hours, bound to the reader, workspace and query; the
   cursor carries a handle, so it stays at most 400 characters against the
   2,048-character request limit. Later pages check access on the stored ids again
   and admit nothing else. The window version is in the query hash and in the
   database request, and `nextCursor` is `null` after the window. A window that
   grows with the page skips entries above the cursor, a boundary re-walked on
   later pages admits entries that became eligible after page one, and ids carried
   in the cursor exceed the request limit (see Search window), so none of these is
   an option. A larger window for a search that needs one would be chosen on its
   first page and stored in the same way, never grown.
4. **`T_exact`.** Recommend 20,000 indexed chunks per organization (exact search over
   that is tens of milliseconds); set it from production measurements.
5. **Term pruning source.** Decided: the reader's own counts, after every access
   check, bounded at the 1,000-entry threshold. `pg_stats` is unreadable by the
   definer under FORCE RLS, and any table-wide or deployment-wide statistic (a
   lexeme table maintained by a job included) counts entries the reader cannot see,
   other tenants' among them, which would let hidden rows change which visible
   entries match. Step 1 implements the bounded probe and hybrid retrieval (step 4)
   reuses it. Open: its cost when a reader can read only a small share of the
   entries holding a very common word, at 4 million chunks.
6. **Older pgvector.** Recommend a capability guard on the concurrent-index directive
   plus an operator command, so self-hosted upgrades never fail on it; exact search
   continues where the index is absent. Alternative: require pgvector 0.8.0.
7. **Partitioning.** Recommend none now.
8. **Fusion.** Recommend union plus today's score; keep RRF for candidate selection
   only if the quality harness shows sum-scored candidates being missed.
9. **Keyword mode with very common terms.** A query made only of common words
   retrieves the entries that hold all of them. Recommend watching the duration
   metric before doing more.
10. **Build memory.** The runner's concurrent-index directive cannot set
    `maintenance_work_mem`. Recommend adding an optional
    `maintenance-work-mem=<size>` parameter (session-local, only for that statement);
    alternatively operators set it in the migration connection's startup options for
    that release.
11. **Graph density.** Recommend pgvector's defaults (`m` 16, `ef_construction` 64)
    with `ef_search` 400 and a 400-tuple minimum walk. Weak matches for a reader who
    sees a small part of a large organization reached recall@10 0.81 on synthetic
    data, flat in `ef_search`; if the quality harness shows the same on real
    embeddings, rebuild with `m` 24 and `ef_construction` 128 (a larger, slower index)
    rather than raising `ef_search` further.
12. **Final score cost.** Recommend the exact score over every chunk of each window
    candidate, so returned scores equal exact search's. Alternative: the best
    similarity among the walked chunks only, which is also consistent across pages
    but can show a lower score than exact search. Decide with the bounded-rerank
    measurement on 40-chunk documents, which the prototype did not run.
13. **Hidden rows and the shared graph.** No retriever lets a hidden entry take a
    window place, but hidden rows remain in the HNSW graph, so they can change
    which eligible entries an approximate walk finds, or tip a search into the
    retry or the exact path ([Visibility](#visibility-and-leaks)). The Knowledge
    access owner should confirm that this effect on full pages is acceptable before
    step 4 ships. If it is not, the vector side needs per-tenant graphs (open
    decision 7) or the exact path for every reader who cannot read every entry the
    walk meets.

## Risks

- Synthetic vectors make the index look better than real data may (clean clusters)
  and truncation look worse. The quality harness must decide dimension and `k`.
- Weak matches lose recall: 0.81 to 0.88 against 0.985 to 0.995 for close matches.
  An agent searching with vague words gets a somewhat different top 10 than exact
  search would give. Keyword candidates partly offset this in hybrid mode.
- Search speed depends on the index staying cached. Large exact scans (the exact
  path for a big reader, a listing, a reindex) push it out; the prototype saw `ws`
  p95 rise from 139 ms to 532 ms after such scans.
- Long documents: 40 chunks per document means the walk finds several chunks of the
  same document; `k_entries` counts distinct entries, so this costs walk length, not
  candidates. Not measured.
- The index is shared by every organization in a deployment; one large import
  inflates every organization's index size and vacuum cost.
- Plans inside `SECURITY DEFINER` plpgsql use generic plans after five calls. The
  walker avoids planner choice by construction; the candidate predicate in
  `candidate_rows` should be written as `= ANY(array)` and checked with
  `auto_explain` on the real function (the benchmark script already captures plans).
