---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/sdk": patch
---

Session list totals read with `scheduledRuns: "group"` add `groups[].foldedChats`: the rows the folded project page lists, with each automation's runs counted once, so a project's count can match its rows. `groups[].chats` is unchanged and still counts each run on its own. `scheduledTaskIdOf` and `scheduledRunsOf` move to `@opengeni/react/session-list-model` so native lists fold runs by the web rail's rule, and the native session row shows how many runs an automation's row stands for. The phone app's chats menu now folds automation runs into one row, as the web rail does.
