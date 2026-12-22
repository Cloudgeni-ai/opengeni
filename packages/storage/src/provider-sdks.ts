import type { ObjectStorageSettings } from "@opengeni/config";

// Literal synchronous requires remain bundle-visible, but do not initialize an
// unselected provider. Keep imports out of request methods: service startup
// prepares its selected SDK, and client construction remains synchronous.
export function s3Sdk(): typeof import("./provider-sdk-s3") {
  return require("./provider-sdk-s3.js");
}

export function azureSdk(): typeof import("./provider-sdk-azure") {
  return require("./provider-sdk-azure.js");
}

export function gcsSdk(): typeof import("./provider-sdk-gcs") {
  return require("./provider-sdk-gcs.js");
}

/** Load only the selected SDK before readiness, without constructing a client. */
export function prepareObjectStorageProvider(settings: ObjectStorageSettings): void {
  if (settings.objectStorageBackend === "azure-blob") {
    azureSdk();
  } else if (settings.objectStorageBackend === "gcs") {
    gcsSdk();
  } else if (
    settings.objectStorageBackend === "aws-s3" ||
    (settings.objectStorageEndpoint &&
      settings.objectStorageAccessKeyId &&
      settings.objectStorageSecretAccessKey)
  ) {
    s3Sdk();
  }
}
