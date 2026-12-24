---
"@opengeni/runtime": minor
---

A run keeps its conversation as one list that only grows, instead of working it out again each time it is read. Model requests and stored history are unchanged. `repairHistoryProtocolItems` takes an optional second argument: the call ids a conversation has used (`UsedCallIds`), for items added to a conversation that is repaired already.
