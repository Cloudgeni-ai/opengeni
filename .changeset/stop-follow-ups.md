---
"@opengeni/db": patch
"@opengeni/react": patch
---

Stop follow-ups. A second Stop now holds new intent that arrived after the first one (for example another agent's message) when no turn had started in between: it waits for the next turn, as everything else the stopped work leaves behind does. Before, it could start a turn after the second Stop. New intent sent after a Stop but before the stopped response settles still runs. A compaction asked for before a Stop (`/compact`, the idle checkpoint or a model switch's rebuild) no longer starts a compaction turn once the stopped response settles; a `/compact` sent after the Stop runs as usual, and the next turn on another model than Codex asks for the rebuild again.

In `@opengeni/react`, `Composer.StopButton` works again in custom composers that use their own send control: under `runControl="stop"` it shows the standalone Stop while the conversation works. Beside `Composer.SendButton`, which turns into Stop, it still renders nothing, so a layout never shows two Stops. It is no longer deprecated.
