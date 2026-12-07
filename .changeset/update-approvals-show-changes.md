---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

An update's approval now shows what changes. When a chat asks to update an agent, bot template, scheduled task or another record whose current values Opengeni reads, the worker saves those values (only the fields the call sets, never a secret) with the approval as `ToolReviewContext.before`. The card lists each changed field with a short summary ("Instructions: +6 lines", "Memory: Off → On") instead of facts such as a lone "Created" date, and `ToolActionReview` gains `changes` (old and new per changed field), `changedSinceRequested` (the record moved past the version the call expects, read again while the approval waits) and `changeKind` (`create`, `update` or `delete` for app actions). `ToolActionReviewDetails` leads with a line diff per field using the shared `DiffView`, with unchanged lines folded and the sent values one tap away, and labels creates "New" and deletes "Removes". The pure line diff moved to `@opengeni/contracts/text-diff` (still exported from `DiffView`'s module), and schedule and date wording to `@opengeni/contracts/target-wording`. Knowledge > Review shows instruction and Skill changes as the same line diff. Older clients ignore the new optional fields and keep showing the card's facts.
