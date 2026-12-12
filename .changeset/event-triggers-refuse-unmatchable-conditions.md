---
"@opengeni/core": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
---

Saving an automation refuses an event trigger that could never fire, instead of storing it and never running. A condition is refused when none of the trigger's event types carry its field, or when its value can never equal what that field holds: the text "true" for a field that is true or false, equals on a list (use contains) or on an object of more fields, contains on a field that isn't text or a list, and true or false for one of every event's text fields (`subject`, `summary` and the like). A "This workspace" trigger is also refused for an event type the workspace never sends. The error names the trigger and condition and what to pass instead, such as `Trigger 1, condition 2: data.recordedByYou is true or false, so "true" never matches it. Pass true or false without quotes.`

Only what a source declares is checked. "This workspace" declares every field its events carry and their kinds; GitHub, Slack and Gmail declare the kinds of the fields their catalogs name and leave other fields and types open; webhook and MCP sources are not checked beyond every event's own fields. `RecordingEventData` now names every key a recording event carries (`purpose`, `startedAt`, `trackCount`, `interrupted`, a null `versionId`, and the `deleting` state of `recording.deleted`), and the database writes recording events through it.
