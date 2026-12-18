---
"@opengeni/contracts": minor
"@opengeni/core": patch
"@opengeni/observability": patch
"@opengeni/sdk": patch
---

Starting a chat with a Console agent that exists but isn't available in the chat's workspace now says so: 404 `details.code` `agent_not_available_in_workspace`, telling you to add the workspace to the agent's Available in or use a workspace your product manages. Naming a version that isn't the published one answers `agent_version_not_published`. Only callers who may read the organization's agents (`agents:read`, `agents:manage`, owners and admins) get these; everyone else still gets `agent_not_found`. The HTTP status and the rest of the response are unchanged.

Console lets owners and admins change where a code-managed agent is available, since deploys never set it. `listAgents` and `getAgent` now say they cover the workspace's own agents and point to `organizationAgents(client, organizationId)` for Console agents.
