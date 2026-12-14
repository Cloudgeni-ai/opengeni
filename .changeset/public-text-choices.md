---
"@opengeni/sdk": minor
"@opengeni/api-router": minor
"@opengeni/db": minor
---

Add an opt-in text conversation relay with host-defined choices. It sends the host's public choices instead of execution settings and projects session events consistently on live streams and history reads. Web and native clients can use `createTextChoiceFetch` with their existing composer.

The optional tool presentation hook matches durable events to the host's approved connections before projecting labels, localized approval reviews, refresh hints and screen-specific links. Deploy the matching API before enabling that hook.
