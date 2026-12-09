---
"@opengeni/runtime": minor
"@opengeni/worker-bundle": patch
---

Git on a Connected Machine now acts as the person for a chat's repositories attached through Your GitHub, as it does in a managed sandbox. Each command the chat runs there carries the attempt's short-lived Git broker bearer and the routes for those repositories in its own process environment (`OPENGENI_PERSONAL_GIT_PASS_<n>` and `GIT_CONFIG_COUNT` entries); nothing is written to the machine, and other repositories keep the machine's own credentials. When the person's identity can't be used, Git for those repositories stops with the reason and the link to reconnect Your GitHub instead of using the machine's identity. SSH remotes stay with the machine's own route, and a machine Git rule for exactly a repository's https URL keeps the machine's route for what it rewrites (`pushInsteadOf` for pushes, `insteadOf` for fetches and explicit push URLs); the agent checks the push URL before pushing. The system prompt of a Connected Machine chat, and the workspace layout of a chat that moved onto one, name the remotes that act as the person and point pull request work to the `github_personal__*` tools.

- `transientExecEnvironment` (Connected Machine sessions, routing and compute deps) may return a promise; a provider that fails no longer affects the command.
- `mergeGitConfigEnvironment` merges two `GIT_CONFIG_*` layers of a command environment; a credential profile's Git helper and Opengeni's entries now both apply.
- `repositoryIdentitiesFor` takes `{ byRemote: true }` to list only the person's repositories by their https remote.
