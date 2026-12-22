export { isPrivateAddress } from "@opengeni/network";
export { connectionMetadataMatchesBinding } from "./connection-token-resolver/binding";
export {
  normalizedCredentialHeaders,
  BROKERED_CREDENTIAL_SHAPE_HINT,
  brokeredCredentialBundleProblem,
} from "./connection-token-resolver/credential-headers";
export {
  ConnectionRefreshHttpError,
  ConnectionNotRefreshableError,
  refreshOAuthConnectionCredential,
  type RefreshClientSources,
} from "./connection-token-resolver/oauth-refresh";
export * from "./connection-token-resolver/resolver";
export type {
  ConnectionCredentialForBroker,
  ConnectionCredentialLookupInput,
  ConnectionTokenRefreshInput,
  ConnectionStatusGuard,
  ResolveConnectionCredentialResult,
  ResolveConnectionCredentialInput,
  ConnectionBrokerDeps,
  PermanentConnectionRefreshFailure,
  ConnectionTokenResolverOptions,
  CredentialReferenceResolution,
  ConnectionNeedsReauth,
  RefreshTransportOptions,
} from "./connection-token-resolver/types";
