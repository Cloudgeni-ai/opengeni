---
"@opengeni/api-router": patch
"@opengeni/browserd": patch
---

A connected computer running an agent older than 0.1.173 that cannot read one window (on Windows, every minimized window) no longer reaches the caller as "The workspace is temporarily unavailable — retry". Those agents send a fixed, non-retryable sentence for it as a 503, which every 5xx became; a model then read the same window again and again. The API now recognizes exactly that sentence and answers with a definite 409 in its own words: the window could not be read, even when tried again a moment later, and if it is minimized it has to be shown on screen before it can be read. The agent's text is not passed on, and every other failure, including real outages, keeps its mapping.

The Windows refusal of a picture of a minimized or hidden window no longer suggests a "bring_to_front desktop tool"; it says the window has to be shown on screen again, for example by the person from the taskbar.
