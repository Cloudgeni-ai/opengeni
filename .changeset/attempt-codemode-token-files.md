---
"@opengeni/runtime": minor
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
"@opengeni/codemode": patch
---

On managed sandboxes the Codemode bearer file now belongs to one turn attempt instead of one chat. Every command a turn runs names that attempt's own file in `OPENGENI_CODEMODE_TOKEN_FILE`, and the attempt seeds and renews only that file. A process left running keeps its own attempt's bearer after the attempt ends, so its Codemode calls get the `agent_attempt_caller_stale` refusal instead of following whichever turn wrote last; this matches Connected Machines, where each command already receives its own attempt's bearer. Files of other attempts are removed once their bearer has expired (65 minutes without a write). Commands a person runs through the app (terminal, file and Git operations) name no bearer file, like the box's terminal server.

- `codemodeTokenFileForSession(manifestFile, sessionId)` is replaced by `codemodeTokenFileForAttempt(manifestFile, { sessionId, attemptId })`, and `codemodeTokenFileFromEnvironment` takes the same `{ sessionId, attemptId }` owner.
- `buildOpenGeniAgent` requires `codemodeTokenAttemptId` together with `codemodeTokenSeed` and `codemodeTokenSessionId`.
