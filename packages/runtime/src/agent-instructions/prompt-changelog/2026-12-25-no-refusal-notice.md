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
- When Agent learning is Off, nothing changes.

Size in o200k_base tokens: a refused change to somebody else's Skill stays at 100, and a
refused instruction change goes from 40 to 43.
