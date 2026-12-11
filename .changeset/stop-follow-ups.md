---
"@opengeni/db": patch
"@opengeni/react": patch
---

Stop follow-ups. A second Stop now holds new intent that arrived after the first one (for example another agent's message) when no turn had started in between: it waits for the next turn, as everything else the stopped work leaves behind does. Before, it could start a turn after the second Stop. A `/compact` asked for before a Stop no longer starts a compaction turn once the stopped response settles; a `/compact` sent after the Stop runs as usual, and the forced compaction a model switch needs to leave Codex's checkpoint is kept.

In `@opengeni/react`, `Composer.StopButton` works again in custom composers that use their own send control: under `runControl="stop"` it shows the standalone Stop while the conversation works. Beside `Composer.SendButton`, which turns into Stop, it still renders nothing, so a layout never shows two Stops. It is no longer deprecated.
