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
  questions. The model copy keeps the first 200 characters of the best chunk and 120 of
  each other one, which reach the answering sentence in 6%.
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
published MD5 and never committed. Licenses as BEIR distributes them:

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
  has no credential. `--embeddings deterministic` swaps in the local token-hash vectors
  to check the mechanics for free; its vector and hybrid numbers say nothing about
  quality.
- **The cache.** Every text is embedded once at 3,072 dimensions and stored as float16
  under `~/.cache/opengeni-knowledge-eval/<model>-3072/`, keyed by SHA-256 of the model
  and the exact text, so reruns cost nothing. The 1,536 and 1,024 runs take the first
  1,536 or 1,024 values and scale them back to unit length, which is what
  text-embedding-3 models return when asked for fewer dimensions. Each size is indexed
  through the real indexing pass (a job indexed with another size is due again), so
  storage and search see vectors of that size. The cache needs about 6.2 KB per chunk:
  0.45 GB for FiQA, 6.4 GB for Natural Questions at 1 million.
- **The budget.** Before any paid call the uncached texts are counted with the
  cl100k_base tokenizer (`gpt-tokenizer`, the tokenizer of text-embedding-3) and
  priced (text-embedding-3-large $0.13 per million tokens; other models need
  `--price-per-million`). The run is refused when the spend already in
  `~/.cache/opengeni-knowledge-eval/spend-ledger.jsonl` plus the estimate would pass
  `--budget-usd` (default $25). Each paid request is added to that ledger with the
  provider's token count, and checked again before it is sent. `--estimate-only`
  prints the count and the price and calls nothing.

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

### First results: one laptop run, keyword only

One run on 2026-12-19, on top of commit `5804897352`, on the laptop and database
described in [the scale benchmark](../../docs/benchmarks/knowledge-search-scale.md#first-results-one-laptop-run).

**No real embeddings were used.** The local configuration resolved to an Azure OpenAI
resource whose only deployment is a chat model, so the first embedding request failed
with `DeploymentNotFound`. Per the rules above the run stopped there; no other
credential was used. Embedding spend: $0, and the spend ledger is empty. So there are
no vector or hybrid quality numbers yet, and no 3,072 / 1,536 / 1,024 comparison.
Rerun with a configured embedding deployment (text-embedding-3-large: about $16 for
FiQA plus Natural Questions up to a million passages).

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

## Files

- `corpus.ts`: the corpus and the questions. `corpus.test.ts` checks that every range
  holds its answer and that the corpus is the same on every build.
- `scoring.ts`: pure scoring. `scoring.test.ts` covers it, including a pass through
  the exported model projection.
- `report.ts`: the Markdown report.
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
- `beir-budget.ts`: token counting, prices, the spend ledger and the budget check.

Each `beir-*.ts` file has a `.test.ts` next to it; none of them uses the network, a
database or a paid call.

The unit tests need no database: `bun test ./scripts/knowledge-retrieval-eval/`.
