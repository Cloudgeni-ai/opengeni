---
"@opengeni/storage": minor
"@opengeni/config": minor
"@opengeni/network": patch
---

Azure Blob object storage can sign in with an Entra identity instead of Shared Key. Set `OPENGENI_OBJECT_STORAGE_AZURE_AUTH` to `deployment_identity` (workload identity federated token or client secret from `AZURE_TENANT_ID`/`AZURE_CLIENT_ID`) or `managed_identity` (system- or user-assigned managed identity) together with `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`. Server-side blob calls then use a bearer token for `https://storage.azure.com/.default`, and every presigned upload and download URL is a user-delegation SAS signed with a cached user delegation key that is refreshed an hour before it expires and always outlives the SAS it signs. With the account's Shared Key access disabled, attachments, uploads, downloads, artifact and site paths and sandbox materialization keep working. `shared_key` stays the default and is unchanged; a mode that cannot work fails at startup with a configuration error naming what is missing.
