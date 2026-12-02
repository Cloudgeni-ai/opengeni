---
"@opengeni/runtime": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Remove unused internal helpers. When Skills learning is off but workspace instructions can still be saved, the agent's standing-preference guidance now says "Review first saves the rule as pending" instead of "saves it". The worker and API images now check that their shared-library scan runs on every file, including a batch of one, and that it flags the Mesa GLX driver it is told to ignore.

`opengeni-agent uninstall --purge` no longer claims to be "fully uninstalled": it names the binary it leaves for you (or `uninstall.sh`) to delete, and it no longer prints `systemctl` errors on hosts without systemd. When a re-install finds a running agent too old to restart itself, `install.sh` now says to restart it instead of to connect again.

Adding a passkey to an account that already has the most it can hold (25) is now refused before the browser creates one, with the same "remove one before adding another" message the save step already gave, so the device no longer keeps a passkey the account refuses.
