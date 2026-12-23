---
"@opengeni/contracts": patch
"@opengeni/subscriptions": patch
---

`@opengeni/contracts/subscription-capacity-wait` exports `SubscriptionPlacementWaitReason` again, and the `WaitReason` of `@opengeni/subscriptions` is now that type, so placement can only wait for a published reason. The reasons themselves are unchanged.
