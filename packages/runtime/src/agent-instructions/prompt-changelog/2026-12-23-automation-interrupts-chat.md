# Automations can interrupt the chat they continue

An automation's `steer` only takes over a turn its own earlier run started, so
a run for an incoming message waited for whatever a person or another agent had
the chat doing. Agents can now choose that it doesn't wait.

What the model sees differently, only where these tools are loaded or listed:

- `scheduled_tasks_create` and `scheduled_tasks_update`: `overlapPolicy` takes
  one more value, `interrupt`, and its description one more part between
  `steer` and `buffer_one` (79 tokens per tool, o200k). The other values, their
  descriptions and the default are unchanged.
- `scheduled_tasks_list` and `scheduled_tasks_get` answer `interrupt` for such
  an automation. `scheduled_task_runs_list` gives its runs a `steerOutcome`:
  `interrupts`, or why the run waited (`waits_no_access`,
  `waits_personal_machine`, `waits_own_event`).
- A run that may interrupt its chat has one more paragraph in its own message
  (`SCHEDULED_OCCURRENCE_INTERRUPTS_GUIDANCE`): after its instructions, finish
  the work it cut into and answer any message still without an answer, and use
  `NO_REPLY` only when nothing of that is left. Without it, "the instructions
  below are the task for this turn" could leave a person's request undone. It
  is written when the run is delivered; other runs read the same as before.
- A question that was answered, but whose turn could not resume because access
  was withdrawn, shows the answer as its result when a Steer replaces it. It
  used to say the outcome was unknown.
- Two refusals: runs that open a new chat each time can't interrupt one, and
  the identity the runs act as must be allowed to control the chat.

The HTTP API and SDK say it as `steersAnyTurn` beside `overlapPolicy: "steer"`.
The tools don't, because a new property changes a tool's shape and a running
chat would be sent the changed tool. A new enum value only widens it.

Cache: no system prompt text changes. A chat whose prompt epoch lists these
tools keeps their earlier text, bytes and order until its next epoch; with lazy
tool search a load made earlier replays as it was loaded. Covered on every wire
in `apps/worker/test/prompt-prefix-invariant.test.ts` ("automations that
interrupt"), with the API's real registrations.
