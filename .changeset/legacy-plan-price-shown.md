---
"@opengeni/sdk": patch
---

The subscription plan catalog (`getBillingSubscriptionPlans`) now carries `subscribedMonthlyPriceMicros` when an organization's subscription stays on an older price of its plan after a price change. The Billing page shows that price instead of the plan's current one, so a subscriber who joined at $20 a month is no longer told they pay the new price. The field is omitted when the organization pays the current price.
