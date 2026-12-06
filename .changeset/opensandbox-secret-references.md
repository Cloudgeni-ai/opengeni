---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Secret references (`{{secret:…}}`, `{{secretfile:…}}`) and credential profiles now work on the OpenSandbox backend. A command with a reference used to fail there with an unsupported-routing error, and a credential profile was skipped. The value reaches the box as a 0600 file in a 0700 directory outside the workspace, uploaded through OpenSandbox's file API, never in command text, arguments or the environment sent with the command; the env file is sourced and deleted by the same command, as on the other managed sandboxes.
