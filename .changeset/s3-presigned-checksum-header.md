---
"@opengeni/storage": patch
"@opengeni/sdk": patch
---

Uploads through a presigned URL to an S3-compatible store that drops query-string metadata, such as Cloudflare R2 or SeaweedFS, now carry the file's checksum as a signed `x-amz-meta-sha256` request header, returned in `requiredHeaders`. Before, these stores accepted the PUT but lost the checksum, so every browser and sandbox upload was refused afterwards with "uploaded object checksum metadata does not match file metadata". The API tells such stores apart once per process with a small probe object that it deletes again. On AWS S3 and stores that keep query metadata (for example Garage) the checksum stays in the signed URL as before, so existing uploaders and bucket CORS rules keep working unchanged. On a store that needs the header, uploaders must send every header in `requiredHeaders` and the bucket's CORS rule must allow it (allowing `*` does). The SDK's text-choice session proxy now passes `x-amz-meta-sha256` through to the browser, and browser downloads and recordings send it when the upload requires it.
