---
"@opengeni/react": patch
"@opengeni/sdk": minor
---

A message you type or clear just before opening another chat, reloading or closing the page is now saved. Before, the last half second of changes to a new chat's draft was lost and the old text came back; in an existing chat the same happened on reload. The SDK's `saveNewSessionDraft` and `saveComposerDraft` take request options, with `keepalive` for a save that must finish after its page is gone.
