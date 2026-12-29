---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

More scheduled runs that can't start now say why. An automation whose Slack bot is no longer connected records a permanent `scheduled_slack_authority_unavailable` refusal instead of retrying to exhaustion, and its owner is told; the automation stays on and runs again once that bot is reconnected. A tool server with a credential in its URL that refuses access now also gives the turn the code `mcp_server_access_refused`, without the server's address. A pull request comment about a refused run no longer names an automation whose chat is Only me.
