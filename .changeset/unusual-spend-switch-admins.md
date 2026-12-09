---
"@opengeni/api-router": patch
---

Organization admins can now turn the unusual-spend alert on or off, not only owners. `PUT /v1/billing/alerts` with only `unusualSpendAlertsEnabled` accepts the same organization-administration authority as other organization settings (`account:admin`, or an owner or admin session); a request that changes `lowBalanceThresholdMicros` still needs `billing:manage`. The settings page enables the switch for admins and leaves the threshold read-only.
