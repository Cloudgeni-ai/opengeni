---
"@opengeni/runtime": minor
"@opengeni/db": minor
---

Removed the code that restored a paused run from a saved Agents SDK run state. A pause has stored its open calls and a resume has run them directly for months, so nothing used it.

- `@opengeni/runtime`: `restoreInterruptedRunState`, `compactMcpResultCustomDataRunState`, `projectRejectedProviderArtifactsFromSerializedRunState`, `serializedRunStateHasOpaqueProviderArtifact` and `extractOpenSuffixFromSerializedRunState` are gone, and `prepareRunInput` and `runAgentStream` take message input only. `maxTurnsExceededRunState` is now `isMaxTurnsExceeded` and returns a boolean.
- `@opengeni/db`: `providerArtifactInvalidation` no longer takes a `runStateId`.
