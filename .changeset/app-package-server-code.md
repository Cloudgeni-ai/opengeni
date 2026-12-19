---
"@opengeni/contracts": minor
"@opengeni/api-router": minor
"@opengeni/runtime": patch
---

App packages now carry the app's server code. Export writes the current version's modules as `app.server` (the shape of a server upload, with its listed tools, outside hosts and vault references, never secret values). Install and upgrade publish it with the app's version after the same checks as an ordinary publish. Where it can't be published (no server code on the deployment, or vault secrets only a workspace admin may list), an install leaves it out and reports it in `notInstalled`, and an upgrade with changed code stops with a conflict. The field is optional, so older packages stay valid and the package version stays 1; `installed.server` and `plan.version.server` are new optional response fields.

The bundled sites Skill gains `references/export-to-repository.md`: how an agent turns an app into its own repository (frontend, a small Node or Bun server for its server code, SQL migrations, Dockerfile, README), what replaces each `site.*` call outside Opengeni, and that it pushes to GitHub only when asked and never copies secret values.
