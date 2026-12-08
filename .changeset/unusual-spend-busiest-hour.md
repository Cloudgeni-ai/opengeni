---
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

The "Unusual credit spending" alert now compares the last hour with the busiest hour of the previous seven days instead of the average hour: it fires only when the last hour costs at least $20 and at least twice the busiest 60 minutes of that week. Ordinary working-hours use no longer looks unusual because idle nights and weekends pull the average down. Organizations are sampled in turns, so each sample judges every hour that ended since the previous one (up to an hour back), and a runaway that starts between samples is still caught. The notice is dated at the end of the hour it reports, so the inbox's "used in the last hour" is that hour; the email says "Spent in one hour", and its top spending and the usage link show that hour. The 24-hour minimum history, one email per 24 hours and once-per-incident rules are unchanged. The notice's `baselineHourlySpendMicros` now holds that busiest hour, and the email shows it.

Organization owners (and API keys granted `billing:manage`) can turn the alert off per organization, like the low-balance threshold. `BillingAlertSettings` gains optional `unusualSpendAlertsEnabled` (on by default; servers from before it omit the field), and `PUT /v1/billing/alerts` changes only the settings it names, so `lowBalanceThresholdMicros` is now optional and a client that sends only the threshold leaves the switch unchanged. Low-balance, exhausted, top-up and cap notices are unaffected. The web billing page shows the switch under Credit alerts when the server reports it.

The alert sample is also cheaper: it remembers that an organization is funded (the ledger is append-only) instead of searching its whole ledger every minute, and reads the week only when the last hour could be unusual.
