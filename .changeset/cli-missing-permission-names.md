---
"opengeni": patch
---

`opengeni agents deploy` and `agents export` now name the permission the API says is missing, and the step that needed it, instead of always asking for `agents:manage`. A `--dry-run` with a key that has `agents:manage` but not `agents:read` now says `agents:read` is needed for the diff against the published version. A refusal that names no permission shows the server's own message. The help text and docs list `agents:read` for `--dry-run` and export.
