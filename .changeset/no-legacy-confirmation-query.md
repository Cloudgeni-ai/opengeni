---
"@opengeni/db": minor
"@opengeni/worker-bundle": patch
---

A turn no longer looks for answered `remember` confirmations from before the move to Knowledge entries. No tool can ask such a question any more, so the query found nothing. An old chat that still offers `remember_confirm` can finish an answered one as before. `@opengeni/db` no longer exports `recoverLegacyKnowledgeConfirmations`.
