---
"@opengeni/runtime": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

Amazon Bedrock models keep working when renewing a person's AWS role session fails while the current session is still valid, and large Bedrock error responses are no longer read in full. A model provider that repeats a response ID within a turn no longer fails the turn; the first response's charge stands.
