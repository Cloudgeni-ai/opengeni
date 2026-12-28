---
"@opengeni/contracts": minor
"@opengeni/runtime": minor
---

A tool output within the model's own output limit is replayed whole. Conversation history, the trimmed compaction input and an answered approval cut every output again at the default limit of 25,000 tokens, so for a model configured with a larger limit the next turn rewrote output the model had already read and lost the prompt cache from there on. The limit is now a required argument everywhere history is prepared (`sanitizeHistoryItemsForModel`, `prepareCompactionPromptInput`, and `toolOutputTruncationTokens` on `prepareInput`'s message input). A live chat whose earlier requests sent the shorter copy keeps it until its next prompt epoch (history projection revision 2). Models at or below the default limit send the same bytes as before.
