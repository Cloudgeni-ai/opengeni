// Keyless Azure Blob access. The SDK client signs in with a Microsoft Entra
// token for the deployment's own identity, and browser and sandbox URLs are
// user delegation SAS: signed with a key Azure issues to that identity, so the
// storage account can turn Shared Key access off.

import { deploymentAzureEntraCredential, type ObjectStorageSettings } from "@opengeni/config";
import {
  sharedAzureEntraAccessTokenSource,
  type AzureEntraAccessTokenSource,
  type AzureEntraCredentialConfig,
} from "@opengeni/network/azure-entra";
import type { UserDelegationKey } from "@azure/storage-blob";

/** The audience of Azure Storage data-plane tokens, the same in every cloud. */
export const AZURE_STORAGE_SCOPE = "https://storage.azure.com/.default";

/** Azure issues a user delegation key for at most seven days. */
export const USER_DELEGATION_KEY_MAX_LIFETIME_MS = 7 * 24 * 60 * 60_000;
/** Requested key lifetime when no URL needs longer. */
export const USER_DELEGATION_KEY_LIFETIME_MS = 24 * 60 * 60_000;
/** A key is replaced this long before it expires, so a URL never meets its last minutes. */
export const USER_DELEGATION_KEY_REFRESH_MARGIN_MS = 60 * 60_000;
/** Keys start this far back and end this far short of Azure's limit, for clock skew. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** While a cached key still covers a URL, a failed refresh is retried after this long. */
const FAILED_REFRESH_BACKOFF_MS = 30_000;
/** Expiry assumed for a token whose source no longer reports one. */
const UNKNOWN_TOKEN_LIFETIME_MS = 60_000;

export type AzureBlobIdentityAuth = "deployment_identity" | "managed_identity";

/** The identity the Azure Blob backend signs in as; settings validation guarantees one exists. */
export function azureBlobIdentityCredential(
  settings: ObjectStorageSettings & { objectStorageAzureAuth: AzureBlobIdentityAuth },
): AzureEntraCredentialConfig {
  if (settings.objectStorageAzureAuth === "managed_identity") {
    return { source: "managed_identity", clientId: settings.azureClientId };
  }
  const credential = deploymentAzureEntraCredential(settings);
  if (!credential) {
    throw new Error(
      "OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity needs AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET",
    );
  }
  return credential;
}

/** The shared token source for Azure Storage as this identity. */
export function azureBlobTokenSource(
  credential: AzureEntraCredentialConfig,
): AzureEntraAccessTokenSource {
  return sharedAzureEntraAccessTokenSource(credential, { scope: AZURE_STORAGE_SCOPE });
}

/**
 * An Azure SDK TokenCredential over a shared token source. The source owns
 * caching and refresh; the SDK asks again shortly before the reported expiry.
 */
export function azureBlobTokenCredential(
  source: AzureEntraAccessTokenSource,
  now: () => number = Date.now,
): { getToken(): Promise<{ token: string; expiresOnTimestamp: number }> } {
  return {
    async getToken() {
      const token = await source();
      return {
        token,
        expiresOnTimestamp: source.expiresAt(token) ?? now() + UNKNOWN_TOKEN_LIFETIME_MS,
      };
    },
  };
}

/**
 * Returns a user delegation key valid at least until a SAS's expiry. One key
 * is cached and shared; concurrent callers share one request. A key is
 * replaced an hour before it expires, and a URL that would outlive the cached
 * key gets a new one, because Azure refuses a SAS whose expiry is later than
 * its key's. While a refresh fails, a cached key that still covers the URL is
 * used and the refresh is retried after a short backoff.
 */
export type AzureUserDelegationKeySource = (sasExpiresOn: Date) => Promise<UserDelegationKey>;

export function createAzureUserDelegationKeySource(
  requestKey: (startsOn: Date, expiresOn: Date) => Promise<UserDelegationKey>,
  options: { now?: () => number } = {},
): AzureUserDelegationKeySource {
  const now = options.now ?? Date.now;
  let cached: UserDelegationKey | null = null;
  let pending: Promise<UserDelegationKey> | null = null;
  let retryAfter = 0;

  async function fetchKey(needed: number): Promise<UserDelegationKey> {
    const at = now();
    const latest = at + USER_DELEGATION_KEY_MAX_LIFETIME_MS - CLOCK_SKEW_MS;
    const expiresOn = Math.min(
      latest,
      Math.max(
        at + USER_DELEGATION_KEY_LIFETIME_MS,
        needed + USER_DELEGATION_KEY_REFRESH_MARGIN_MS,
      ),
    );
    const key = await requestKey(new Date(at - CLOCK_SKEW_MS), new Date(expiresOn));
    if (!cached || key.signedExpiresOn.getTime() >= cached.signedExpiresOn.getTime()) {
      cached = key;
    }
    retryAfter = 0;
    return key;
  }

  function shared(needed: number): Promise<UserDelegationKey> {
    pending ??= fetchKey(needed).finally(() => {
      pending = null;
    });
    return pending;
  }

  return async (sasExpiresOn) => {
    const needed = sasExpiresOn.getTime();
    const at = now();
    if (!Number.isFinite(needed) || needed <= at) {
      throw new Error("A signed URL must expire in the future");
    }
    if (needed > at + USER_DELEGATION_KEY_MAX_LIFETIME_MS - CLOCK_SKEW_MS) {
      throw new Error(
        "A user delegation SAS cannot outlive its key, which Azure issues for at most 7 days; request a shorter URL lifetime",
      );
    }
    const current = cached;
    const expiry = current?.signedExpiresOn.getTime() ?? 0;
    if (current && expiry >= Math.max(needed, at + USER_DELEGATION_KEY_REFRESH_MARGIN_MS)) {
      return current;
    }
    const usable = current && expiry >= needed ? current : null;
    if (usable && at < retryAfter) return usable;
    try {
      const key = await shared(needed);
      // A request already in flight may have asked for a shorter key.
      return key.signedExpiresOn.getTime() >= needed ? key : await fetchKey(needed);
    } catch (error) {
      if (!usable) throw error;
      retryAfter = now() + FAILED_REFRESH_BACKOFF_MS;
      return usable;
    }
  };
}
