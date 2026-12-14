---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/github": patch
---

Keep GitHub webhook delivery attempt ids exact. They are past 2^53, so parsing them as numbers rounded them, and every redelivery request named an attempt GitHub didn't have (404).

`GitHubAppWebhookDeliveryAttempt` (@opengeni/github) gains `attemptId`, the exact id as a decimal string; its `id` number is deprecated because it can be rounded. `redeliverGitHubAppWebhookDelivery` takes either. In @opengeni/core, `GitHubWebhookAttempt.id` and the redelivery port take a string or a number, and `redelivery` is optional.
