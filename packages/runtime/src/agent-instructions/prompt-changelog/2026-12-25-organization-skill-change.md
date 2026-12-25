# An agent can propose a change to an organization Skill

Until now `skill_save` refused every edit to an organization Skill. It now saves one for
a person who may manage organization Skills: at once when they sent the message
themselves and gave the chat full access, and otherwise as a change waiting for approval.
No system prompt text changes.

- The description of `skill_save` gains one sentence before its last: "An edit to an
  organization Skill needs a person who may manage it, and waits for their approval
  unless they sent this message and gave the chat full access."
- When the turn doesn't work for an owner or admin, the refusal now says: "it is an
  organization Skill, and only the organization's owners and admins can change those;
  this turn doesn't work for one".
- `approveWorkspaceSkill` is no longer an app action. An agent that looks for it reads:
  "The person approves it from its card in the chat or in Knowledge > Review."
- `saveWorkspaceSkill` follows the same rule for an organization Skill: without the person
  there the change waits (`outcome: "pending"`). A new one is refused: "An agent can create
  an organization Skill only when the person sent this message and gave the chat full
  access, or confirmed it in the chat. Make the Skill in the workspace instead."
- Restoring, moving, turning off or changing the reach of one is refused without the
  person there: "An agent can do this to an organization Skill only when the person sent
  this message and gave the chat full access, or confirmed it in the chat. The person can
  do it on the Skill's page in the app. To suggest a change to its text, use skill_save."

Size in o200k_base tokens: the description goes from 275 to 306, and the refusal for an
organization Skill from 100 to 65. The two new refusals are 36 (creating one) and 56
(restoring, moving, turning off or changing the reach); for Claude Opus 5.6 they are 53
and 73.
