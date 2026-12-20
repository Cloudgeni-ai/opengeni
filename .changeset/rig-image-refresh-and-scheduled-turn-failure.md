---
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
"@opengeni/observability": patch
---

An organization or personal Sandbox Environment's provider image is refreshed again when a chat in another workspace uses it. The refresh now reads the version in the workspace its rows live in, which the turn's materialized environment names (`homeWorkspaceId`). Before, it looked in the chat's workspace, never found the version, and asked again on the next turn every day. A verification whose version or change is not in its workspace now fails as `RigVerificationTargetNotFoundError`, whose wording the logs keep.

A scheduled run whose turn failed keeps the turn's failure code, its `recoveryHint`, a capacity wait's reason and, for a subscription refusal, its refusal class and model, in the new `scheduled_task_runs.turn_failure` column; `error` stays `scheduled_turn_failed`. A schedule whose turn found no subscription whose plan includes its model now pauses itself and tells its owner to choose another model or connect a subscription that includes it, since every later run fails the same way. Failures that clear by themselves, such as usage limits, keep the schedule running as before.
