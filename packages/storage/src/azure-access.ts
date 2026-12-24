import type {
  BlobSASSignatureValues,
  BlobServiceClient as AzureBlobServiceClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import type { ObjectStorageSettings } from "@opengeni/config";
import {
  azureBlobIdentityCredential,
  azureBlobTokenCredential,
  azureBlobTokenSource,
  createAzureUserDelegationKeySource,
} from "./azure-blob-identity";
import { azureSdk } from "./provider-sdks";

/**
 * The Azure clients and SAS signer for the configured sign-in. Shared Key
 * signs URLs with the account key. An identity signs in with an Entra token
 * for every server-side call and signs URLs as user delegation SAS, so no
 * operation needs Shared Key.
 */
export function azureBlobAccess(settings: ObjectStorageSettings): {
  requestServiceClient: AzureBlobServiceClient;
  presignServiceClient: AzureBlobServiceClient;
  signSas: (values: BlobSASSignatureValues & { expiresOn: Date }) => Promise<string>;
} {
  const { BlobServiceClient, generateBlobSASQueryParameters } = azureSdk();
  const auth = settings.objectStorageAzureAuth;
  if (auth === "deployment_identity" || auth === "managed_identity") {
    const accountName = settings.objectStorageAzureAccountName;
    if (!accountName) {
      throw new Error(
        `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=${auth} needs OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`,
      );
    }
    const client = new BlobServiceClient(
      azureBlobServiceUrl(settings),
      azureBlobTokenCredential(
        azureBlobTokenSource(
          azureBlobIdentityCredential({ ...settings, objectStorageAzureAuth: auth }),
        ),
      ),
    );
    const delegationKey = createAzureUserDelegationKeySource(async (startsOn, expiresOn) => {
      const key = await client.getUserDelegationKey(startsOn, expiresOn);
      return {
        signedObjectId: key.signedObjectId,
        signedTenantId: key.signedTenantId,
        signedStartsOn: key.signedStartsOn,
        signedExpiresOn: key.signedExpiresOn,
        signedService: key.signedService,
        signedVersion: key.signedVersion,
        ...(key.signedDelegatedUserTenantId
          ? { signedDelegatedUserTenantId: key.signedDelegatedUserTenantId }
          : {}),
        value: key.value,
      };
    });
    return {
      requestServiceClient: client,
      presignServiceClient: client,
      async signSas(values) {
        return generateBlobSASQueryParameters(
          values,
          await delegationKey(values.expiresOn),
          accountName,
        ).toString();
      },
    };
  }
  const sharedKey = azureSharedKeyCredential(settings);
  const requestServiceClient = settings.objectStorageAzureConnectionString
    ? BlobServiceClient.fromConnectionString(settings.objectStorageAzureConnectionString)
    : new BlobServiceClient(azureBlobServiceUrl(settings), sharedKey);
  return {
    requestServiceClient,
    presignServiceClient: settings.objectStorageAzureEndpoint
      ? new BlobServiceClient(azureBlobServiceUrl(settings), sharedKey)
      : requestServiceClient,
    async signSas(values) {
      return generateBlobSASQueryParameters(values, sharedKey).toString();
    },
  };
}

function azureSharedKeyCredential(settings: ObjectStorageSettings): StorageSharedKeyCredential {
  const { StorageSharedKeyCredential } = azureSdk();
  if (settings.objectStorageAzureConnectionString) {
    const parsed = parseConnectionString(settings.objectStorageAzureConnectionString);
    if (parsed.AccountName && parsed.AccountKey) {
      return new StorageSharedKeyCredential(parsed.AccountName, parsed.AccountKey);
    }
    throw new Error(
      "Azure Blob connection string must include AccountName and AccountKey to create presigned URLs",
    );
  }
  if (!settings.objectStorageAzureAccountName || !settings.objectStorageAzureAccountKey) {
    throw new Error("Azure Blob storage requires account name and account key");
  }
  return new StorageSharedKeyCredential(
    settings.objectStorageAzureAccountName,
    settings.objectStorageAzureAccountKey,
  );
}

function azureBlobServiceUrl(settings: ObjectStorageSettings): string {
  if (settings.objectStorageAzureEndpoint) {
    return settings.objectStorageAzureEndpoint.replace(/\/+$/, "");
  }
  if (!settings.objectStorageAzureAccountName) {
    throw new Error("Azure Blob storage requires account name");
  }
  return `https://${settings.objectStorageAzureAccountName}.blob.core.windows.net`;
}

function parseConnectionString(value: string): Record<string, string> {
  return Object.fromEntries(
    value
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return index === -1 ? [part, ""] : [part.slice(0, index), part.slice(index + 1)];
      }),
  );
}
