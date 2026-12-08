---
"@opengeni/api-router": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/github": minor
---

Event automations no longer lose, repeat or hold back events when replicas overlap, a writer stays open or the server is down.

- Event source feeds and MCP Events subscriptions count their claims (`claim_generation`). Only the latest claim stores deliveries, moves the position or finishes a step, so a replica that stalled past its lease can't move a feed back. `finishEventSourceFeedStep` and `finishMcpEventSubscriptionStep` take `claimGeneration`, `recordEventSourceFeedDelivery` takes `claim` and throws `EventFeedLeaseLostError` when it lost it, and each delivery renews the lease.
- "This workspace" feeds read by the writing transaction (`writer_xact_id`) from the oldest transaction still running at their last read, instead of looking back 10 minutes by time, so a fact whose transaction stayed open longer is still delivered, once. Stored positions carry over.
- The API asks GitHub again, every 5 minutes, for the deployment's own App's webhook deliveries that got no answer, a 408, a 429 or a 5xx, with a wait that doubles per attempt; deliveries are recorded once by their delivery id. `listGitHubAppWebhookDeliveries` and `redeliverGitHubAppWebhookDelivery` in `@opengeni/github`, `reconcileGitHubWebhookDeliveries` in `@opengeni/core`. A GitHub delivery that fails for one workspace still reaches the others.
- A delivery without a sender id is deduplicated by its body's digest only within 24 hours; the same body later is a new event.
- A dispatcher that dies after claiming an automation's event runs and before starting them leaves them due a minute later, so the next claim starts them.

Migrations 1909 to 1916 are rolling and carry existing data: new columns are nullable or defaulted without a rewrite, the two indexes are built concurrently, and `github_webhook_reconciliations` is new.
