---
"@opengeni/runtime": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
"@opengeni/agent-proto": patch
"@opengeni/contracts": patch
---

Work nobody waits on gets its own effort profile, goal completion names what was checked, and browser and computer entry tools follow what the machine can open.

- An unattended session or a child session no longer gets the reply-latency guidance (fewest tool calls, stop optional verification, opening-update timing). Instead it checks every stated requirement, and the goal's success criteria, against the final state before finishing. Goal continuation turns say no person is waiting on them. Open Slack and Teams agent chats, where the asker waits on each reply, keep the interactive guidance.
- `goal_complete` takes an optional `requirementChecks` list (each requirement and how it was checked), appended to the ledger evidence. A goal with success criteria and no checks returns an error asking for them instead of completing.
- A Connected Machine agent reports `browser_engine_missing` in its Hello when it finds no browser its managed browser could launch. On a Connected Machine without a capturable display, or without a browser engine, `computer_open` or `browser_open` is searchable rather than in the first request, so a task does not start with an open that fails; another machine stays reachable through search.
