---
"@opengeni/worker-bundle": patch
---

When an account says it is out of capacity but its stored state can't be updated, that refusal now counts toward the turn's limit on account changes. Before, it was treated as an ordinary shortage and had no limit of its own.
