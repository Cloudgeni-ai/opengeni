---
"@opengeni/sdk": minor
"@opengeni/react": minor
---

Error copy follows the host's language at every level. `OpenGeniMessagesProvider` now takes `formatError` and provides it to every hook and component below it, so hooks a host runs above its `OpenGeniProvider` (for example `useFileAttachments` with an explicit client) use the host's error wording too; a provider without `formatError` keeps the outer one. The default error copy is read from the message catalog (`errorMessage.*` keys), so a host's `messages` translate the generic sentences ("The request could not be accepted…") without a formatter, and a formatter that returns nothing falls back to that catalog text. The SDK adds `describeErrorMessage` and `englishErrorMessages`; `formatErrorMessage` output is unchanged.
