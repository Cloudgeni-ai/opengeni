---
"@opengeni/storage": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/react": patch
---

A turn whose history needs a stored file (an uploaded image, a pasted text or a retained screenshot) now waits while Opengeni's own object storage can't be reached, instead of failing the chat after five quick retries. A store that is down or restarting (connection refused, a timeout, a DNS failure, an HTTP 5xx or throttling) is a dependency wait like Opengeni's own tool service: no retry budget, retries that settle at one a minute, and the chat shows that it is waiting for file storage. A read that can never succeed (the object is missing, its bytes no longer match their checksum, or storage refuses access or is not configured) now fails the turn at once with `retained_attachment_unreadable` and says retrying won't help. A read whose cause can't be told keeps the five retries it had.

Images in the web and desktop app (agent icons, avatars, logos, attachment thumbnails and previews) that failed to load while their server was unreachable now load again by themselves once it is back, without a page reload: they show their fallback and are tried again after growing pauses, and at once when the page comes back into view, the connection returns or another image recovers.
