---
"opengeni": minor
---

Add an optional persisted spare-capacity window for compute host scale-down. The default still requires uninterrupted spare capacity.

Upgrade every controller with the flag off before enabling `--scale-windowed-shrink`. Older controllers do not claim history. Before downgrading, remove the flag everywhere and let existing drains settle. Leave it off for at least one poll before re-enabling after a downgrade. Keep the additive schema migration in place.
