---
"@opengeni/storage": patch
"@opengeni/worker-bundle": patch
---

A retained file read that fails because temporary storage credentials expired or are still being renewed counts as a read whose cause can't be told (`retained_attachment_unavailable`): the turn gets its few retries and continues once the credentials are renewed, instead of failing as refused storage. On AWS S3 with the SDK's default credentials (for example a web identity role, IRSA), STS can answer the hourly renewal with an HTTP 400 such as `IDPCommunicationError` that AWS documents as passing, and S3 answers an expired session token with `ExpiredToken`. Storage that refuses access for good (access denied, bad keys, a missing bucket or object) still fails the turn at once.

Throttling and request timeouts count as storage that can't answer right now, whatever their HTTP status: AWS STS throttles a credential renewal with HTTP 400 (`Throttling`), and S3 answers a request timeout with HTTP 400 (`RequestTimeout`). Such a turn waits for storage like any other outage instead of failing as refused.

A turn waiting for file storage that also loses its database connection while recording the wait keeps recovering while workers of different versions run side by side during a deploy.
