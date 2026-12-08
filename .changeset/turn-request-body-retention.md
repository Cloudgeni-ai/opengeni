---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A long agent turn no longer keeps every earlier model request body alive. The per-run model-context snapshot cache reused the previous request body's chunk strings for the shared prefix of the next body. Each chunk is a substring of the body it was cut from, and on Bun a substring keeps its whole parent string alive, so a run with many model calls retained the sum of all its request bodies (quadratic in the run's length) instead of the latest one. Reused prefix chunks are now sliced from the latest body; digests, chunks and byte counts are unchanged.

A pooled database connection also no longer keeps its last finished transaction alive. postgres.js set each connection's close handler to a closure over the transaction callback and left it in place after the transaction ended, so every pooled connection held its last transaction's state (for an agent turn, including that snapshot cache) until its next transaction. The pinned postgres.js patch now clears the handler when the transaction ends.
