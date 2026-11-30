---
"@opengeni/runtime": patch
---

A model request in a chat with large photos no longer waits seconds before it is sent. Each turn attempt starts with new model objects, and their image sizer cache started empty, so the first request of every attempt decoded and re-encoded every photo in the history again (about 4 seconds for eight phone photos). Sized images now live in one bounded process-wide cache shared by every sizer, with concurrent requests for the same image sharing one computation. Sizing is deterministic, so the bytes sent to the provider are unchanged.
