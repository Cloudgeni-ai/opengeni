---
"@opengeni/observability": patch
"@opengeni/db": patch
---

Alerts count only real faults. A turn that parks until a subscription has capacity is now `opengeni_turns_total{outcome="waiting_capacity"}` instead of a retry, so a capacity outage no longer reads as a retry storm and no longer dilutes real retries. Attaching to a live browser or computer view counts under `mode="automated"` when the caller is a program, and the alert for people who cannot join looks only at people. A refusal because the browser or computer moved to a new controller, or is not running, now names that reason.
