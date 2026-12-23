---
"@opengeni/db": minor
"@opengeni/core": minor
"@opengeni/api-router": patch
"@opengeni/sdk": patch
---

Nothing reads the tables of the first Knowledge store any more, so a later release can drop them. Undoing an automatic learning activation no longer needs them, and works again where the database owner is not a superuser. Migration 2152 stops with instructions on an installation that still has files or Knowledge entries from the removed Google Drive source sync (docs/knowledge.md).

The old `remember_confirm` tool, which some chats still list, now answers that the confirmation is unavailable: every question it could finish was answered or has expired. `@opengeni/db` no longer exports `confirmLegacyKnowledge`, `confirmLegacyInstruction`, `resolveGovernedLearningEvidenceOrigin` and `GovernedLearningEvidenceOrigin`; `@opengeni/core` no longer exports `governedLearningEvidenceIsSlackDerived` and `governedLearningSlackImportance`, and `publishGovernedLearningEventToSlack` only takes undo receipts.

The SDK's `listCompanyBrainKnowledgeProposals` keeps working and always returns an empty list: change proposals belonged to the first Knowledge store, and nothing makes them any more. `@opengeni/db` no longer exports its own `listCompanyBrainKnowledgeProposals`.
