---
"@opengeni/artifact-tool": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

Files imported from Word and Excel say what the editable copy leaves out, such as charts, comments or cell formatting. The editor shows it as one line, the agent is told in the import result, and the API returns it as an optional `importLeftOut` list. It also says when hidden rows, columns or sheets are now visible.

Migration 2230 adds an empty column and is safe to run while older versions are serving.
