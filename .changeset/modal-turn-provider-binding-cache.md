---
"@opengeni/runtime": patch
"@opengeni/core": patch
---

Turns in Rig sessions with a ready Modal image start faster. Choosing that image needs the Modal workspace behind the configured credential, which every such turn looked up again with a new Modal client before its session settings could load. Each worker and API process now looks it up once per credential and environment, within 3 seconds, and remembers a failed or timed-out lookup for 30 seconds (turns then use the plain image and setup, as before), as the compute backend already does. Snapshot deletion, adoption and lease checks still ask Modal every time.
