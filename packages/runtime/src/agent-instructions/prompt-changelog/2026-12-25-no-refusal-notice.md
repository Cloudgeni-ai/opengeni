# A change that isn't permitted: tell the person only when they asked

The chat no longer shows a "Not saved" notice for a Skill, instruction or Knowledge
change the agent isn't permitted to make, since the person can do nothing about it
there. The refusal the agent reads follows that. No system prompt text or tool
description changes.

What the model sees differently, only in the result of a refused save:

- `skill_save` and the other Skill changes: "Tell the person in your reply that it was
  not saved, why, and what would make it work; …" becomes "If the person asked for this
  change, tell them in your reply that it was not saved and why; …".
- `instruction_policy_save`: the same sentence becomes the one Knowledge already uses,
  "If the person asked you to save or remember this, tell them in your reply that it was
  not saved and why; …".
- A refused write to an agent's Memory, or to Knowledge from a chat that saves none: the
  same sentence is added after the reason, which said nothing about telling the person.
- When Agent learning is Off, nothing changes.

Size in o200k_base tokens: a refused change to somebody else's Skill stays at 100, and a
refused instruction change goes from 40 to 43. A refused Memory write grows by 30: private
Slack chat 18 to 48, not the owner's chat 24 to 54, private chat 21 to 51, Memory off for
the chat 17 to 47, Memory off for the agent 21 to 51.
