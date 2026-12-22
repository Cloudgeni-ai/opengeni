# Knowledge retrieval eval

This eval measures whether Knowledge search finds a fact that is stored somewhere in a
workspace's Knowledge, and whether the search result shows the passage that states it.
It saves a fixed synthetic corpus into a disposable real PostgreSQL, indexes it with
the worker's chunking and index functions, and asks 50 questions through
`searchKnowledgeEntries`, the same function the `knowledge_search` tools call, with
the same request for up to three matching passages per entry. It measures retrieval
only: the product's billing, credit, allowance and residency rules are not part of it
(see "A real embedding provider").

It reports, for each search mode:

- **Entry recall at 5:** the entry that answers the question is among the results.
- **Passage hit:** that entry is returned, and content text shown for it (an excerpt, or
  the preview of its first characters) overlaps the character range of the sentence
  that answers the question. Measured on the complete response of the `knowledge_search`
  tool, which Codemode and other programmatic MCP callers receive. The HTTP routes and
  the SDK request one passage per entry, so their responses can show less.
- **Passage hit, model copy:** the same, measured on the compact copy a model tool call
  receives from `projectKnowledgeToolResultForModel`. A snippet is placed where its card
  or `more` item says it starts (`at`), checked against the entry's text.
- **Answer shown:** a shown text overlapping that range contains the answer itself. A
  text can overlap the sentence and still stop before the value.

It also reports first-result rate, mean reciprocal rank, how many characters of the
right entry each copy shows, result sizes in bytes, and the same measures per slice
(long documents, deep offsets, near-duplicates, query form, query shape).

It is run on demand. It is not a CI gate, and nothing fails when a number moves.

