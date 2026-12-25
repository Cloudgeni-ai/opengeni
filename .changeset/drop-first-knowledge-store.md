---
"@opengeni/db": minor
---

Drops the 16 tables of the first Knowledge store and the routines that only served them (migration 2153). Knowledge entries, Skills and instructions replaced it, and no release since migration 2152 reads or writes these tables. The receipts of learning activations stay. The migration stops, and changes nothing, if a claim that was applied or approved would be lost; `docs/knowledge.md` ("Claims that exist nowhere else") says what to do then. The Drizzle tables `knowledgeChangeProposals`, `knowledgeClaimEvidence`, `knowledgeClaimRelations`, `knowledgeClaimReviews`, `knowledgeClaims`, `knowledgeDocumentVersions`, `knowledgeEntities`, `knowledgeEntityAliases`, `knowledgeFacts`, `knowledgeLifecycleEvents`, `knowledgeOperationReceipts`, `knowledgeProviders`, `knowledgeSourceAclVersions`, `knowledgeSourceObjects`, `knowledgeSources` and `knowledgeSyncRuns` are no longer exported.
