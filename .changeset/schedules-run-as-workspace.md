---
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
---

A person can now make a schedule or agent trigger run as the workspace, so it keeps running after they leave. Add trigger on an agent's page and the Automations form offer "Runs as: You | The workspace" to people who can manage automations. The workspace makes a schedule nobody owns, like one an API key creates: its runs use only workspace connections and secrets, nobody is notified from them, and anyone who can manage automations can change it. Schedule pages, the Automations list and agent pages show it as running as the workspace, including ownerless schedules API keys created before (they showed "You" or "Someone else").

- Schedule create takes an optional `runAs: "creator" | "workspace"` (default `creator`, unchanged). Only a signed-in person holding `scheduled_tasks:manage` may choose `workspace`; agents get 403 and the agents' schedule tool does not offer it. For a key, service or delegated bearer, whose schedules are ownerless already, it changes nothing. It is refused in a Personal workspace, and for a member whose own usage allowance has a ceiling (unless they are a workspace admin). Client config reports `scheduledTaskRunAsWorkspace: true` on servers that accept it. `scheduled-task:` is now a reserved service-initiator prefix.
- Its creator is recorded as a service subject of the schedule's own (`scheduled-task:<id>`) labelled with the person's name, and an audit event records who set it up, so its runs can never use that person's own machines, Sandbox Environments, accounts, Your GitHub repositories or personal knowledge. Its runs get no more Opengeni permissions than that person holds.
- Only me, posting into an Only me chat, a creator lock, Your GitHub repositories, personal memory or Agent learning, a personal Connected Machine or Sandbox Environment and private event sources are refused with 422. The form disables Only me and hides pins and personal machines once The workspace is chosen, and keeps You when the schedule uses an Only me chat or agent or a source only you see.
- The choice is made at creation; editing shows it read-only. During a rolling deploy the web app removes a schedule an older server made owned and says so (pausing it and naming it if it can't be removed), rather than leaving it running as the person.
- Editing a schedule nobody owns, by a person or their agent, no longer stops its later runs (they were refused as `scheduled_authority_unavailable`), and no longer ties it to the editor's linked account. A member whose own usage allowance has a ceiling, unless a workspace admin, can no longer change, turn back on or Run now a schedule nobody owns; renaming and pausing still work.