A second runner, `beir.ts`, asks the same questions of public retrieval benchmarks with
tens of thousands to a million passages: see [Real data: BEIR](#real-data-beir).

## What the numbers mean

By default the eval uses the deterministic embedding provider (`deterministic-local-3072`),
which hashes tokens into a vector. Two texts are close only when they share words.
**These numbers measure the mechanics of search, not semantic quality:** which entries
become candidates, which chunk of a long document is chosen, what excerpt is returned,
and what survives in the model-visible copy. They say nothing about how well a real
embedding model understands a paraphrase. Use `--embeddings configured` for that.

The corpus is synthetic and small. Treat a change in a number as a reason to read the
misses in the report, not as a product metric.

## Run it

```sh
bun scripts/knowledge-retrieval-eval/run.ts --out results/2026-12-15-baseline
```

It needs the shared test PostgreSQL that the database tests use
(`acquireSharedTestDatabase`): Docker, or a prestarted pgvector-enabled server selected
with `OPENGENI_TEST_PG_NATIVE=1` or `OPENGENI_TEST_PG_URL` (see "Verification" in
`AGENTS.md`). A run takes about half a minute once the migrated template database
exists; the first run on a machine builds it first. The eval creates its own database
and drops it at the end.

The output directory gets `report.md` (summary, slices, and every question that was
missed, with what was returned first) and `results.json` (every question with its
ranked results and the texts each copy showed). Without `--out` it writes to a new
directory under the system temporary directory and prints the path.

| Option | Meaning |
| --- | --- |
| `--out <dir>` | Where to write `report.md` and `results.json`. |
| `--modes a,b` | Search modes to ask for: `hybrid`, `keyword`, `vector`. Default all three. |
| `--limit N` | Results per search, 1 to 50. Default 5, the default of the search tools. |
| `--embeddings deterministic` | Default. Deterministic local vectors; no provider, no cost. |
| `--embeddings configured` | Use the embedder from the existing settings (below): real provider calls, no product billing or limit checks. |
| `--help` | Print the options and the same warning. |

### A real embedding provider

`--embeddings configured` builds the embedder from the deployment's existing embedding
settings (`OPENGENI_DOCUMENT_EMBEDDING_PROVIDER`, `OPENGENI_DOCUMENT_EMBEDDING_MODEL`,
`OPENGENI_DOCUMENT_EMBEDDING_DIMENSIONS` and the provider's credential settings, read
by `getSettings()`); the eval adds no setting of its own. Before you use it, know that:

- **the calls are real and can cost money.** The whole corpus (about 1.4 million
  characters in about 1,400 chunks) is sent to that provider once, and every question
  once for each of the hybrid and vector modes (100 query embeddings with the default
  modes). The text is synthetic. The script prints this before it starts;
- **it is a retrieval-quality eval only, and it skips the product's admission rules.**
  The settings are used to build the embedder and for nothing else: the eval calls the
  embedder and `searchKnowledgeEntries` directly, so billing, credits, usage allowances,
  the paid query limits, usage metering and the EU-only residency check do not run, for
  indexing or for searches. Nothing is debited and nothing is refused. Do not read the
  result as what a funded, limited or EU-only workspace would be served;
- a provider failure is not hidden. During indexing it stops the run. In hybrid mode a
  failed query embedding is answered with keyword results, as in the product: the
  report shows the mode actually used and counts the fallback, and those questions
  carry keyword numbers. In vector mode it stops the run and no report is written;
- one embedding request carries 32 chunks and must return within five minutes, the
  lease of an index job. A slower request stops the run with the lease error;
- results depend on the provider and model, so record both with any number you quote.
  The report prints them.

## Corpus

`corpus.ts` builds the corpus from a fixed seed, so every run saves the same bytes
under the same entry ids. Version 1 has 49 entries and 1,424,490 characters:

- four long documents of 220,000 to 400,000 characters (a logistics handbook, a billing
  runbook, a records policy, a robot service manual), each with nine facts planted at
  known character offsets from near the start to near the end;
- a sister document of 210,000 characters that repeats the handbook's wording with
  other values;
- short entries that restate a long document's fact with another value, and short
  entries with their own facts and near-duplicates of them;
- unrelated filler notes.

Every filler sentence carries a unique reference number, so any stretch of a long
document occurs once and a returned text can always be placed in its entry.

Each of the 50 questions names the entry that answers it, the character range of the
answering sentence, and the answer. Questions come in three forms: `exact` (the words
of the sentence), `natural` (a question a person would ask) and `paraphrase` (other
words for the same thing). They are tagged, and the report slices by tag:

| Tag | Meaning |
| --- | --- |
| `long-document`, `short` | Size of the entry that answers. |
| `deep-offset` | The answer starts at character 100,000 or later. |
| `near-duplicate`, `near-duplicate:short`, `:same-document`, `:sister-document` | Another text states the same thing with another value, and where it is. |
| `form:exact`, `form:natural`, `form:paraphrase` | How the query is worded. |
| `words-only`, `punctuated` | Whether the query has only letters, digits and spaces. Hybrid search turns a words-only query into alternatives; punctuation keeps every word required. |

When you change the corpus or the questions, raise `CORPUS_VERSION`: numbers from
different versions are not comparable.

## Baseline

Measured on 2026-12-17 on top of commit `64c65cceb1` (main at `c019bfa316`, which
returns up to three passages per entry to the search tools) with deterministic
embeddings, top 5, PostgreSQL 16.16 and pgvector 0.8.7. 49 entries, 1,403 indexed
chunks, 50 questions. Two consecutive runs gave the same results.

| Mode | Entry recall at 5 | First result | MRR | Passage hit | Passage hit, model copy | Answer shown | Answer shown, model copy |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| hybrid | 74% | 56% | 0.64 | 56% | 26% | 56% | 26% |
| keyword | 18% | 18% | 0.18 | 16% | 2% | 16% | 2% |
| vector | 46% | 38% | 0.42 | 36% | 22% | 36% | 22% |

Hybrid search, by slice:

| Slice | Questions | Entry recall at 5 | Passage hit | Passage hit, model copy |
| --- | ---: | ---: | ---: | ---: |
| Short entries | 14 | 79% | 79% | 79% |
| Long documents | 36 | 72% | 47% | 6% |
| Answer at character 100,000 or later | 23 | 78% | 48% | 9% |
| Words-only query | 26 | 92% | 73% | 35% |
| Punctuated query | 24 | 54% | 38% | 17% |
| Exact wording | 20 | 85% | 80% | 35% |
| Natural question | 21 | 67% | 57% | 29% |
| Paraphrase | 9 | 67% | 0% | 0% |

For the right entry, the complete tool response showed 2,502 characters on average in
hybrid mode and the model copy showed 302. A hybrid response averaged 13,395 bytes, its
model copy 2,150.

What these numbers show about the mechanics:

- For a long document, search usually finds the entry (72%) and returns up to three
  of its matching chunks; the text shown overlaps the answering sentence in 47% of the
  questions. The model copy then kept the first 200 characters of the best chunk and 120
  of each other one, which reach the answering sentence in 6%. The cards now show the
  first results' best chunks whole: see [Card budgets](#card-budgets).
- A query with punctuation (a hyphenated name, a question mark, a comma in a number)
  does not get hybrid's word alternatives, so every word must match. Entry recall is
  54% for those against 92% for words-only queries.
- Keyword mode requires every word, so it finds only questions worded like the text.
- Paraphrases score 0% on passage hit here because deterministic vectors cannot relate
  different words. This is the number a real provider is expected to change most.

## Real data: BEIR

`beir.ts` asks the same question on public retrieval benchmarks at company scale:
does search find a judged-relevant passage among many, and does that passage's text
reach the copy the model reads? Each passage becomes a Knowledge entry saved with
`saveKnowledgeEntry`, the index jobs are run by the worker's real indexing pass
(`createKnowledgeIndexingActivities().indexKnowledge`), and every query goes through
`searchKnowledgeEntries` with 3 passages per entry, as the search tools ask. Nothing
in it is specific to how search works today, so it measures a redesigned search the
same way.

### Datasets

Downloaded at run time from BEIR into the cache directory, checked against BEIR's
published MD5 and never committed. The zip is extracted into a fresh directory, checked
for the files the eval reads, marked complete and only then renamed into place, so an
extraction that stopped part way is never taken for a finished one (a directory without
the marker, including one from before this check, is downloaded again). One run at a
time downloads a dataset. Licenses as BEIR distributes them:

| Dataset | Passages | Test queries | License |
| --- | ---: | ---: | --- |
| FiQA-2018 (financial opinion QA) | 57,638 | 648 | CC BY-SA 4.0 as distributed by BEIR (Hugging Face card `BeIR/fiqa`). The original FiQA 2018 challenge data states no license. |
| Natural Questions (Wikipedia passages) | 2,681,468 | 3,452 | CC BY-SA 4.0 as distributed by BEIR (Hugging Face card `BeIR/nq`). Google released Natural Questions under CC BY-SA 3.0. |

BEIR's own disclaimer applies: it does not grant a license to the datasets; check
each dataset's terms before using it for anything but this evaluation.

- **FiQA:** the whole corpus. FiQA passages have no titles, so each entry is titled
  with its first words, up to 80 characters (a Knowledge entry needs a title, and the
  title is embedded with each chunk).
- **Natural Questions:** a sample of the test queries (300 by default, seeded), and
  corpora of 100,000, 300,000 and 1,000,000 passages. Each corpus holds every passage
  judged relevant to a sampled query plus random other passages, and each larger corpus
  contains the smaller one, so a drop in recall from one size to the next comes from the
  added passages alone. The run saves the smallest corpus, measures it, adds the
  difference to reach the next size, and measures again.

### Measures

For each corpus, vector size and mode (`keyword`, `vector`, `hybrid`), with 10 results:

- **recall@5, recall@10:** share of a query's relevant passages in the top 5 or 10;
- **nDCG@10:** graded, linear gain, log2 discount (as `trec_eval`'s `ndcg_cut`);
- **MRR@10:** reciprocal rank of the first relevant passage within 10;
- **relevant in model copy:** a relevant passage is among the cards of the compact copy
  a model receives (`projectKnowledgeToolResultForModel`);
- **model copy shows half of it:** that copy shows at least half the characters of a
  relevant passage; and the mean share it shows, next to the share the complete tool
  response shows;
- p50 and p95 latency of one search, searches that timed out, and hybrid searches that
  fell back to keyword.

With `--exact` (the default) it also computes an **exact** reference in memory from
the cached vectors: for each query, the passages whose best chunk is most similar.
That is the ceiling a vector index can reach with these embeddings; it is not the
product's read path.

### Embeddings, the cache and the budget

- **Real embeddings** come from the deployment's configured provider and model
  (`OPENGENI_DOCUMENT_EMBEDDING_*`, and the OpenAI or Azure OpenAI settings it falls
  back to, read by `getSettings()`). The run stops when no provider is configured or it
  has no credential. `--embeddings deterministic` swaps in local token-hash vectors
  (`deterministic-banded-3072`) to check the mechanics for free; its vector and hybrid
  numbers say nothing about quality. Each token is hashed into the first 1,024, the next
  512 and the last 1,536 values, and the first value carries a small bias, so a vector
  cut to any size keeps a nonzero part.
- **The cache.** Every text is embedded once at 3,072 dimensions and stored as float16
  under `~/.cache/opengeni-knowledge-eval/<model>-3072/`, keyed by SHA-256 of the model
  and the exact text, so reruns cost nothing. The 1,536 and 1,024 runs take the first
  1,536 or 1,024 values and scale them back to unit length, which is what
  text-embedding-3 models return when asked for fewer dimensions. Each size is indexed
  through the real indexing pass (a job indexed with another size is due again), so
  storage and search see vectors of that size. The cache needs about 6.2 KB per chunk:
  0.45 GB for FiQA, 6.4 GB for Natural Questions at 1 million. A write that stops
  part way (a vector stored without its key) is cut off when the cache is next opened
  or written, so a resumed run never reads one text's vector for another. One run at a
  time may open a model's cache: it holds an exclusive lock (`lock.sqlite` in that
  directory) until it ends, and a second run on the same cache stops with an error
  (give it its own `--cache-dir`). A killed run leaves no stale lock.
- **The budget.** Before any paid call the uncached texts are counted with the
  cl100k_base tokenizer (`gpt-tokenizer`, the tokenizer of text-embedding-3) and
  priced (text-embedding-3-large $0.13 per million tokens; other models need
  `--price-per-million`). The run is refused when the spend already in
  `~/.cache/opengeni-knowledge-eval/spend-ledger.jsonl` plus the estimate would pass
  `--budget-usd` (default $25). Then every request, retries included, holds its
  estimate immediately before it is sent: it is refused when the spend so far plus
  every open hold plus its estimate would pass the budget, and otherwise the hold is
  written to the ledger (synced to disk) before the request leaves. When the provider
  answers, a settling line replaces the hold with the provider's token count, or with
  the estimate when the provider leaves a count out or the connection dropped before
  an answer, before the vectors are cached, so a full disk cannot hide a billed
  request. A run killed mid-request leaves its hold, which keeps counting at the
  estimate: remove that line by hand only if you know the request was not billed.
  The budget can be passed only by a request that costs more than its estimate, and
  the next hold counts that. One ledger serves every model, so a run that calls the
  provider holds the ledger's lock from its first check until every request it sent
  has settled, also when a batch fails (no further request is sent; the run waits
  for those already out). A second paying run stops with an error instead of
  spending the same remaining budget. Every request goes through the token pace: the
  client does not retry on its own, and rate limits, server errors and dropped
  connections are retried by the eval. A ledger line cut off by a crash stops later
  runs with its line number, because its amount is unknown. `--estimate-only`
  prints the count and the price and calls nothing. The budget limits paid requests
  only: `--embeddings deterministic`, or a run with every text cached, is never
  refused for earlier spend, which it still reports.

Estimates for text-embedding-3-large, counted on 2026-12-19: FiQA 11.5 million tokens
($1.50); Natural Questions with 300 queries up to 1 million passages 111 million tokens
($14.44, of which 100,000 and 300,000 are part). Queries cost under a cent.

### Run it

```sh
# What it would cost; calls nothing.
bun scripts/knowledge-retrieval-eval/beir.ts --dataset nq --sizes 100k,300k,1m --estimate-only

# FiQA, every test query, at 3,072, 1,536 and 1,024 dimensions.
bun --env-file=<file with the embedding settings> \
  scripts/knowledge-retrieval-eval/beir.ts --dataset fiqa --out /tmp/beir-fiqa

# Natural Questions at 100,000 and 300,000 passages.
bun --env-file=<file with the embedding settings> \
  scripts/knowledge-retrieval-eval/beir.ts --dataset nq --sizes 100k,300k --out /tmp/beir-nq
```

Pass an env file with only the embedding settings: a full deployment `.env` can fail
validation on unrelated settings. The run uses a disposable database from the shared
test harness only (indexing uses the worker's claim, which takes every organization's
due jobs), and needs disk for the cache plus about 13 GB of database per million
3,072-dimension chunks. `--help` lists every option, including `--queries`,
`--dimensions`, `--modes`, `--parallel` (searches at once, default 8) and
`--timeout-seconds` (default 300; a cancelled search scores as returning nothing).
Each run writes `results.json` and `report.md` into a new directory under `<out>/runs/`,
then points the `<out>/latest` link at it, so `latest` always names both files of one
finished run. `report.md` gives each mode's timeouts and its keyword fallbacks: searches
asked for in vector or hybrid mode that the product answered with keyword search, which
the row's metrics include.

- **Pacing.** `--max-tokens-per-minute` keeps the embedding requests under a token rate
  in any 60 seconds; a refused request counts too. Requests are packed to at most that many
  tokens (and 64 texts), so none goes over it alone, and a run with a single text over it
  is refused before it sends anything. Set it below the deployment's limit,
  and use a deployment of its own: a 429 slows everyone on a shared deployment. A 429
  or 5xx is retried up to 8 times with backoff (2 s doubling, at most 60 s).
- **Fill the cache first.** `--embed-only` embeds and stops, so a long paid fill can run
  on its own and every later run reads the cache. Runs that only search
  (`--modes keyword`) skip the indexing pass; the exact reference reads the cache.
- **In a Kubernetes pod**, set `enableServiceLinks: false`: service links inject
  variables such as `OPENGENI_API_PORT=tcp://...` that make `getSettings()` fail. The
  dataset download needs `curl` and `unzip`. A pgvector sidecar listening on
  `127.0.0.1:61440` (the harness's `postgres` login, password `x`) with
  `OPENGENI_TEST_PG_NATIVE=1` is a disposable database, and the cache belongs on a
  volume (6.5 GB for Natural Questions at 1 million).

### Results: staging run with text-embedding-3-large

These numbers come from a run on Opengeni **staging** infrastructure, 2026-12-20 to
2026-12-21. The harness ran at commit `a86352491a`, in a pod of the staging cluster. It
used a disposable pgvector sidecar database in the same pod (PostgreSQL 16, pgvector
0.8.7, 3 CPUs, 9 GB, `shared_buffers` 3 GB); staging's own database was not used.
Embeddings came from **text-embedding-3-large** at 3,072 dimensions, on an Azure OpenAI
deployment created for this run alone. The 1,536 and 1,024 dimension rows are cut from
those same cached vectors.

**Spend: $15.94** (122.6 million tokens, every request counted by the provider): FiQA
$1.50, Natural Questions up to 1 million passages $14.44, queries under a cent. The
estimates printed before the paid calls matched the provider's token counts exactly.
Paced at 750,000 tokens a minute, the fill took 15 minutes for FiQA and 2.5 hours for
Natural Questions.

Latencies are of this small sidecar, often with two runs sharing its 3 CPUs; they show
relative cost, not product latency. For product latency at scale, see
[the staging tiers](../../docs/benchmarks/knowledge-search-scale.md#staging-run-1-million-and-4-million-chunks).

**FiQA**, the whole corpus (57,638 passages, 71,337 chunks), every test query (648),
8 searches at once:

| Dims | Search | recall@5 | recall@10 | nDCG@10 | MRR@10 | Relevant in model copy | Model copy shows half | p50 | p95 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3,072 | exact | 52.2% | 61.1% | 0.532 | 0.614 | | | | |
| 1,536 | exact | 51.5% | 61.2% | 0.529 | 0.608 | | | | |
| 1,024 | exact | 51.5% | 60.4% | 0.523 | 0.600 | | | | |
| - | keyword | 1.5% | 1.7% | 0.016 | 0.024 | 3.4% | 0.2% | 7.0 s | 12.1 s |
| 3,072 | vector | 52.2% | 61.1% | 0.532 | 0.614 | 80.7% | 18.2% | 35.5 s | 41.5 s |
| 3,072 | hybrid | 49.4% | 57.6% | 0.501 | 0.580 | 77.3% | 16.7% | 38.9 s | 43.2 s |
| 1,536 | vector | 51.5% | 61.2% | 0.529 | 0.608 | 80.4% | 18.7% | 31.9 s | 35.7 s |
| 1,536 | hybrid | 49.0% | 57.6% | 0.497 | 0.574 | 77.2% | 16.8% | 36.9 s | 43.0 s |
| 1,024 | vector | 51.5% | 60.4% | 0.523 | 0.600 | 80.1% | 18.8% | 36.7 s | 41.2 s |
| 1,024 | hybrid | 49.0% | 56.8% | 0.491 | 0.567 | 76.5% | 17.0% | 42.0 s | 78.9 s |

For a relevant passage found by vector search, the model copy showed 29% of its
characters on average and the complete tool response 76%.

**Natural Questions**, 300 sampled test queries (377 judged passages), corpora of
100,000, 300,000 and 1,000,000 passages (104,465 and 313,157 chunks at the first two).
Keyword and the exact reference ran at every size, 8 searches at once. Vector and
hybrid ran at 3,072 dimensions, 4 searches at once:

| Passages | Dims | Search | recall@5 | recall@10 | nDCG@10 | MRR@10 | Relevant in model copy | Model copy shows half | p50 | p95 |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 3,072 | exact | 98.3% | 99.2% | 0.949 | 0.939 | | | | |
| 100,000 | 1,536 | exact | 98.3% | 99.2% | 0.953 | 0.946 | | | | |
| 100,000 | 1,024 | exact | 98.3% | 99.2% | 0.948 | 0.938 | | | | |
| 100,000 | - | keyword | 2.8% | 2.8% | 0.027 | 0.028 | 3.0% | 0.3% | 13.2 s | 23.9 s |
| 100,000 | 3,072 | vector | 98.3% | 99.2% | 0.949 | 0.939 | 99.7% | 33.7% | 24.7 s | 27.2 s |
| 100,000 | 3,072 | hybrid | 96.0% | 98.4% | 0.923 | 0.908 | 99.0% | 33.0% | 30.6 s | 33.5 s |
| 300,000 | 3,072 | exact | 96.3% | 97.8% | 0.889 | 0.869 | | | | |
| 300,000 | 1,536 | exact | 96.9% | 97.8% | 0.894 | 0.877 | | | | |
| 300,000 | 1,024 | exact | 96.3% | 97.7% | 0.894 | 0.877 | | | | |
| 300,000 | - | keyword | 2.8% | 2.8% | 0.027 | 0.028 | 3.0% | 0.3% | 39.3 s | 74.5 s |
| 300,000 | 3,072 | vector | 96.3% | 97.8% | 0.889 | 0.869 | 98.3% | 33.0% | 92.6 s | 99.8 s |
| 300,000 | 3,072 | hybrid | 92.4% | 96.6% | 0.855 | 0.828 | 97.3% | 31.3% | 109.2 s | 114.5 s |
| 1,000,000 | 3,072 | exact | 88.8% | 93.4% | 0.781 | 0.750 | | | | |
| 1,000,000 | 1,536 | exact | 88.3% | 93.6% | 0.786 | 0.756 | | | | |
| 1,000,000 | 1,024 | exact | 88.1% | 94.3% | 0.780 | 0.747 | | | | |
| 1,000,000 | - | keyword | 2.5% | 2.8% | 0.025 | 0.025 | 3.0% | 0.3% | 113.0 s | 148.3 s |

No search timed out and no hybrid search fell back to keyword.

What the run shows:

- **Vector search scores exactly what the exact reference scores**, at every size and
  dimension measured: today's read path compares every visible chunk, with no
  approximate index. So the exact rows are also what the product's vector mode would
  score, and the 1 million rows stand in for the vector search that was not run there
  (vector and hybrid at 1 million would have taken days on this sidecar).
- **Hybrid scores a little below vector**: about 3.5 points of recall@10 on FiQA, and
  0.8 and 1.2 on Natural Questions at 100,000 and 300,000 passages. The keyword half
  adds poor candidates more often than it rescues a passage the vectors missed.
- **Keyword mode finds almost nothing on natural-language questions** (under 3% recall),
  because it requires every word of the query. This is the mode as it is, not a
  judgement of keyword retrieval (BEIR reports nDCG@10 of 0.236 for BM25 on FiQA).
- **1,536 and 1,024 dimensions lose almost nothing.** On FiQA recall@10 moves by under
  a point; on Natural Questions the three sizes are within 1 point at every corpus
  size, and 1,024 is not worse at 1 million passages. A third of the vector storage
  would keep the quality.
- **Distractors cost recall.** Natural Questions recall@10 falls from 99.2% at 100,000
  passages to 97.8% at 300,000 and 93.4% at 1 million; nDCG@10 falls from 0.949 to
  0.781, so relevant passages also rank lower. A company corpus grows the same way.
- **The model copy is the bottleneck after retrieval.** A relevant passage is among the
  model copy's cards for 77% to 81% of FiQA queries and 97% to 99.7% of Natural
  Questions queries, but that copy shows at least half of the passage for only about
  17% to 34% of queries. On average the model copy shows 27% to 46% of a relevant passage's
  characters, and the complete tool response 71% to 99%.

### First results: one laptop run, keyword only

One run on 2026-12-19, on top of commit `5804897352`, on the laptop and database
described in [the scale benchmark](../../docs/benchmarks/knowledge-search-scale.md#first-results-one-laptop-run).

**No real embeddings were used.** The local configuration resolved to an Azure OpenAI
resource whose only deployment is a chat model, so the first embedding request failed
with `DeploymentNotFound`. Per the rules above the run stopped there; no other
credential was used. Embedding spend: $0, and the spend ledger is empty. So there are
no vector or hybrid quality numbers in this run, and no 3,072 / 1,536 / 1,024
comparison; the staging run above has them.

FiQA, the whole corpus, every test query, keyword mode, 10 results, 8 searches at once:

| Passages | Queries | recall@5 | recall@10 | nDCG@10 | MRR@10 | Relevant in model copy | Model copy shows half | p50 | p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 57,638 | 648 | 1.5% | 1.7% | 0.016 | 0.024 | 3.4% | 0.2% | 2,134 ms | 2,956 ms |

For the relevant passages, the model copy showed 0.7% of their characters on average
and the complete tool response 2.7%.

- Keyword mode requires every word of the query, and FiQA's queries are whole
  questions, so few passages contain all their words. For
  scale, BEIR reports nDCG@10 0.236 for BM25 on FiQA. This is the keyword mode as it
  is, not a judgement of keyword retrieval.
- Saving the 57,638 passages through `saveKnowledgeEntry` took 301 s (191 a second, 8
  at once). The worker's indexing pass then indexed their 71,337 chunks in 472 s (151
  a second, 8 passes, with the free deterministic stand-in vectors, which cost nothing
  to compute); the vector table was 1.05 GB.
- Vector and hybrid search over the deterministic stand-in vectors ran at about 35 s a
  search with 8 at once. That run was stopped: its quality numbers would say nothing,
  and 648 queries would have taken hours.

Natural Questions was not run: without embeddings only keyword mode is meaningful, and
the laptop's disk was too full to save 300,000 passages after the scale tiers.

## Card budgets

How much of a passage the model copy shows is a setting in
`packages/runtime/src/knowledge-model-projection.ts` (`KNOWLEDGE_CARD_BUDGET`), and
`card-budget.ts` compares settings without a database or a provider. Save the
responses of a run, then reproject them once per candidate:

```bash
bun scripts/knowledge-retrieval-eval/run.ts --limit 10 --save-responses /tmp/synthetic.jsonl
bun scripts/knowledge-retrieval-eval/beir.ts --dataset fiqa ... --save-responses /tmp/fiqa.jsonl
bun scripts/knowledge-retrieval-eval/card-budget.ts --responses /tmp/synthetic.jsonl,/tmp/fiqa.jsonl \
  --base origin/main [--page 5] [--candidate name=passage/snippet/more/response ...]
```

Each line of a responses file is one search: its complete response and the relevant
entries it returned (with the expected range and answer for the synthetic corpus).
A BEIR line also records the embedding size it searched, and the script reports each
dataset, corpus size, mode and embedding size as its own group, so a query searched at
three sizes is never counted three times in one row.
For every candidate the script reports, among the queries whose relevant entry is in
the first `--page` results, how often the cards show at least half and all of the
relevant text (the expected range, or the whole BEIR passage), and the size of the
projected copy in characters and o200k tokens (median, p95, max). `--base` adds the
projection at a git revision; the complete response is listed for scale.

On 2026-12-22, with the synthetic corpus, deterministic embeddings and the first five
results (keyword 48, hybrid 37 queries with the entry returned):

| Cards (passage / snippet / more, response budget) | Keyword: half shown | Keyword tokens, median / p95 | Hybrid: half shown | Hybrid tokens, median / p95 |
| --- | ---: | ---: | ---: | ---: |
| Before (200 / 200 / 120) | 27.1% | 1,127 / 1,301 | 35.1% | 540 / 1,197 |
| 600 / 200 / 120, no budget | 52.1% | 1,500 / 1,760 | 45.9% | 706 / 1,663 |
| 1,200 / 200 / 120, 1,200 | 91.7% | 1,378 / 1,558 | 67.6% | 748 / 1,454 |
| **1,200 / 200 / 120, 2,400 (chosen)** | **91.7%** | **1,577 / 1,762** | **67.6%** | **929 / 1,651** |
| 1,200 / 200 / 120, no budget | 91.7% | 1,965 / 2,345 | 67.6% | 943 / 2,241 |
| Complete response | 91.7% | 5,511 / 6,419 | 75.7% | 3,056 / 6,321 |

Showing the whole first passage is what moves coverage; a budget past the first two
results, longer `more` snippets (300) and longer short snippets (300) added nothing
here, because the expected entry is usually first. The 2,400 budget leaves room for a
second-ranked entry. These are 50 questions with deterministic vectors: the choice has
not been checked on BEIR or with a real embedding model. Saving responses at the next
staging quality run and scoring them here checks it without loading anything again.

## Files

- `corpus.ts`: the corpus and the questions. `corpus.test.ts` checks that every range
  holds its answer and that the corpus is the same on every build.
- `scoring.ts`: pure scoring. `scoring.test.ts` covers it, including a pass through
  the exported model projection.
- `report.ts`: the Markdown report.
- `card-budget.ts`: reprojects saved search responses under candidate card budgets
  and reports coverage next to size (see [Card budgets](#card-budgets)).
- `indexing.ts`: the indexing loop. It claims one index job at a time and stops the run
  when a job cannot be read, embedded or completed. `indexing.test.ts` covers it with a
  stand-in queue.
- `run.ts`: database, searches, and the check that the whole corpus was indexed.
- `beir.ts`: the BEIR runner (datasets, embedding cache, saving, indexing, searches,
  report).
- `beir-datasets.ts`: dataset list, licenses, download with MD5 check, and the BEIR
  file parsers.
- `beir-sampling.ts`: seeded query sampling and the nested corpora.
- `beir-metrics.ts`: recall, nDCG, MRR and the exact in-memory reference.
- `beir-embedding-cache.ts`: the float16 embedding cache and dimension truncation.
- `beir-embed.ts`: filling the cache within the budget (paced, retried, recorded before
  caching), and the free local embedder.
- `beir-lock.ts`: the one-process-at-a-time lock the cache, the ledger and downloads use.
- `beir-budget.ts`: token counting, prices, the spend ledger and the budget check.
- `beir-report.ts`: the Markdown report of a BEIR run.

Each `beir-*.ts` file has a `.test.ts` next to it; none of them uses the network, a
database or a paid call.

The unit tests need no database: `bun test ./scripts/knowledge-retrieval-eval/`.
