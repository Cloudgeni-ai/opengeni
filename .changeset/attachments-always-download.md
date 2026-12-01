---
"@opengeni/worker-bundle": patch
"@opengeni/runtime": patch
---

Files attached to a later message now reach the agent on every sandbox backend. Modal with S3-compatible storage, and in-container backends with S3-compatible or Azure Blob storage, used to receive attachments as storage mounts. A sandbox outlives the turn that created it and a live sandbox cannot gain mounts, so a file attached after the first turn never appeared and the agent's command on it failed with "No such file or directory". Attachments now always arrive as verified short-lived signed downloads, as they already did for the other backend and storage combinations, and the runtime refuses a file resource that has no download instead of mounting it.
