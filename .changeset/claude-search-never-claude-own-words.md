---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Claude no longer reads Opengeni's inert search text as its own earlier words. A Claude web search that can no longer continue never ran and is left out of later requests, and a search result that cannot be sent back natively becomes a labelled search record in the next user message instead of text in Claude's reply. Claude had copied that text into its next visible message. Searches stored before this change keep exactly what their earlier requests sent, so no conversation loses its prompt cache.
