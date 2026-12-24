Stacked on #9514, #9526 and #9510.

A turn asks about 30 times to have its history saved. Each time it worked out the whole conversation again from the run's items: it paired calls with results and then took what wasn't saved yet. The run now keeps the conversation as one list that only grows, and a save looks only at what was added.

**How it works**
- The loop adds a model response in one place (`RunState.addResponse`), as one unit. An answer is added before its items are announced, so the save that carries its usage finds it there. A response with calls is added once every call has its result.
- The rules for an item (a call without a result, the reasoning before it, a call id used twice) are applied when it is added (`UnsavedHistory`).
- The code that saved an answer before the SDK had added it to its own list is gone.
- The comparison with what is saved stays for one release and still stops the turn on a difference. It now also counts: `opengeni_worker_saved_history_turns_total`, `outcome="checked"` once per turn attempt and `outcome="changed"` on a difference, which is logged with the item's position and type and never its content. The next PR removes most of it, once a release has run with these numbers.

**Unchanged:** stored rows and their positions, the database, model requests, events, and which saves must succeed.

**One timing difference:** an answer that holds a compaction item, an unfinished hosted call or a provider-side tool search is now saved in the same transaction as its usage. Until now it was saved right after it.

**Proof**
- The transcript check of #9541, against the version before this change: 101 chats, no difference in requests, events or stored rows. Of 275 requests, 224 are equal byte for byte; the others hold ids or times made during the run and are equal once those are replaced.
- The old computation stays in a test as the reference (`history-append-equivalence.test.ts`). Both write the same rows at the same positions on 600 random turns with parallel calls, repeated call ids, cut outputs, replies cut off halfway, turns stopped with calls open, approvals beside finished calls, tool searches, workers shut down before a save, and chats that already held a call without a result.
- Tests now freeze every history item, nested values too, when it joins the history (`scripts/test/frozen-history.ts`, a test preload that covers every test that runs the loop, and the transcript check). Code that changes a saved item fails at that line. The product freezes nothing.
- Three deliberate mistakes in how the loop adds an answer are each caught by `agent-loop.test.ts`.
- 1,106 affected test files ran on a busy shared machine. Six failed there. Five pass when run alone. The last, `recording-transcribe-track`, fails on that machine without this change too, so CI has to show it green. `prompt-prefix-invariant.test.ts` passes (467 tests).
- CPU of the history work alone in one turn, without model and database, median of three runs: 300 model calls 707 ms before, 427 ms after; one run of 1,200 calls 7.9 s before, 5.1 s after. The comparison that stays is most of what is left.

**Known and deliberate:** if a chat's input held a call without a result and a later call reused its id, the old code paired the new result with the old call. The new code keeps the new pair. It can't happen in a turn, because the input is repaired when it is read.

**Rollback:** revert. Stored data is the same, and a turn started by either version can be continued by the other.
