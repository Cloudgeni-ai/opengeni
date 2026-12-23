---
"@opengeni/db": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/sdk": minor
---

An automation's event is used up only once work on it has begun. A run that ends before that gives its events back, and they are tried again for 24 hours after they arrived. Events that still couldn't run then wait for a person: `events.held` on an automation counts them, and `runScheduledTaskHeldEvents` and `dismissScheduledTaskHeldEvents` start or drop them. The owner is told once per cause, and an automation no longer pauses itself while its events are still being tried.
