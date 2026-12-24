---
"@opengeni/db": patch
---

The check for a closed turn attempt that still waits for its commands to stop no longer reads every attempt the chat ever ran. In a chat with thousands of turns it read thousands of pages several times for each tool call.
