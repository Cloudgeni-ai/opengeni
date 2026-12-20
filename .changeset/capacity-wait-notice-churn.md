---
"@opengeni/db": patch
---

A chat's "waiting for capacity" inbox notification no longer changes at every capacity check. It names a time only when an account reported a real reset, and is updated only when what it says changes. A chat whose model this workspace does not allow now says so in its title and tells the person how to continue: switch the chat to another model, or ask a workspace admin to allow the model. Schedule blocker reviews now reach every blocked schedule: schedules whose newest run is not a blocker can no longer take every place in a review pass.
