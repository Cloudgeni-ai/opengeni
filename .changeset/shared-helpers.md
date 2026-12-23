---
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/interaction": minor
"@opengeni/tool-gateway": minor
"@opengeni/vaults": minor
---

Small helpers that were copied between files now have one home. Exports that were only another copy are gone. `@opengeni/contracts/values` has a replacement with the same result for each:

- contracts: `escapeSlackText` is `escapeXmlText`. `normalizeCompanyProfileStableKey`, `normalizePreferenceRegistryStableKey`, `normalizeWorkspaceInstructionPolicyRoleKey` and `normalizeWorkspaceLearningSourceKind` are `normalizeStableKey`. `secretNameKey` and `vaultProviderWireNameKey` (also under `/vault-provider-wire`) are `nameKey`. `sessionGoalUtf8Bytes` and `workspaceControlUtf8Bytes` (also under `/workspace-control-event`) are `utf8ByteLength`. `stableJson` keeps its name.
- core: `compareCodeUnits` (also under `/editable-artifacts`) keeps its name.
- db: `isPlainJsonObject` is `isRecord`.
- interaction: `canonicalJson(value)` is `JSON.stringify(canonicalJsonValue(value))`.
- tool-gateway: `compareCanonicalStrings` is `compareCodeUnits`.
- vaults: `nameKey` keeps its name.
