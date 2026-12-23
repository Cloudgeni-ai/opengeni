---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

A turn that can't use the person's Your GitHub access (for example one started by a message from another person's chat) keeps running in a managed sandbox instead of failing. Only git and `gh` for the repositories attached as the person stop, with the reason a Connected Machine already gives; those repositories are not cloned or updated in that turn, other repositories work as usual, and no other GitHub identity is used in their place.
