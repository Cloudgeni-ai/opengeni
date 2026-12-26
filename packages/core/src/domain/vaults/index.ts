/** Vaults and secret references: the only import point for the vault domain. */
export { buildMissingSecretAskCard } from "@opengeni/contracts";
export { isVaultError, VaultError, vaultErrorFromDatabase } from "@opengeni/db";
export {
  intersectProviderOperations,
  providerOperationsForMode,
  storedProviderOperations,
  toVaultItem,
  toVaultItemSummary,
  toVaultSummary,
  vaultCanManage,
  vaultCanWrite,
  vaultItemReferences,
  vaultWriteAuthority,
  type VaultCallerAuthority,
} from "./mapping";
export {
  effectiveProviderOperations,
  type ProviderWriteOperation,
  type ProviderWriteOutcome,
} from "./provider-writes";
export {
  chooseSecretCandidate,
  createSecretResolver,
  type SecretResolverOptions,
} from "./secret-resolver";
export {
  answerNotSavedMessage,
  newSecretsVaultProblem,
  saveInNewSecretsVault,
  vaultItemNamed,
} from "./new-secrets-vault";
export { noteSecretReferencesSaved } from "./saved-references";
export {
  resolveServiceConnectionHeaders,
  serviceConnectionCredentialReferences,
  ServiceConnectionCredentialError,
  type ServiceConnectionCredentialDeps,
  type ServiceConnectionHeaderInput,
} from "./service-connection-credentials";
export type { VaultRequestActor, VaultServiceDeps } from "./types";
export { getVaultItemApproval, revokeVaultItemGrant, setVaultItemApproval } from "./use-approvals";
export {
  createVaultService,
  vaultActorIsApiKey,
  type ChosenVaultPasskeyResult,
  type VaultService,
} from "./vault-service";
