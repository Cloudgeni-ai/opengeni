---
"@opengeni/browserd": patch
"@opengeni/sdk": patch
---

Uploads to S3-compatible storage (including Cloudflare R2) now keep the signed `x-amz-meta-sha256` header that the server returns in `requiredHeaders`. Since presigned S3 PUTs sign the file's sha256 as that header, browserd refused such a grant as carrying an unknown header, so saving a browser download to the workspace failed, and the SDK's upload result dropped the header, so a client following it sent a PUT that storage rejected as not matching its signature. browserd now accepts the header and checks that its value is the download's expected digest, as it already did for the Google Cloud Storage and Azure names, and the SDK passes it through.
