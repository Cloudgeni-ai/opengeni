---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
---

A chat that goes on after the person it works for lost access to the workspace no longer reads that person's Only me schedules, apps, documents, agents and event sources, or their own sidebar. What they shared stays, what the chat still makes belongs to them, and everything applies again when the person is back. `WorkspaceArtifactViewer` now carries `privateSubject`, whose Only me things may be read, and `scheduledTaskViewerSubject` returns it next to the person. A chat also can't remove a personal Skill of someone who left.
