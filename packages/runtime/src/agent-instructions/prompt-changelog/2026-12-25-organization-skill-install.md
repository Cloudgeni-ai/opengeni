# Installing a version of an organization Skill needs an owner or admin

Two refusals an agent can read are new. No system prompt text and no tool description
changes.

- `installSkill` and `installLibrarySkill`, when the turn's person isn't an owner or admin:
  "This Skill belongs to the whole organization. Only an owner or admin of the organization
  can install another version."
- The same actions, for any Skill, when Agent learning is off for Skills and the install
  is refused for it: "Agent learning is off for Skills here, so this version wasn't
  installed. A person can install it in the app."

Size: 21 and 23 tokens in o200k_base, 31 and 32 for Claude Opus 5.6.
