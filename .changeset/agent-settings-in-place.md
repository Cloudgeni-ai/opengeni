---
"@opengeni/react": patch
---

An agent's Settings is edited where it is shown, with no separate edit form and no top Edit for an existing agent. The icon changes when you click it and saves when its picker closes. Name and "What it helps with" use a pencil that opens fields with Cancel and Save, the same as Instructions. Who can use it is chosen in place, and Only me asks first while the agent is in Slack. Cancel drops what was typed, and a failed save keeps it. Export stays on the Settings title line. `SessionAvatarPickerButton` gains an optional `badge="quiet"`, which shows its pencil badge only on hover or keyboard focus. The default is unchanged. The form is for new agents, and `/agents/:agentId/edit` still opens it.
