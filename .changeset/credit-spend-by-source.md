---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": patch
---

Every credit debit now records where the spend came from, so usage can be broken down by source.

- `credit_ledger_entries` gains `spend_source` (`interactive`, `schedule`, `app` or `other`) and `spend_worker`, stamped by the database on every debit (migration 1881) and immutable. The source is the origin of the root request: a person in a chat (web, Slack, voice) is interactive; a scheduled task or event-triggered automation is schedule; an API key, SDK or embedding host, MCP client or Site (and a Site's platform usage) is app; Opengeni's own work, or anything whose origin was not recorded, is other. `spend_worker` marks spend in a child session (a worker), which still counts under its root's source.
- Debits written before the release are classified by a post-release backfill (migration 1883) from the same facts. Until it finishes, an unclassified debit reads as other.
- `GET /v1/billing/credit-spend` adds `sources` to each day and to the hour: `[{ source, spendMicros, workerMicros }]`, in the order interactive, schedule, app, other, only sources with spend, adding up to `spendMicros`. `workerMicros` is the part workers spent. `@opengeni/contracts` adds `BILLING_CREDIT_SPEND_SOURCES`, `BillingCreditSpendSource` and `BillingCreditSourceSpend`, and `@opengeni/sdk` exports the two types; existing fields are unchanged.
