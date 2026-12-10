# A wait's deadline wake says when a person was already answered

A person's turn deliberately leaves a `wait_for_input` wait held, so its
deadline still wakes the agent to recheck what it waited for (CI, a deploy, a
background command). When the person's answer turn ended after the deadline,
that wake arrived as a `session_wait_timeout` input saying "The wait_for_input
timeout elapsed without newer input." That was false, and agents re-announced
the answer they had just given.

The input now states the facts when a human or API turn finished after the
wait began: when the person wrote, when the answer turn finished, not to repeat
that answer, and to recheck only what it was waiting for (the wait's own
reason). Its payload gains `answeredPerson` (`turnId`, `messageAt`,
`finishedAt`). Without such a turn the summary and payload are byte-identical.

The `wait_for_input` description said a turn that only answered a question
past the deadline "may end without a new wait", which read as if nothing
followed. It now adds that the deadline still wakes the agent once.

Size: no prompt module changes. The tool description grows by 76 bytes. The
new timeout summary is about 300 bytes plus the wait's reason, only in the
answered case.

```text
- If less than the schema minimum remains or the deadline has passed, a turn that only answered a question and consumed no other machine input may end without a new wait; otherwise register a valid wait if still needed and say how the deadline changed.
+ If less than the schema minimum remains or the deadline has passed, a turn that only answered a question and consumed no other machine input may end without a new wait, and the deadline still wakes you once to recheck what you were waiting for; otherwise register a valid wait if still needed and say how the deadline changed.
```
