---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/github": patch
"@opengeni/api-router": patch
---

The GitHub webhook reconciler no longer gives a failed delivery up on GitHub's first 404 or 410 while the delivery is fresh: it asks again later, like a refused one, and gives it up at once only near the end of GitHub's three days. A delivery every workspace it was meant for has recorded is settled without a warning. Every give-up is counted in `opengeni_github_webhook_redelivery_given_up_total{reason}` and logged with the delivery id and event. Migration 2123 (rolling) keeps each delivery's event, installation and repository.
