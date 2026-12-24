import type { z } from "zod";
import { deploymentAzureEntraCredential } from "../models/azure-identity";
import { parseGcsCredentialsJson } from "./env-values";
import { SettingsSchema } from "./schema";

export const ObjectStorageSettingsSchema = SettingsSchema.pick({
  objectStorageBackend: true,
  objectStorageEndpoint: true,
  objectStorageInternalEndpoint: true,
  objectStorageSandboxEndpoint: true,
  objectStorageBucket: true,
  objectStorageRegion: true,
  objectStorageAccessKeyId: true,
  objectStorageSecretAccessKey: true,
  objectStorageForcePathStyle: true,
  objectStorageAzureConnectionString: true,
  objectStorageAzureAccountName: true,
  objectStorageAzureAccountKey: true,
  objectStorageAzureEndpoint: true,
  objectStorageAzureAuth: true,
  azureTenantId: true,
  azureClientId: true,
  azureFederatedTokenFile: true,
  azureClientSecret: true,
  azureAuthorityHost: true,
  objectStorageGcsProjectId: true,
  objectStorageGcsCredentialsJson: true,
  objectStorageGcsKeyFilename: true,
  objectStorageGcsApiEndpoint: true,
});

export type ObjectStorageSettings = z.infer<typeof ObjectStorageSettingsSchema>;

export function validateObjectStorageSettings(settings: ObjectStorageSettings): void {
  if (
    settings.objectStorageBackend === "s3-compatible" ||
    settings.objectStorageBackend === "aws-s3"
  ) {
    if (
      Boolean(settings.objectStorageAccessKeyId) !== Boolean(settings.objectStorageSecretAccessKey)
    ) {
      throw new Error(
        "OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID and OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY must both be set or both omitted",
      );
    }
    if (
      settings.objectStorageBackend === "s3-compatible" &&
      (settings.objectStorageEndpoint ||
        settings.objectStorageInternalEndpoint ||
        settings.objectStorageSandboxEndpoint) &&
      (!settings.objectStorageAccessKeyId || !settings.objectStorageSecretAccessKey)
    ) {
      throw new Error(
        "S3-compatible object storage endpoints require OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID and OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY",
      );
    }
    if (
      settings.objectStorageAzureConnectionString ||
      settings.objectStorageAzureAccountName ||
      settings.objectStorageAzureAccountKey ||
      settings.objectStorageAzureEndpoint ||
      settings.objectStorageAzureAuth !== "shared_key"
    ) {
      throw new Error(
        "S3 object storage uses OPENGENI_OBJECT_STORAGE_* S3 settings, not OPENGENI_OBJECT_STORAGE_AZURE_* settings; check OPENGENI_OBJECT_STORAGE_BACKEND",
      );
    }
    if (
      settings.objectStorageGcsProjectId ||
      settings.objectStorageGcsCredentialsJson ||
      settings.objectStorageGcsKeyFilename ||
      settings.objectStorageGcsApiEndpoint
    ) {
      throw new Error(
        "S3 object storage uses OPENGENI_OBJECT_STORAGE_* S3 settings, not OPENGENI_OBJECT_STORAGE_GCS_* settings; check OPENGENI_OBJECT_STORAGE_BACKEND",
      );
    }
  } else if (settings.objectStorageBackend === "azure-blob") {
    if (
      settings.objectStorageEndpoint ||
      settings.objectStorageInternalEndpoint ||
      settings.objectStorageSandboxEndpoint ||
      settings.objectStorageAccessKeyId ||
      settings.objectStorageSecretAccessKey
    ) {
      throw new Error(
        "Azure Blob storage uses OPENGENI_OBJECT_STORAGE_AZURE_* settings, not S3-compatible object storage settings; check OPENGENI_OBJECT_STORAGE_BACKEND",
      );
    }
    if (
      settings.objectStorageGcsProjectId ||
      settings.objectStorageGcsCredentialsJson ||
      settings.objectStorageGcsKeyFilename ||
      settings.objectStorageGcsApiEndpoint
    ) {
      throw new Error(
        "Azure Blob storage uses OPENGENI_OBJECT_STORAGE_AZURE_* settings, not OPENGENI_OBJECT_STORAGE_GCS_* settings; check OPENGENI_OBJECT_STORAGE_BACKEND",
      );
    }
    validateAzureBlobSignIn(settings);
  } else {
    if (
      settings.objectStorageEndpoint ||
      settings.objectStorageInternalEndpoint ||
      settings.objectStorageSandboxEndpoint ||
      settings.objectStorageAccessKeyId ||
      settings.objectStorageSecretAccessKey
    ) {
      throw new Error(
        "GCS object storage uses OPENGENI_OBJECT_STORAGE_GCS_* settings, not S3-compatible object storage settings; check OPENGENI_OBJECT_STORAGE_BACKEND",
      );
    }
    if (
      settings.objectStorageAzureConnectionString ||
      settings.objectStorageAzureAccountName ||
      settings.objectStorageAzureAccountKey ||
      settings.objectStorageAzureEndpoint ||
      settings.objectStorageAzureAuth !== "shared_key"
    ) {
      throw new Error(
        "GCS object storage uses OPENGENI_OBJECT_STORAGE_GCS_* settings, not OPENGENI_OBJECT_STORAGE_AZURE_* settings; check OPENGENI_OBJECT_STORAGE_BACKEND",
      );
    }
    if (settings.objectStorageGcsCredentialsJson) {
      parseGcsCredentialsJson(settings.objectStorageGcsCredentialsJson);
    }
  }
}

/**
 * The Azure Blob sign-in is chosen explicitly. A key never silently replaces
 * an identity or the other way round: a deployment that turned Shared Key off
 * must not start signing with a leftover key, and one that still relies on
 * its key must not start depending on an identity it was never given.
 */
function validateAzureBlobSignIn(settings: ObjectStorageSettings): void {
  const auth = settings.objectStorageAzureAuth;
  if (auth === "shared_key") {
    const hasConnectionString = Boolean(settings.objectStorageAzureConnectionString);
    const hasSharedKey =
      Boolean(settings.objectStorageAzureAccountName) &&
      Boolean(settings.objectStorageAzureAccountKey);
    if (!hasConnectionString && !hasSharedKey) {
      throw new Error(
        "Azure Blob storage requires OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING or OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME plus OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY, or OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity or managed_identity with OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME to sign in without a key",
      );
    }
    return;
  }
  if (settings.objectStorageAzureConnectionString || settings.objectStorageAzureAccountKey) {
    throw new Error(
      `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=${auth} signs in without a key; remove OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING and OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY`,
    );
  }
  if (!settings.objectStorageAzureAccountName) {
    throw new Error(
      `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=${auth} needs OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME, the storage account that signs user delegation SAS`,
    );
  }
  if (auth === "deployment_identity" && !deploymentAzureEntraCredential(settings)) {
    throw new Error(
      "OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity needs AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET",
    );
  }
}
