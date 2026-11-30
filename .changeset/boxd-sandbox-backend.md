---
"@opengeni/contracts": minor
"@opengeni/config": minor
"@opengeni/runtime": minor
"@opengeni/sdk": minor
---

Add `boxd` as a sandbox backend. With `OPENGENI_SANDBOX_BACKEND=boxd` and `OPENGENI_BOXD_API_KEY`, each sandbox is one isolated boxd machine: a Linux microVM with a persistent disk. Commands run to completion without a PTY, files move through the boxd file API, and Opengeni's portable tar archive is the workspace checkpoint. Optional settings choose the org, region, machine size, a snapshot to start from, and the machine name prefix. Ports are published on demand through named HTTPS proxies. Existing backends and the default are unchanged.
