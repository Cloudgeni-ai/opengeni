---
---

On a Linux computer whose system loader cannot run the bundled browser controller (a musl system such as Alpine, where the glibc loader is missing), the agent now finds this out when it starts, for an installed or an embedded controller. A managed browser request on that computer is refused as an unsupported platform, and the API answers "Managed browsers can't run on this computer: its Linux lacks the system loader the browser controller needs. Open the browser on another machine or in the person's own Chrome." instead of a controller that stopped or one that is missing or too old.
