# Package duties (prototype)

How an Opengeni package keeps its app current after agent work, always, without a schedule and
without relying on a working agent picking up a Skill. Prototype only: nothing here is wired into
the product; `install.ts` does what "Add package" would do.

## Problem, measured (staging workspace, last 96 h, 42 sessions that shipped PR work)

| App | How agents are told | Logged |
| --- | --- | --- |
| Engineering overview | Always-loaded workspace rule + Skill | 33/42 (79%); unbriefed top-level chats 1/6; 11% of PR states stale (merged after the chat ended) |
| Board | Skill only | 1/42 (2%) |
| Work summary | Skill only (installed 28 Nov) | 0 entries from ~10 work sessions |

Prompt text is a ceiling, not a guarantee, and it can't see what happens after the chat ends.

## Mechanism: duties fulfilled by a workspace recorder

1. A package declares `duties` (see `duties.json`): the work events it cares about, the collection,
   a key rule and short record instructions. No Skill, no prompt text for working agents.
2. Adding a package (re)composes ONE recorder for the workspace from all installed duties: an
   automation that runs out of band on a cheap subscription model, triggered by platform events:
   - `turn.completed` (workspace-visible chats only),
   - GitHub `pull_request.opened/closed`,
   - `app.record.added/changed` on the board (messages, local agent posts).
   One read of an event serves every app.
3. Writes are `put` by a stable key: `s-<sessionId>`, `pr-<owner>-<repo>-<n>`, `l-<tool>-<id>`.
   A chat with ten turns is one record that gets updated; reruns can't duplicate.
4. The recorder's own writes are Opengeni's own events and don't retrigger it (no loops).
5. Local agents: a Stop/SessionEnd hook (`stop-hook.sh`, Claude Code, Codex, Cursor) posts to the
   board's app webhook (bearer secret, deterministic upsert by key). The recorder then writes the
   title, summary and overlap flags. GitHub PR events cover their PRs regardless.

## Product version (not in the prototype)

- `duties` in the package format; install composes the recorder; uninstall removes its duties.
- A `work.finished` platform fact (PR, push, published artifact, goal completed) so the recorder
  runs only when work happened; goal events.
- Coverage metric computed by the platform: finished-work facts vs records with that key.
- In-app owner switch "Kept current after agent work" and a last-updated line.

## Files

- `duties.json`: the duties both packages declare.
- `bulletin-board.html`: the Bulletin board app (Opengeni look).
- `install.ts`: installs both packages "(prototype)", the local-agent webhook and the recorder.
- `recorder-prompt.txt`: the recorder prompt composed from the duties (generated).
- `stop-hook.sh`: local agent hook.
- `*.package.json`: the generated packages.
