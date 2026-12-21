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

The unit tests need no database: `bun test ./scripts/knowledge-retrieval-eval/`.
