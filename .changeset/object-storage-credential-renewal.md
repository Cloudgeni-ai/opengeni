---
"@opengeni/storage": patch
"@opengeni/worker-bundle": patch
---

A retained file read that fails because temporary storage credentials expired or are still being renewed no longer fails the chat at once with `retained_attachment_unreadable`. On AWS S3 with the SDK's default credentials (for example a web identity role, IRSA), STS answers the hourly renewal with an HTTP 400 such as `IDPCommunicationError` that AWS documents as passing, and S3 answers an expired session token with `ExpiredToken`. These reads are again `retained_attachment_unavailable`: the same turn gets its usual few retries and continues once the credentials are renewed. Storage that refuses access for good (access denied, bad keys, a missing bucket or object) still fails the turn at once.
