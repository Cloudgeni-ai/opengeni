---
"@opengeni/network": minor
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Browser actions start faster for people whose passkeys are in a connected Bitwarden or Vaultwarden vault: Opengeni still reads every passkey live, but opens the vault once per action and keeps its connection to the server for the next read. `pinnedFetch` has a new `reuseConnections` option for this.
