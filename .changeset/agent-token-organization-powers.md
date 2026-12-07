---
"@opengeni/core": patch
"@opengeni/db": patch
---

An agent's token never exercises an organization power beyond what the one who started its turn holds in the organization right now. When a token carries `account:read`, `account:admin`, `workspace:create`, `billing:read`, `billing:manage`, `api_keys:manage`, `members:manage` or `usage_allowances:manage`, each counts at the organization only if the live turn's initiator holds it literally or holds `account:admin`; otherwise organization routes answer 403. So an agent in a chat started by a Workspace admin who isn't the owner can no longer list, revoke or mint the organization's keys, change billing or manage members, even if the chat carries those permissions. The owner's agents are unchanged, workspace-level `api_keys:manage`, `members:manage` and `usage_allowances:manage` still work in the agent's own workspace, and a token whose turn has ended holds no organization power. A child chat keeps a power from its parent only while the token creating it still carries it literally. Local and configured access are unchanged. Recorded as a security exception in docs/design/api-compatibility-policy.md#exception-log.
