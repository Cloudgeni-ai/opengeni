---
"@opengeni/storage": patch
---

Uploads through a presigned URL to an S3-compatible store now carry the file's checksum as a signed `x-amz-meta-sha256` request header, returned in `requiredHeaders`, instead of a URL query parameter. Cloudflare R2 accepts query-string metadata on a presigned PUT but doesn't store it, so every browser and sandbox upload to R2 was refused afterwards with "uploaded object checksum metadata does not match file metadata". Clients that already send `requiredHeaders` (as they must for Azure and GCS) need no change; the bucket's CORS rule must allow the header (allowing `*` does).
