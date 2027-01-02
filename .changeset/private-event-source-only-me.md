---
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/api-router": minor
"@opengeni/react": minor
"@opengeni/runtime": patch
"@opengeni/sdk": patch
---

An automation that listens to an event source only its owner sees, such as their Gmail, is now Only me unless the request says `visibility: "workspace"`. This goes for the API, the SDK and the agents' scheduling tools, and for an edit that adds such a source. Where the person can't have Only me automations, the request is refused with `details.code` `private_event_source_needs_audience` instead of being shared, and the app asks whether to share it. Existing automations keep who can see them. An agent's update that only changes who can see an automation is now saved; before, it answered "unchanged". A dialog now scrolls to the error a failed save gives, which a long one had out of sight.
