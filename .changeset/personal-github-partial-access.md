---
"@opengeni/config": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
---

When a person's GitHub covers only some of a chat's personal repositories, their turn can now use the ones it covers, and only Git for the others stops with the reason. Off by default: set `OPENGENI_GITHUB_PERSONAL_PARTIAL_ACCESS_ENABLED=true` once every API and worker runs this release, and follow the rollout steps in `docs/personal-github.md` before rolling back to an earlier one.
