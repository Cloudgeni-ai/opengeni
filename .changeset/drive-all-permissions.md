---
"@opengeni/runtime": patch
---

Asking who has access to a Google Drive file in a shared drive now lists everyone. Before, accounts connected through Nango showed only the first 100 without saying so. A list too long to return whole now says it is incomplete.

When Google refuses an expired Drive sign-in, Opengeni now renews it once. Reads are sent once more. Changes are never repeated, so the agent is asked to check and try again.
