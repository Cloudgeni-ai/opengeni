---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
---

Re-running `install.sh` now restarts a running Connected Machine agent onto the new binary, whether systemd, launchd or a hand-run `opengeni-agent run` started it; an agent that wasn't running stays stopped. `opengeni-agent uninstall --purge` now removes the machine from each deployment it is connected to through the new install-key-signed `POST /v1/enrollments/remove`, always at the server each connection was made with (`--api-url` only narrows which), after stopping a hand-started agent. If a deployment can't be reached, the local uninstall still finishes and says to remove the machine on the Machines page.
