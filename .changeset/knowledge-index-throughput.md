---
"@opengeni/worker-bundle": patch
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/core": patch
---

Knowledge vector indexing keeps working while work remains and takes turns between organizations. One pass used to embed at most 2 jobs of 32 chunks every 15 seconds (256 chunks per minute), in strict oldest-first order, so one large import held back every other organization's new entries. A pass now runs rounds until nothing is due or its time budget is spent, paced by a chunk rate (1,000 chunks per minute by default) that holds across passes and control workers: a pass waits before every round, the first included, until the rate allows it, and a rate below the configured round sends smaller requests, and the claim gives one place to the longest-waiting job and the others to one job per organization in turn. Every per-batch gate (funding, allowances, usage limits, EU residency) is unchanged. New settings: `OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` (4), `OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST` (32), `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS` (180000; 0 restores one round per pass) and `OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE` (1000; set it from your embedding endpoint's rate limit, 0 removes the cap). New control-worker metrics: `opengeni_knowledge_index_chunks_embedded_total`, `opengeni_knowledge_index_jobs_total`, `opengeni_knowledge_index_passes_total`, `opengeni_knowledge_index_oldest_due_wait_seconds` and `opengeni_knowledge_index_due`. A locked job never hides a due job behind it from the claim. Migrations 2030 and 2031 are rolling.
