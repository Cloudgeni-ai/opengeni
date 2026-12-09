---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A sandbox request a turn left open no longer pins its box after a Stop, a Steer, or a turn that ended after an earlier attempt paused or waited. The database now marks a turn's open requests as orphaned when the turn finishes (or when an attempt loses its worker), in the closing transaction, and refuses an open, unmarked request of a finished turn at commit. Drains, captures and containment decide from that mark instead of a list of attempt outcomes. Migration 1899 marks existing requests of finished turns.
