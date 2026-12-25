---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

An agent can now change an existing organization Skill for an owner or admin of the organization. It is saved at once when that person sent the message themselves and gave the chat full access, and otherwise waits for their approval on the card in the chat or in Knowledge > Review. An agent acting as that person through app actions follows the same rule, may create, restore, move, turn off or change the reach of an organization Skill only while the person is there, and can no longer approve a pending Skill change.
