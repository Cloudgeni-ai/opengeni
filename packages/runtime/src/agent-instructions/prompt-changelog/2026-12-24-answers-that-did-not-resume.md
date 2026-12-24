# Answered questions read the same on every path

An agent whose question a person answers with "Let the agent decide" learns
what to do from a note in the question's result. Only one of the three places
that write that result added it, and it was not the one an ordinary resume
uses, so agents mostly didn't get it. All three now share
`humanInputAnswerToolResult` in `@opengeni/contracts`.

What the model sees differently, only in results stored from now on:

- "Let the agent decide" always carries `HUMAN_INPUT_AGENT_DECIDES_NOTE`:
  choose, continue, and say in one short sentence what you chose. The note's
  words are unchanged.
- A call that was approved, but whose turn could not resume because access was
  withdrawn, never ran. When a Steer replaces that turn, its result now says so
  (`APPROVED_NOT_STARTED_TOOL_CALL_RESULT_TEXT`) instead of "outcome is
  unknown", which sent agents looking for effects of a call that never happened.
  A call that a resume may have started still reads as unknown.
- A question that closed with its turn before anyone answered it, for example
  because a Steer or an interrupting automation run replaced the turn, now says
  that nobody answered and that the agent may ask again
  (`UNANSWERED_QUESTION_TOOL_CALL_RESULT_TEXT`). It read "outcome is unknown"
  too. A question an MCP server asked in the middle of its call still does.

Cache: no instruction, tool or schema changes. A result is written once and
replays as it was stored.

Size: the note adds 138 bytes to such an answer. The prompt is unchanged.
