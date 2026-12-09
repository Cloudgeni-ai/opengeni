---
"@opengeni/react": patch
---

An agent's GitHub triggers can now differ per repository. On the agent page, Repositories starts with an "All repositories" row and each repository has a cog: it opens the shared triggers with a switch each (off leaves that repository out of the trigger), the repository's own triggers, "Reset to default" and "Add trigger" for that repository. A repository that is set up differently says how on its row ("Mentions only", "Off"), and the trigger's sentence says "except in acme/infra". It is stored on the triggers themselves, as a `not_in` condition on `data.repository.full_name`.
