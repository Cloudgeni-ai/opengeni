---
"@opengeni/sdk": patch
---

`bun run operator:restore-technical-events --session <id>` puts a live chat's moved technical events back in the database, with every column as it was. It reads the files and changes nothing without `--apply`.
