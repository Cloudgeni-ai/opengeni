---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Deleting a workspace now also removes its uploaded and generated files, recordings, app pages, captures, browser state and feedback screenshots from object storage (migration 2172). Before, only app package files, Site Data files and Site SQL databases were removed, and the rest stayed in the bucket with nothing that named it. The files go shortly after the deletion, and a failed removal is retried. A person's private files are not the workspace's and stay. Files of workspaces deleted before the upgrade are not removed; see "Stored files of deleted workspaces" in `docs/deployment.md`.
