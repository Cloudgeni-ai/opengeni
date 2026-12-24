---
"@opengeni/artifact-tool": minor
"@opengeni/capabilities": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/github": minor
"@opengeni/network": minor
"@opengeni/runtime": minor
---

Removes code that nothing in the product called any more; only tests did:

- `@opengeni/artifact-tool/reference`: `ArtifactKernelRegistry` with `ArtifactKernel`, `ArtifactKernelKind`, `ArtifactKernelDocument`, `ArtifactKernelOpenInput`, `ArtifactKernelSelection`, `ArtifactCommandBatch`, `ArtifactApplyResult`, `ArtifactCausalVector`.
- `@opengeni/capabilities`: `extractMcpToolManifest`, `McpToolManifest`, `McpToolManifestEntry`.
- `@opengeni/config`: `allocateRecordedModelListCostByClass`, `ModelRecordedListCostAllocation`, `webSearchEnvironmentVariables`.
- `@opengeni/contracts`: `AGENT_CAPABILITY_PROMPT_MODULES`, `resolveConnectorDocumentDestination`, `legacyWorkspaceConnectorDocumentDestination`, `hostMcpBindingMatchesSelection`, `HostMcpBindingSelection`, `summarizeJsonSafeAdjustments`, `unescapeSecretText`, `requestHumanInputToolParameters`, `humanInputQuestionSchema`, `resolveWorkspaceDefaultAgentIdentity`.
- `@opengeni/core`: `requireVerifiedDelegatedHumanContext`, `VerifiedDelegatedHumanContext`, `unpinnedConnectorToolPermissionAccount`, `verifyOrganizationAzureOpenAIDeployment`, `editableArtifactMaterializationKey` with its types, `retainedProcessBackgroundSettlement`.
- `@opengeni/db`: `reinstateTurnLeaseHolder`, `ReinstateTurnLeaseHolderResult`.
- `@opengeni/github`: `authorizeGitHubAppUser`.
- `@opengeni/network/azure-entra`: `azureEntraCredentialConfigured`.
- `@opengeni/runtime`: `appendGitCredentialBindingInstructions`, `oneShotGenesisTitleInputFilter`, `createFirstPartyAttemptClient`, `refreshGitProviderTokenFiles`, `gitProviderTokenRefreshCommand`, `serializedRunStateHasOpaqueProviderArtifact`, `tearDownBrowserControlServer`, `reduceModalRawOutputPage`, `readWorkspaceArchiveFromEnvelopeSessionState`.
