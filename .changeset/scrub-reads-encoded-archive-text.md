---
"@opengeni/db": patch
"@opengeni/core": patch
---

The secret scrub now finds a secret in an archived chat's stored model history, tool calls waiting for an answer and code call results when the same text also holds a NUL character or half of a surrogate pair. Such text is stored encoded, and in these columns the scrub of an archive searched it without decoding it, so it could report no matches while the secret was still there. Live chats were not affected. If you scrubbed an archived chat before this release, run the scrub again.
