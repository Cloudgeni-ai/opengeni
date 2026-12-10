---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Retiring a completed tool call's receipt no longer reads the turn's history while every event append of the session waits.

- The call/result proof looks the pending calls up by a new `session_history_items.tool_call_id` column, derived by a trigger on every write and indexed (migrations 1979 and 1980), instead of reading the turn newest-first until both items were found. Before, a call whose pair was not written yet (a native tool search completes before the agent history holds its pair) read the entire turn under the session's append fence on every checkpoint, which held up the session's event appends for seconds on long turns.
- The turn history sink carries a completed call's ID on every later history write until one makes its result durable, so the write that adds the pair also retires the receipt. Before, that write did not name the call and the receipt stayed until the turn settled, making every later settlement check read the turn too.
- Rolling migration 1981 retires the completed receipts earlier releases left behind whose call and result are already in their turn's history.
