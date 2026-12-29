---
"@opengeni/worker-bundle": patch
---

Sandbox provision metrics now count a sandbox refused because the organization has no verified card as `category="card_required"`, `stage="lease_admission"` instead of `unknown`. It still counts as a failure.
