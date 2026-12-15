---
"@opengeni/api-router": patch
"@opengeni/config": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
"@opengeni/sdk": patch
"@opengeni/worker-bundle": patch
---

Self-hosted deployments can transcribe meetings, dictation and the live transcript with Amazon Transcribe in their own AWS account, signed with the deployment's AWS identity. `OPENGENI_AWS_TRANSCRIBE_REGION` turns it on; nothing changes without it.
