---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
---

Connections say who they are signed in as (`accountLabel`). Automation account plans name each connection's address and say when its sign-in expired ("Signed out") instead of "No account connected". Each automation carries a summary of its recent runs and last failure (`runSummary`; on the list with `include: ["runSummary"]`), and a new `getWorkspaceAttentionCounts()` returns how many connections need reconnecting and automations need attention.
