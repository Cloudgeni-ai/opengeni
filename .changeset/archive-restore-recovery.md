---
"@opengeni/db": patch
"@opengeni/core": patch
---

Keep archived chat bundles and transcripts for 35 days after an ordinary restore so earlier database backups can still reference them. Explicit deletion and applied secret scrubs take precedence.
