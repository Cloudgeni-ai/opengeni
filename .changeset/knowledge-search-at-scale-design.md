---
---

A design record for Knowledge search at large-company scale (`docs/design/knowledge-search-at-scale-2026-12.md`), with the prototype scripts it measured. Nothing changes behaviour. It adds the scale harness's finding that keyword mode requires every query word (BEIR FiQA keyword recall@10 1.7%), so the first rollout step also makes keyword mode match any meaningful word, and it records that `pg_stats` is unreadable to the search function under FORCE row-level security, so common words are found with a capped probe over what the reader can see.
