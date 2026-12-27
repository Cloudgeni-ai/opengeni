---
"@opengeni/core": patch
"@opengeni/db": patch
---

On a deployment without credit billing, live-voice minutes the deployment pays for now count toward usage allowances that count unbilled usage, at the configured price per minute. Once the workspace's or the person's allowance is used up, new calls are refused and a running call ends.
