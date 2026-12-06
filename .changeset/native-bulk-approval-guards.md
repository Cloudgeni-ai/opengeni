---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Approve all and Decline all on React Native now decide only the actions the person saw, as they saw them: an action whose arguments or question changed during the run is skipped and stays waiting for its own decision, and a run that is still going when the strip unmounts starts no further decisions. The web stack already behaved this way; both now share one rule, `unchangedApproval` from `@opengeni/react/approval-review-model`.
