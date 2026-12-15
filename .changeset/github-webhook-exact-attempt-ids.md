---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/github": patch
---

Keep GitHub webhook delivery attempt ids exact. They are past 2^53, so parsing them as numbers rounded them, and every redelivery request named an attempt GitHub didn't have (404).

`GitHubAppWebhookDeliveryAttempt` (@opengeni/github) gains an optional `attemptId`, the exact id as a decimal string, which `listGitHubAppWebhookDeliveries` always sets (its result type, `ListedGitHubAppWebhookDeliveryAttempt`, requires it); the `id` number is deprecated because it can be rounded. `redeliverGitHubAppWebhookDelivery` takes either, and refuses a number past 2^53. In @opengeni/core, `GitHubWebhookAttempt` gains an optional `attemptId` and the redelivery port an optional `redeliverExact(attemptId: string)`, used instead of `redeliver(number)` when given; `redelivery` is optional. An attempt the port can't name exactly (no exact id and an unsafe `id`, or, without `redeliverExact`, an id past 2^53) is skipped.
