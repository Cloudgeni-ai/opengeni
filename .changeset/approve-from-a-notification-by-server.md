---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/desktop": patch
"@opengeni/sdk": patch
"@opengeni/api-router": patch
---

Which tools may be approved from a notification now goes by the server a tool runs on as well as its name, so another server's tool with the same name opens the chat. The server decides it, and an approval's review says so in the new optional field `knownHarmless`, so phones, the desktop app and the server give the same answer. An approval that was already waiting when the server was updated opens the chat. Archiving a chat can be approved there whichever fields the request holds.

If your product calls `approvableUnseen`: it returns `true` only for a review the server marked `knownHarmless`. Pass the review as the server sent it, and open the approval's card when the answer is `false`. The SDK's session proxy for text choices leaves the field out, so the answer for a review from there is always `false`.
