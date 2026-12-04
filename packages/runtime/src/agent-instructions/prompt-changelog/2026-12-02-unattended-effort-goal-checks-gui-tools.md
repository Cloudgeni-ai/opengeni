# Unattended effort profile, goal requirement checks, placement-aware entry tools

Work no person waits on (a session that started unattended, or a child
session whose result goes to its parent agent) no longer gets the guidance
written for a person waiting on each reply. "Match effort to the request"
selects its variant from the frozen session fact `noPersonWaiting`: instead of
"the fewest tool calls ... do not verify beyond what the question needs" it
says that an incomplete result costs more than extra checks, so the agent
checks every stated requirement (and the goal's success criteria when goals
are on) against the final state before finishing. The same sessions drop the
verification rule's "Stop optional verification once sufficiently verified"
sentence and the two opening-update timing sentences (20 seconds, web search).
Interactive sessions render the same bytes as before. The legacy composition
(sessions without an agent config) is unchanged.
An unattended chat whose asker still waits on each reply (an open Slack or
Teams agent chat, frozen as `_opengeniReplyAwaited` in its metadata) keeps the
interactive effort guidance. When a person writes in a chat that started
unattended, the attendance note adds "They wait on your reply, so keep checks
proportionate to the request." (+70 bytes, that turn's input only).

Modular text with `noPersonWaiting` (all capabilities). The locked
all-resources comparison with the legacy prompt is an attended session, so
these edits are not part of its sentence diff:

```text
- Scale the work to what the user asked.
- A simple question or lookup gets a direct answer from the fewest tool calls that establish it; do not verify beyond what the question needs.
- Reserve audits, second sources, extra verification, documents, apps, and visuals for requests that need them, and offer them in one sentence when they would clearly help.
- Waiting is the user's main cost.
- Larger or riskier work, and research or comparison questions, still get the full effort they need.
- Skip the opening update when you expect to answer within about 20 seconds.
- Web searches take several seconds each, so before searching the web, write the opening update in a few words.
- Stop optional verification once sufficiently verified, without dropping the full completion audit or required evidence.
+ Scale the work to what was asked.
+ No person is waiting on each reply, so an incomplete result costs more than extra checks: before finishing, check every stated requirement and the goal's success criteria against the final state.
+ Reserve documents, apps, and visuals for requests that need them.
```

The goal continuation input's first line now says no person is waiting on
that turn and that the goal's success criteria, not reply speed, set the
verification bar, so an attended chat's continuation turns are not held to
the interactive effort guidance either.

`goal_complete` asks for each stated requirement or success criterion with how
it was checked (`requirementChecks`).

Why it is general: the variant follows only whether a person waits on each
reply, read from session state frozen at create (the unattended create option,
the open-agent chat surface and the parent session), never from a task or
workload.

Size: unattended sessions with every capability shrink by 492 bytes; child
sessions shrink by the same profile swap. The continuation input grows by 110
bytes per continuation turn. The `goal_complete` description grows by 120
bytes, plus the optional `requirementChecks` field in its schema. On a
Connected Machine without a capturable display or a browser engine,
`computer_open` (about 1.9 KB) or `browser_open` (about 3.2 KB) leaves the
first request.
