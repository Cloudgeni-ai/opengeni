---
"@opengeni/config": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Amazon Bedrock deployments can run Amazon Ergo 1.0 (`bedrock/global.amazon.ergo-1.0`, `bedrock/us.amazon.ergo-1.0`). It uses Bedrock's OpenAI-compatible Chat Completions route with the existing SigV4 signing, AWS credentials and per-user attribution role, and Opengeni marks the stable prefix for Bedrock's explicit prompt cache. Discovery lists the Ergo profiles the account offers, and usage is priced with cache reads and writes. Claude keeps the native Messages route.
