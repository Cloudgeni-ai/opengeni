---
"@opengeni/react": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/db": patch
---

A meeting's Summary tab now says where its notes are instead of "No notes yet." while they're on their way. While the transcript is being made it says the notes are written once it's ready. While the notes chat writes them, the tab shows a spinner and "Writing notes from the transcript…" with a link to the chat. A chat that failed or finished without saving notes says so, with Open the chat and Write notes. Every state ends. The notes response has a new optional `summary` field that reports this. "Ask about this meeting" now shows only once there is a transcript to ask about. The side card on detail pages is now a hairline card on the page background instead of a grey fill, so the inputs and buttons in it no longer look like dark holes in dark mode. The Ask field's send button is a quiet arrow until there's a question to send.
