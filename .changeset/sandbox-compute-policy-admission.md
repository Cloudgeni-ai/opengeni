---
"@opengeni/config": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Build each sandbox admission's compute policy once, with every bound required. `acquireLease` takes `computePolicy` (from `sandboxComputePolicy(settings)`, or the named `"unbounded_test_fixture"` opt-out) in place of the separate `sandboxPlanLimits`, `subscriptionPlansEnabled` and `sandboxFleetLimits` fields, so leaving one out can no longer mean "no limit". The spawner result now carries a `createAdmission`, and `establishSandboxSessionFromEnvelope` requires it for `create-or-restore` (it replaces `createIdentity`), so only the holder lease admission elected can create a provider box. A deployment that configures subscription plans, plan limits or fleet limits must enable `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`: startup refuses that configuration otherwise, because the unowned per-run path creates boxes outside any lease.
