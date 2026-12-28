# Full access in this workspace

A session can have full access in its own workspace only. No system prompt text or
tool description changes, and a session without the new level reads exactly what it
read before.

What the model sees differently, only in a session with this level:

- The `[Opengeni permissions]` line says that changes in this workspace run at once,
  that anything outside it, giving more access, handling secrets, spending credits and
  deleting the workspace wait for the person's yes, and that connected apps keep their own
  settings.
- The refusal of an app action that asks and wasn't allowed says so and to call it again
  once. Where nobody can answer it says that instead, and to tell the person.
- When a session tool finds no such chat, the hint about another workspace ends with "the
  person is asked first".

Size in tokens, GPT (o200k_base) and Claude: the line 90 and 130 (the one for full access
everywhere is the line it stands in for), not allowed yet 49 and 67, nobody to ask 38 and
56, the hint 85 and 127.
