# Installing a version of an organization Skill needs an owner or admin

Two refusals an agent can read are new. No system prompt text and no tool description
changes.

- `installSkill` and `installLibrarySkill`, when the turn's person isn't an owner or admin:
  "This Skill belongs to the whole organization. Only an owner or admin of the organization
  can install another version."
- The same actions, when Agent learning is off for Skills and the person didn't confirm the
  install: "Agent learning is off for Skills here, so an agent can't install another version
  of this organization Skill. The person can do it in the app."

Size: 21 and 29 tokens in o200k_base, 31 and 39 for Claude Opus 5.6.
