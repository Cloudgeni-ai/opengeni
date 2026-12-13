---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/sdk": patch
---

Session list totals read with `scheduledRuns: "group"` now count each automation's runs once in `groups[].chats`, as the folded project page lists them, so a project's count matches its rows, and say so with a new `totals.scheduledRuns: "group"` receipt. Without the fold each run still counts on its own and the receipt is absent. `scheduledTaskIdOf` and `scheduledRunsOf` move to `@opengeni/react/session-list-model` so native lists fold runs by the web rail's rule, and the native session row shows how many runs an automation's row stands for. The phone app's chats menu now folds automation runs into one row, as the web rail does.
