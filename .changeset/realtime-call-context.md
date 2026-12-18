---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/runtime": patch
---

Realtime voice calls get three fixes. Messages from other agents and finished-worker results that wait for the session agent during a call now reach the voice as labelled, silent context it must not say as its own status. A turn that ends with `wait_for_input` now gives the call its `reply` as the turn's answer even when no person's message started the turn, such as the turn that placed an agent call; `turn.completed` still records `reply` only for a turn that answers a person's message. A delegation that repeats the call's latest delegation word for word, while that work is still running and the person has said nothing new, no longer restarts the work: the running turn answers through the newest delegation instead. A call now starts with only the earlier conversation (the person's words and the assistant's replies): the compaction checkpoint summary is no longer replayed as if the person said it, the agent's developer context items are no longer replayed as voice instructions, and the voice instructions say that history may be out of date rather than calling it authoritative.
