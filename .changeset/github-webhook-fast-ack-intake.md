---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
---

GitHub App webhook bursts are answered fast: a replica records up to 8 deliveries at a time while GitHub waits, for up to 3 s each, and keeps the rest in the new `github_webhook_intake` table (migration 2112), answering 202 and recording them in the background on up to 5 connections of its own, taking turns between installations, with retries and a dead letter. New exports: `createGitHubWebhookIntake`, `acceptGitHubWebhook`, `restoreGitHubWebhook`, `recordGitHubWebhook`, `githubWebhooksReachSources`, the `AppDependencies.githubWebhookIntake` option, and the queue functions in `@opengeni/db`. Without the option, or on a scoped-row-security host before the migration, every delivery is recorded while GitHub waits, as before; with the default forced row security the image needs migration 2112 first, as for any new table.
