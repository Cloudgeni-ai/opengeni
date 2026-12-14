# A named GitHub repository is attached before the agent works on it

Asked to change a GitHub repository that is not mounted in the chat, an agent
in a managed sandbox cloned it over plain https and did the work there. Such a
clone has no credentials, so the work ended as uncommitted files in a sandbox
only the agent can reach, and the reply said nothing was pushed. Seen on
2026-12-12: a person asked for a feature in a repository their workspace's
GitHub app already covered, the agent implemented and tested it in an anonymous
clone, and no pull request was ever opened. In another chat the same agent only
found `github_repository_attach` after dozens of searches.

Nothing in the prompt mentioned attaching: the repositories module renders only
once a repository is mounted or Git credentials exist, and the attach tool is
deferred, so an agent that never searched for it never saw it.

The sandbox module now has one bullet for a managed sandbox with workspace
connectors, while `github_repositories_list` and `github_repository_attach`
are not proven absent: ask to attach the repository before working on it. Once
attached, the existing repositories guidance (focused branch, pull request)
applies. A Connected Machine owns its own checkouts and gets no such bullet.

The bullet starts with "In a managed sandbox". The system prompt follows the
chat's home backend, so a chat that moves onto a Connected Machine keeps the
bullet, and the workspace layout it receives there already says that guidance
about managed sandboxes does not apply on that machine.

The other direction: a configured chat created on a Connected Machine has no
managed-sandbox guidance in its system prompt. When it moves into a managed
sandbox, the workspace layout it receives there carries the same guidance,
under the same conditions (`workspaceFilesystemLayout`). Its system prompt is
unchanged. Such a chat already in a managed sandbox gets one new layout item
on its next turn.

An attempt with no search router has the two tools attached directly, so the
sentence about loading them with `tool_search` is left out there.

Why it is general: any request to change a repository the chat cannot push to
ends the same way, whatever the task.

Size: 430 bytes (373 without a search router), only in sessions with a managed
sandbox, workspace connectors and both tools.

```diff
+ In a managed sandbox, when the person asks you to change a GitHub repository that is not mounted in this chat, ask to attach it with `github_repository_attach` before working on it (`github_repositories_list` shows what can be attached); a copy you clone yourself usually has no credentials to push.
+ Load both with `tool_search` if they are not in context.
+ If it cannot be attached, clone it and say the changes are not pushed.
```
